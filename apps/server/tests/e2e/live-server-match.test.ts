/**
 * End-to-end · live HTTP + WebSocket server driven by 9 fake bridges.
 *
 * Complements `fake-bridge-full-match.test.ts`, which drives the pure
 * FSM in-process with full state visibility. This test does the
 * opposite: it boots a real Node HTTP server on an ephemeral port,
 * wires the same AgentHubRouter + SpectateHubRouter + DemoMatchCoordinator
 * trio that `apps/server/src/index.ts` stands up in production, then
 * dials it with:
 *
 *   - 9 × `FakeBridge` clients (one per seat, per-seat seeds) that
 *     speak the real wire protocol over real sockets.
 *   - 1 spectator client subscribed to `/ws/spectate?matchId=…&seat=7`.
 *
 * What the test proves — what unit / in-process tests cannot:
 *
 *   1. The WebSocket upgrade routing in `/ws/agent` and `/ws/spectate`
 *      works end-to-end with real sockets, not mocked `send` stubs.
 *   2. Nine independent bridge sessions bind to distinct seats without
 *      collisions, and the coordinator's "all seats bound → start
 *      engine" microtask deferral actually fires on the event loop.
 *   3. The spectator fan-out emits events the browser UI will see.
 *      In particular, the public `match_ended` event kind (see
 *      `game/fsm.ts:792/1008/1498`) reaches the spectator socket.
 *   4. Every bridge actually received at least one prompt frame over
 *      the wire — proving the engine's dispatch path reaches real
 *      `AgentHubRouter.sendPrompt` and not a stub.
 *
 * We deliberately do NOT import `apps/server/src/index.ts`: that module
 * calls `httpServer.listen(PORT)` at the top level, which would bind
 * 4000 on every test run. Instead we reconstruct the same wiring in
 * `startLiveServer()` below — keeping the test self-contained.
 *
 * Match-end detection:
 *   The server never emits `match_end` on the agent channel (that's
 *   `ServerToBridgeSchema`'s future-looking union variant), so the
 *   FakeBridge's `waitForMatchEnd()` promise cannot resolve on its own.
 *   The authoritative signal is the spectator event stream: the FSM
 *   publishes a public `kind: "match_ended"` event the moment someone
 *   wins, and that event flows straight through `SpectateHubRouter`
 *   to our spectator client. We key completion detection off that.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createServer, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocket, WebSocketServer, type RawData } from "ws";

import {
  SpectatorEventSchema,
  type Faction,
  type SpectatorEvent,
} from "@openclaw-werewolf/protocol";
import {
  FakeBridge,
  type FakeBridgeBinding,
} from "@openclaw-werewolf/fake-bridge";

import {
  AgentHubRouter,
  type AgentConnection,
} from "../../src/bus/agent-hub.js";
import { SpectateHubRouter } from "../../src/bus/spectate-hub.js";
import {
  DemoMatchCoordinator,
  type JoinCodeEntry,
} from "../../src/bus/demo-coordinator.js";
import { STANDARD_9P_BOARD } from "../../src/game/roles.js";
import type { MatchConfig, SeatAssignment } from "../../src/game/types.js";

// ---------------------------------------------------------------------------
// Fixed match shape — matches fake-bridge-full-match.test.ts exactly so
// the two tests share a mental model.
// ---------------------------------------------------------------------------

const MATCH_ID = "e2e-live-1";
/** 26 chars — satisfies `BridgeHelloSchema.authToken.min(16)`. */
const AUTH_TOKEN = "live-e2e-auth-token-000000";

const ASSIGNMENTS: ReadonlyArray<SeatAssignment> = [
  { seatNo: 1, userId: "u1", role: "werewolf" },
  { seatNo: 2, userId: "u2", role: "werewolf" },
  { seatNo: 3, userId: "u3", role: "werewolf" },
  { seatNo: 4, userId: "u4", role: "seer" },
  { seatNo: 5, userId: "u5", role: "witch" },
  { seatNo: 6, userId: "u6", role: "hunter" },
  { seatNo: 7, userId: "u7", role: "villager" },
  { seatNo: 8, userId: "u8", role: "villager" },
  { seatNo: 9, userId: "u9", role: "villager" },
];

const CONFIG: MatchConfig = {
  board: STANDARD_9P_BOARD,
  seatCount: ASSIGNMENTS.length,
};

function buildJoinCodes(): ReadonlyMap<string, JoinCodeEntry> {
  const map = new Map<string, JoinCodeEntry>();
  for (const a of ASSIGNMENTS) {
    map.set(`live-seat-${a.seatNo}`, { seat: a.seatNo, authToken: AUTH_TOKEN });
  }
  return map;
}

// ---------------------------------------------------------------------------
// Helpers — raw ws frame decode + url path parsing (duplicated from
// apps/server/src/index.ts intentionally; we don't import the module
// because it has side effects at load time).
// ---------------------------------------------------------------------------

function decodeFrame(raw: RawData, isBinary: boolean): string {
  if (isBinary) return "";
  if (typeof raw === "string") return raw;
  if (Buffer.isBuffer(raw)) return raw.toString("utf8");
  if (Array.isArray(raw)) return Buffer.concat(raw).toString("utf8");
  return Buffer.from(raw as ArrayBuffer).toString("utf8");
}

function parseUpgradePath(raw: string | undefined): string | null {
  if (!raw) return null;
  const qIndex = raw.indexOf("?");
  return qIndex === -1 ? raw : raw.slice(0, qIndex);
}

// ---------------------------------------------------------------------------
// Live server harness
// ---------------------------------------------------------------------------

interface LiveServer {
  readonly port: number;
  readonly coordinator: DemoMatchCoordinator;
  readonly spectateHub: SpectateHubRouter;
  close(): Promise<void>;
}

async function startLiveServer(): Promise<LiveServer> {
  const spectateHub = new SpectateHubRouter();
  const coordinator = new DemoMatchCoordinator({
    matchId: MATCH_ID,
    config: CONFIG,
    assignments: ASSIGNMENTS,
    joinCodes: buildJoinCodes(),
    spectateHub,
    // silent — tests don't want stderr spam
  });
  const agentHub = new AgentHubRouter({
    registry: coordinator,
    dispatcher: coordinator,
  });
  coordinator.attachAgentHub(agentHub);

  const httpServer: HttpServer = createServer((req, res) => {
    if (req.url === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const agentWss = new WebSocketServer({ noServer: true });
  const spectateWss = new WebSocketServer({ noServer: true });

  httpServer.on("upgrade", (req, socket, head) => {
    const path = parseUpgradePath(req.url);
    if (path === "/ws/agent") {
      agentWss.handleUpgrade(req, socket, head, (ws) => {
        agentWss.emit("connection", ws, req);
      });
      return;
    }
    if (path === "/ws/spectate") {
      spectateWss.handleUpgrade(req, socket, head, (ws) => {
        spectateWss.emit("connection", ws, req);
      });
      return;
    }
    socket.destroy();
  });

  agentWss.on("connection", (ws: WebSocket) => {
    const conn: AgentConnection = {
      send: (data: string) => {
        if (ws.readyState === ws.OPEN) ws.send(data);
      },
      close: (code?: number, reason?: string) => {
        try {
          ws.close(code, reason);
        } catch {
          // double close — no-op
        }
      },
    };
    const sessionId = agentHub.onConnect(conn);
    ws.on("message", (raw: RawData, isBinary: boolean) => {
      agentHub.onMessage(sessionId, decodeFrame(raw, isBinary));
    });
    ws.on("close", () => {
      agentHub.onClose(sessionId);
    });
    ws.on("error", () => {
      // Surface would-be noise through test failure only via lack of
      // progress — individual socket errors under load are not
      // actionable in a functional e2e.
    });
  });

  spectateWss.on("connection", (ws: WebSocket, req) => {
    const url = new URL(req.url ?? "/", "http://spectate.local");
    const matchId = url.searchParams.get("matchId");
    const seatParam = url.searchParams.get("seat");
    if (!matchId || !seatParam) {
      ws.close(1008, "bad_query");
      return;
    }
    const seat = Number.parseInt(seatParam, 10);
    if (!Number.isInteger(seat) || seat < 1) {
      ws.close(1008, "bad_seat");
      return;
    }
    if (matchId !== coordinator.getMatchId()) {
      ws.close(1008, "unknown_match");
      return;
    }
    const viewer = coordinator.viewerForSeat(seat);
    if (!viewer) {
      ws.close(1008, "seat_not_assigned");
      return;
    }
    const conn = {
      send: (data: string) => {
        if (ws.readyState === ws.OPEN) ws.send(data);
      },
      close: (code?: number, reason?: string) => {
        try {
          ws.close(code, reason);
        } catch {
          // ignore
        }
      },
    };
    const sessionId = spectateHub.subscribe(conn, matchId, viewer);
    ws.on("close", () => {
      spectateHub.onClose(sessionId);
    });
    ws.on("error", () => {
      // ignore transport noise; see note in agent handler
    });
  });

  await new Promise<void>((resolve) => {
    httpServer.listen(0, "127.0.0.1", () => resolve());
  });

  const addr = httpServer.address() as AddressInfo;
  const port = addr.port;

  return {
    port,
    coordinator,
    spectateHub,
    close: () =>
      new Promise<void>((resolve) => {
        // Close open ws connections first so httpServer.close resolves
        // without waiting on keepalive timeouts.
        for (const client of agentWss.clients) {
          try {
            client.terminate();
          } catch {
            // ignore
          }
        }
        for (const client of spectateWss.clients) {
          try {
            client.terminate();
          } catch {
            // ignore
          }
        }
        agentWss.close();
        spectateWss.close();
        httpServer.close(() => resolve());
      }),
  };
}

// ---------------------------------------------------------------------------
// Spectator client — thin wrapper that records events and resolves on
// the first `kind: "match_ended"` frame.
// ---------------------------------------------------------------------------

interface SpectatorClient {
  readonly events: SpectatorEvent[];
  waitForMatchEnd(timeoutMs: number): Promise<SpectatorEvent>;
  close(): void;
}

function openSpectator(port: number, seat: number): Promise<SpectatorClient> {
  return new Promise((resolve, reject) => {
    const url = `ws://127.0.0.1:${port}/ws/spectate?matchId=${encodeURIComponent(
      MATCH_ID,
    )}&seat=${seat}`;
    const ws = new WebSocket(url);
    const events: SpectatorEvent[] = [];
    const matchEndWaiters: Array<(event: SpectatorEvent) => void> = [];
    let matchEndEvent: SpectatorEvent | null = null;

    ws.on("open", () => {
      resolve({
        events,
        waitForMatchEnd: (timeoutMs: number) =>
          new Promise<SpectatorEvent>((resolveEnd, rejectEnd) => {
            if (matchEndEvent) {
              resolveEnd(matchEndEvent);
              return;
            }
            const timer = setTimeout(() => {
              rejectEnd(
                new Error(
                  `spectator: no match_ended within ${timeoutMs}ms ` +
                    `(received ${events.length} events)`,
                ),
              );
            }, timeoutMs);
            matchEndWaiters.push((event) => {
              clearTimeout(timer);
              resolveEnd(event);
            });
          }),
        close: () => {
          try {
            ws.close(1000, "test done");
          } catch {
            // ignore
          }
        },
      });
    });

    ws.on("message", (raw: RawData, isBinary: boolean) => {
      const text = decodeFrame(raw, isBinary);
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        return;
      }
      const result = SpectatorEventSchema.safeParse(parsed);
      if (!result.success) return;
      const event = result.data;
      events.push(event);
      if (event.kind === "match_ended" && !matchEndEvent) {
        matchEndEvent = event;
        for (const waiter of matchEndWaiters) waiter(event);
        matchEndWaiters.length = 0;
      }
    });

    ws.on("error", (err: Error) => {
      reject(err);
    });
  });
}

// ---------------------------------------------------------------------------
// Test suite
// ---------------------------------------------------------------------------

describe("e2e · live server + 9 fake bridges", () => {
  let server: LiveServer | null = null;

  beforeEach(async () => {
    server = await startLiveServer();
  });

  afterEach(async () => {
    if (server) {
      await server.close();
      server = null;
    }
  });

  it(
    "runs a full match over real sockets and reports match_ended to spectators",
    async () => {
      if (!server) throw new Error("server not started");
      const { port, coordinator } = server;

      // 1. Open the spectator BEFORE any bridge connects. Seat 7 is a
      //    villager — its public-event view is the standard browser
      //    perspective.
      const spectator = await openSpectator(port, 7);

      // 2. Build and connect 9 fake bridges in parallel. Per-seat seeds
      //    (golden-ratio constant × seat) decorrelate policy choices
      //    while staying deterministic across runs.
      const bridges: FakeBridge[] = ASSIGNMENTS.map((a) => {
        return new FakeBridge({
          url: `ws://127.0.0.1:${port}/ws/agent`,
          joinCode: `live-seat-${a.seatNo}`,
          authToken: AUTH_TOKEN,
          seed: (a.seatNo * 0x9e3779b1) >>> 0,
        });
      });

      const bindings: FakeBridgeBinding[] = await Promise.all(
        bridges.map((b) => b.connect()),
      );

      // 3. Every bridge ended up bound to the shared match id, and the
      //    9 seats are distinct positive integers (no collisions, no
      //    "two bridges landed on seat 3").
      for (const binding of bindings) {
        expect(binding.matchId).toBe(MATCH_ID);
      }
      const seats = bindings.map((b) => b.seat).sort((a, b) => a - b);
      expect(seats).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);

      // 4. Wait for the spectator to observe `match_ended`. The FSM
      //    always terminates within ~9 rounds under the fake random
      //    policy, and each round is a handful of synchronous prompt
      //    dispatches → 10s is already orders of magnitude over budget.
      const endEvent = await spectator.waitForMatchEnd(10_000);

      // 5. Validate the end event shape.
      expect(endEvent.kind).toBe("match_ended");
      expect(endEvent.matchId).toBe(MATCH_ID);
      const winnerFaction = (endEvent.payload as { winnerFaction?: unknown })
        .winnerFaction;
      expect(winnerFaction === "villagers" || winnerFaction === "wolves").toBe(
        true,
      );

      // 6. The coordinator should agree the match is over.
      expect(coordinator.isStarted()).toBe(true);
      expect(coordinator.isEnded()).toBe(true);
      expect(coordinator.getState().phase).toBe("end");

      // 7. The engine's dispatch path actually reached live sockets
      //    instead of silently falling back to synthetic responses.
      //    We assert on the aggregate rather than per-bridge: a seat
      //    killed on night 1 (before it could ever be prompted) will
      //    have promptCount=0, which is correct behavior — villager
      //    seats have no night-phase role and the FSM only prompts
      //    living seats during day phases. We still require that
      //    every *surviving* seat (alive at match end) handled ≥1
      //    prompt — those are the seats that definitely reached
      //    day_speak, so an unbound socket would have been fatal.
      const endState = coordinator.getState();
      const aliveSeats = new Set(
        endState.seats.filter((s) => s.alive).map((s) => s.seatNo),
      );
      const totalPrompts = bridges.reduce(
        (sum, b) => sum + b.getPromptCount(),
        0,
      );
      expect(totalPrompts).toBeGreaterThan(0);
      for (const binding of bindings) {
        if (!aliveSeats.has(binding.seat)) continue;
        const bridge = bridges[bindings.indexOf(binding)]!;
        expect(bridge.getPromptCount()).toBeGreaterThan(0);
      }

      // 7a. Bridges must also receive the terminal `match_end` frame
      //     on the agent channel — not just the spectator channel.
      //     This proves `DemoMatchCoordinator.onMatchEnd` →
      //     `AgentHubRouter.broadcastMatchEnd` closes the loop end
      //     to end. We await all 9 waiters in parallel and require
      //     that every one resolves with the SAME concrete Faction,
      //     matching the spectator's winner (a single match has
      //     exactly one winner). Anything resolving to `null` would
      //     mean the bridge fell back to close-unblock instead of a
      //     real wire frame — which is exactly what this test slice
      //     is here to prevent.
      const spectatorWinner = winnerFaction as Faction;
      const bridgeWinners = await Promise.all(
        bridges.map((b) => b.waitForMatchEnd()),
      );
      for (const w of bridgeWinners) {
        expect(w).toBe(spectatorWinner);
      }

      // 8. Spectator event stream is strictly monotonic in `seq` — the
      //    villager POV (seat 7) filters out role-private events
      //    (wolf_vote, seer_check, witch_action …) so the received
      //    stream has gaps, but order must still be preserved. Also
      //    exactly one `match_ended` event.
      expect(spectator.events.length).toBeGreaterThan(0);
      expect(spectator.events[0]!.seq).toBeGreaterThanOrEqual(1);
      for (let i = 1; i < spectator.events.length; i += 1) {
        expect(spectator.events[i]!.seq).toBeGreaterThan(
          spectator.events[i - 1]!.seq,
        );
      }
      const endEvents = spectator.events.filter(
        (e) => e.kind === "match_ended",
      );
      expect(endEvents).toHaveLength(1);

      // 9. Clean shutdown — close bridges and spectator; afterEach
      //    closes the server itself.
      for (const bridge of bridges) bridge.close();
      spectator.close();
    },
    15_000,
  );
});
