/**
 * End-to-end · live game server + mock openclaw HTTP + 9 `OpenclawBridge`
 * clients.
 *
 * This is the integration slice that covers the "real" bridge CLI
 * against a real game server. Unlike `live-server-match.test.ts` which
 * drives the hub with `FakeBridge` (pure in-process random policy),
 * this test wires up the full production path:
 *
 *     OpenclawBridge --ws--> AgentHubRouter --engine-->
 *       AgentHubRouter <--ws-- OpenclawBridge
 *                                   |
 *                         createOpenclawPolicy
 *                                   |
 *                               HTTP POST
 *                                   ↓
 *                         startMockOpenclaw  (bound on 127.0.0.1:0)
 *                                   |
 *                         OpenAI-shaped JSON → parseAction → AgentAction
 *
 * What the test proves — what the in-process unit tests cannot:
 *
 *   1. `renderPrompt` + `parseAction` round-trip cleanly against a
 *      server that speaks the `POST /v1/chat/completions` shape.
 *   2. The action trailer the renderer emits is sufficient for a
 *      zero-state decider (the mock) to construct legal actions for
 *      every action kind the FSM asks about.
 *   3. The bridge's policy-error recovery never fires on this path —
 *      i.e. the real happy path is actually exercised, not just the
 *      fallback. We assert the mock's request count equals the total
 *      prompts handled across all bridges.
 *   4. The full match reaches `match_ended` via the spectator channel
 *      AND every bridge receives the terminal `match_end` agent frame
 *      with the same winner faction.
 *
 * The harness is intentionally duplicated from
 * `live-server-match.test.ts`; the two tests are deliberately
 * independent so a regression in one does not obscure the other.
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
  OpenclawBridge,
  createFakePolicy,
  createOpenclawPolicy,
} from "@openclaw-werewolf/openclaw-wolf-bridge";
import { startMockOpenclaw } from "@openclaw-werewolf/openclaw-wolf-bridge/examples/mock-openclaw";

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
// Fixed match shape — matches live-server-match.test.ts so the two
// tests share the same 9-seat mental model.
// ---------------------------------------------------------------------------

const MATCH_ID = "e2e-openclaw-mock";
/** 32 chars — well over the 16-char floor in `BridgeHelloSchema`. */
const AUTH_TOKEN = "openclaw-e2e-auth-token-000000xy";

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
    map.set(`openclaw-seat-${a.seatNo}`, {
      seat: a.seatNo,
      authToken: AUTH_TOKEN,
    });
  }
  return map;
}

// ---------------------------------------------------------------------------
// Raw frame helpers (duplicated intentionally)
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
// Live server harness (trimmed copy of live-server-match.test.ts)
// ---------------------------------------------------------------------------

interface LiveServer {
  readonly port: number;
  readonly coordinator: DemoMatchCoordinator;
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
  });
  const agentHub = new AgentHubRouter({
    registry: coordinator,
    dispatcher: coordinator,
  });
  coordinator.attachAgentHub(agentHub);

  const httpServer: HttpServer = createServer((_req, res) => {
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
          // ignore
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
      // transport noise — surfaces via test-level progress checks.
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
      // see agent handler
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
    close: () =>
      new Promise<void>((resolve) => {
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
// Spectator client — minimal copy resolving on `match_ended`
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

describe("e2e · OpenclawBridge + mock openclaw + live server", () => {
  let server: LiveServer | null = null;
  let mock: Awaited<ReturnType<typeof startMockOpenclaw>> | null = null;
  let mockRequestCount = 0;

  beforeEach(async () => {
    mockRequestCount = 0;
    mock = await startMockOpenclaw({
      seed: 0xfeedface,
      log: (line) => {
        // The mock logs one line per incoming HTTP request as
        // `<METHOD> <url>`. We only care about the POSTs here since
        // 404s are not on the hot path.
        if (line.startsWith("POST")) {
          mockRequestCount += 1;
        }
      },
    });
    server = await startLiveServer();
  });

  afterEach(async () => {
    if (server) {
      await server.close();
      server = null;
    }
    if (mock) {
      await mock.close();
      mock = null;
    }
  });

  it(
    "runs a full match through HTTP policies and observes match_ended",
    async () => {
      if (!server || !mock) throw new Error("harness not started");
      const { port, coordinator } = server;
      const mockEndpoint = `http://127.0.0.1:${mock.port}`;

      // 1. Open the spectator BEFORE any bridge connects so the first
      //    events are not lost to a race with the hub subscription.
      const spectator = await openSpectator(port, 7);

      // 2. Build 9 `OpenclawBridge` clients, each with its own HTTP
      //    policy pointed at the mock and a seed-distinct fake
      //    fallback. In this happy-path run the fallback MUST NOT fire
      //    — the mock always returns a legal action — which we check
      //    afterwards by comparing the mock request count vs. the
      //    total prompt count across all bridges.
      const bridges: OpenclawBridge[] = ASSIGNMENTS.map((a) => {
        const policy = createOpenclawPolicy({
          endpoint: mockEndpoint,
          model: "mock-openclaw-1",
          fallbackPolicy: createFakePolicy({
            seed: (a.seatNo * 0x9e3779b1) >>> 0,
          }),
          timeoutMs: 5_000,
        });
        return new OpenclawBridge({
          url: `ws://127.0.0.1:${port}/ws/agent`,
          joinCode: `openclaw-seat-${a.seatNo}`,
          authToken: AUTH_TOKEN,
          policy,
          bridgeVersion: "openclaw-bridge-e2e",
          model: "mock-openclaw-1",
        });
      });

      // 3. Connect all bridges in parallel. Every bridge must reach
      //    `bound` state on the shared match id.
      const bindings = await Promise.all(
        bridges.map((b) => b.connect()),
      );
      for (const binding of bindings) {
        expect(binding.matchId).toBe(MATCH_ID);
      }
      const seats = bindings.map((b) => b.seat).sort((a, b) => a - b);
      expect(seats).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);

      // 4. Wait for the spectator to observe match_ended. The mock
      //    always responds synchronously, so total runtime is bounded
      //    by the FSM's round count × loopback RTT.
      const endEvent = await spectator.waitForMatchEnd(15_000);
      expect(endEvent.kind).toBe("match_ended");
      expect(endEvent.matchId).toBe(MATCH_ID);
      const winnerFaction = (endEvent.payload as { winnerFaction?: unknown })
        .winnerFaction;
      expect(winnerFaction === "villagers" || winnerFaction === "wolves").toBe(
        true,
      );

      // 5. Coordinator state: the match is done.
      expect(coordinator.isStarted()).toBe(true);
      expect(coordinator.isEnded()).toBe(true);
      expect(coordinator.getState().phase).toBe("end");

      // 6. Every surviving bridge should have processed at least one
      //    prompt. A seat killed on night 1 (before any day_speak /
      //    day_vote phase) never received a prompt and correctly has
      //    promptCount=0 — villagers have no night-phase role. The
      //    aggregate still proves the dispatch path reached real
      //    sockets instead of silently falling back.
      const endState = coordinator.getState();
      const aliveSeats = new Set(
        endState.seats.filter((s) => s.alive).map((s) => s.seatNo),
      );
      const totalPromptsHandled = bridges
        .map((b) => b.getPromptCount())
        .reduce((a, b) => a + b, 0);
      for (let i = 0; i < bindings.length; i += 1) {
        if (!aliveSeats.has(bindings[i]!.seat)) continue;
        expect(bridges[i]!.getPromptCount()).toBeGreaterThan(0);
      }
      expect(totalPromptsHandled).toBeGreaterThan(0);

      // 7. Mock HTTP request count must equal total prompts handled.
      //    A mismatch would mean the policy silently fell back to the
      //    fake path — exactly what this test slice is here to catch.
      expect(mockRequestCount).toBe(totalPromptsHandled);

      // 8. Terminal `match_end` agent frame reached every bridge and
      //    reports the same winner the spectator saw.
      const spectatorWinner = winnerFaction as Faction;
      const bridgeWinners = await Promise.all(
        bridges.map((b) => b.waitForMatchEnd()),
      );
      for (const w of bridgeWinners) {
        expect(w).toBe(spectatorWinner);
      }

      // 9. Spectator seq is strictly monotonic and exactly one
      //    match_ended event was published.
      expect(spectator.events.length).toBeGreaterThan(0);
      for (let i = 1; i < spectator.events.length; i += 1) {
        expect(spectator.events[i]!.seq).toBeGreaterThan(
          spectator.events[i - 1]!.seq,
        );
      }
      const endEvents = spectator.events.filter(
        (e) => e.kind === "match_ended",
      );
      expect(endEvents).toHaveLength(1);

      // 10. Clean teardown.
      for (const bridge of bridges) bridge.close();
      spectator.close();
    },
    20_000,
  );
});
