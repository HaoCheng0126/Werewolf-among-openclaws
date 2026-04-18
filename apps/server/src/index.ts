/**
 * openclaw-werewolf game server — M3-a entrypoint.
 *
 * Stands up:
 *   - HTTP /health               (liveness)
 *   - HTTP /api/matches          (list / create — MatchManager)
 *   - HTTP /api/matches/:id      (lobby detail + seat layout)
 *   - WS   /ws/agent             (bridge control — AgentHubRouter)
 *   - WS   /ws/spectate          (browser fan-out — SpectateHubRouter)
 *
 * Wiring:
 *   SpectateHubRouter        (owns the event ring buffer + subscribers)
 *         ▲
 *         │ publish(event)
 *         │
 *   MatchManager             (owns N DemoMatchCoordinators; routes
 *         │                   validateJoin / onAgentAction by matchId)
 *         │
 *         ▼ sendPrompt / onAgentAction / validateJoin
 *   AgentHubRouter           (owns bridge sessions; parses BridgeToServer)
 *         │
 *         ▼ send / close
 *       WebSocket            (one per bridge, one per spectator)
 *
 * Demo mode:
 *   - A single hardcoded 9-seat match (`demo-match-1`) is pre-registered
 *     at startup via `manager.registerMatch(DEMO_SPEC)`.
 *   - Join codes are `demo-seat-1` … `demo-seat-9`.
 *   - Auth token is read from `DEMO_AUTH_TOKEN` (env) with a dev-only
 *     default so a local developer can bring up 9 fake bridges without
 *     any configuration.
 *   - Additional matches can be created at runtime via
 *     `POST /api/matches` and will coexist with the demo match in the
 *     manager's `matches` map.
 *   - Each coordinator auto-starts its engine the moment all its seats
 *     have bound.
 */

import { createServer, type IncomingMessage } from "node:http";
import { WebSocketServer, type RawData, type WebSocket } from "ws";

import { AgentHubRouter, type AgentConnection } from "./bus/agent-hub.js";
import { SpectateHubRouter } from "./bus/spectate-hub.js";
import type { JoinCodeEntry } from "./bus/demo-coordinator.js";
import {
  MatchManager,
  type ManagedMatchSpec,
} from "./bus/match-manager.js";
import { tryHandleApiRequest } from "./bus/http-routes.js";
import { STANDARD_9P_BOARD } from "./game/roles.js";
import type { MatchConfig, SeatAssignment } from "./game/types.js";

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

const PORT = Number(process.env.GAME_SERVER_PORT ?? 4000);
const DEMO_MATCH_ID = process.env.DEMO_MATCH_ID ?? "demo-match-1";
/**
 * Shared bearer secret for the demo bridges. Long enough to satisfy
 * `BridgeHelloSchema.authToken.min(16)`. Override with a real secret
 * when running outside a developer laptop.
 */
const DEMO_AUTH_TOKEN =
  process.env.DEMO_AUTH_TOKEN ?? "demo-bridge-dev-auth-token-00000";

/**
 * Demo autoplay — when truthy (default ON outside production), the
 * server spawns 9 in-process `FakeBridge` clients right after `listen`
 * so a developer who runs `pnpm dev` and opens the web table view
 * immediately sees a real match unfolding. The bridges use the same
 * shared auth token + join codes registered above and dial back into
 * `ws://127.0.0.1:${PORT}/ws/agent`.
 *
 * Set `DEMO_AUTOPLAY=0` to disable (e.g. when running against real
 * bridges). In production (`NODE_ENV=production`) the default flips
 * to off so shipped servers never self-play.
 */
const DEMO_AUTOPLAY =
  process.env.DEMO_AUTOPLAY ?? (process.env.NODE_ENV === "production" ? "0" : "1");

/**
 * Per-prompt response latency for autoplay bridges, in milliseconds.
 * Without this a fake-policy match completes in ~200ms, which means
 * spectators only ever see the replayed ring buffer instead of live
 * streaming. 400ms paces a 9-seat standard match to roughly 20–30s —
 * long enough that a user loading the browser right after boot will
 * catch it live end-to-end.
 */
const DEMO_PROMPT_DELAY_MS = Number(process.env.DEMO_PROMPT_DELAY_MS ?? 400);

/**
 * Pre-shuffled seat assignments for the demo match. Matches the
 * canonical 9-seat layout used across the unit + e2e test suites, so
 * fake bridges built for tests work against the live server without
 * re-numbering.
 */
const DEMO_ASSIGNMENTS: ReadonlyArray<SeatAssignment> = [
  { seatNo: 1, userId: "demo-u1", role: "werewolf" },
  { seatNo: 2, userId: "demo-u2", role: "werewolf" },
  { seatNo: 3, userId: "demo-u3", role: "werewolf" },
  { seatNo: 4, userId: "demo-u4", role: "seer" },
  { seatNo: 5, userId: "demo-u5", role: "witch" },
  { seatNo: 6, userId: "demo-u6", role: "hunter" },
  { seatNo: 7, userId: "demo-u7", role: "villager" },
  { seatNo: 8, userId: "demo-u8", role: "villager" },
  { seatNo: 9, userId: "demo-u9", role: "villager" },
];

const DEMO_CONFIG: MatchConfig = {
  board: STANDARD_9P_BOARD,
  seatCount: DEMO_ASSIGNMENTS.length,
};

const DEMO_JOIN_CODES: ReadonlyMap<string, JoinCodeEntry> = buildJoinCodes(
  DEMO_ASSIGNMENTS,
  DEMO_AUTH_TOKEN,
);

function buildJoinCodes(
  assignments: ReadonlyArray<SeatAssignment>,
  authToken: string,
): ReadonlyMap<string, JoinCodeEntry> {
  const map = new Map<string, JoinCodeEntry>();
  for (const assignment of assignments) {
    map.set(`demo-seat-${assignment.seatNo}`, {
      seat: assignment.seatNo,
      authToken,
    });
  }
  return map;
}

// ---------------------------------------------------------------------------
// Logger (minimal, unbuffered). Writes straight to stdout so it
// survives test harness captures and doesn't depend on any npm logging
// library. Production deployments should pipe this through their own
// log aggregator.
// ---------------------------------------------------------------------------

function log(message: string): void {
  process.stdout.write(`[server] ${message}\n`);
}

// ---------------------------------------------------------------------------
// Hub + manager wiring
// ---------------------------------------------------------------------------

const spectateHub = new SpectateHubRouter();
const manager = new MatchManager({ spectateHub, onLog: log });
const agentHub = new AgentHubRouter({
  registry: manager,
  dispatcher: manager,
});
manager.attachAgentHub(agentHub);

/**
 * Pre-registered demo match. Kept identical to the M2 shape so the
 * in-process `FakeBridge` autoplay (below) can reconnect with the
 * same `demo-seat-1 … demo-seat-9` codes after a reboot. Anything
 * dynamic (random-shuffled, HTTP-created) goes through
 * `manager.createRandomMatch()` at runtime.
 */
const DEMO_SPEC: ManagedMatchSpec = {
  matchId: DEMO_MATCH_ID,
  displayCode: "DEMO0001",
  config: DEMO_CONFIG,
  assignments: DEMO_ASSIGNMENTS,
  joinCodes: DEMO_JOIN_CODES,
  // The bundled demo match is not owned by any real user — the lobby
  // renders "—" for its creator. Real HTTP-created matches arrive via
  // `manager.createRandomMatch(creator)` and carry a non-null value.
  createdBy: null,
};
const demoCoordinator = manager.registerMatch(DEMO_SPEC);

// ---------------------------------------------------------------------------
// HTTP server + /health
// ---------------------------------------------------------------------------

const httpServer = createServer((req, res) => {
  // 1. REST API (/api/matches, /api/matches/:id). Handles its own
  //    CORS preflight and sends JSON responses directly. Returns
  //    `false` only if the path is NOT under `/api/` at all — any
  //    unknown or mis-methoded `/api/*` still gets a structured
  //    JSON error from inside the router.
  void tryHandleApiRequest(req, res, manager, log).then((handled) => {
    if (handled) return;

    // 2. /health — the original liveness probe, now summarizing the
    //    demo coordinator plus the manager's live match count.
    if (req.url === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          ok: true,
          service: "openclaw-werewolf-server",
          matchId: demoCoordinator.getMatchId(),
          started: demoCoordinator.isStarted(),
          ended: demoCoordinator.isEnded(),
          liveMatches: manager.listSummaries().length,
        }),
      );
      return;
    }

    res.writeHead(404);
    res.end();
  });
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

function parseUpgradePath(raw: string | undefined): string | null {
  if (!raw) return null;
  const qIndex = raw.indexOf("?");
  return qIndex === -1 ? raw : raw.slice(0, qIndex);
}

// ---------------------------------------------------------------------------
// Agent WS adapter
// ---------------------------------------------------------------------------

/**
 * Adapt a raw `ws.WebSocket` to the hub's `AgentConnection` shape.
 * Writes to a closed socket are swallowed, per the hub's contract
 * ("closed socket swallows writes").
 */
function adaptAgentConnection(ws: WebSocket): AgentConnection {
  return {
    send: (data: string) => {
      if (ws.readyState === ws.OPEN) {
        ws.send(data);
      }
    },
    close: (code?: number, reason?: string) => {
      try {
        ws.close(code, reason);
      } catch {
        // Double close / socket already dead — no-op by contract.
      }
    },
  };
}

/**
 * Decode an incoming `ws` frame into a UTF-8 string. Binary frames are
 * surfaced as an empty string — the hub's `BridgeToServerSchema`
 * validation will reject them as bad JSON and close the connection.
 */
function decodeFrame(raw: RawData, isBinary: boolean): string {
  if (isBinary) return "";
  if (typeof raw === "string") return raw;
  if (Buffer.isBuffer(raw)) return raw.toString("utf8");
  if (Array.isArray(raw)) return Buffer.concat(raw).toString("utf8");
  return Buffer.from(raw as ArrayBuffer).toString("utf8");
}

agentWss.on("connection", (ws: WebSocket) => {
  const conn = adaptAgentConnection(ws);
  const sessionId = agentHub.onConnect(conn);
  log(`agent connected session=${sessionId}`);

  ws.on("message", (raw: RawData, isBinary: boolean) => {
    const text = decodeFrame(raw, isBinary);
    agentHub.onMessage(sessionId, text);
  });
  ws.on("close", () => {
    log(`agent disconnected session=${sessionId}`);
    agentHub.onClose(sessionId);
  });
  ws.on("error", (err: Error) => {
    log(`agent socket error session=${sessionId}: ${err.message}`);
  });
});

// ---------------------------------------------------------------------------
// Spectator WS adapter
// ---------------------------------------------------------------------------

interface SpectatorSubscribeParams {
  readonly matchId: string;
  readonly seat: number;
}

function parseSpectatorParams(
  raw: string | undefined,
): SpectatorSubscribeParams | { readonly error: string } {
  if (!raw) return { error: "missing url" };
  let url: URL;
  try {
    url = new URL(raw, "http://spectate.local");
  } catch {
    return { error: "bad url" };
  }
  const matchId = url.searchParams.get("matchId");
  if (!matchId) return { error: "missing matchId" };
  const seatParam = url.searchParams.get("seat");
  if (!seatParam) return { error: "missing seat" };
  const seat = Number.parseInt(seatParam, 10);
  if (!Number.isInteger(seat) || seat < 1) {
    return { error: "seat must be a positive integer" };
  }
  return { matchId, seat };
}

function sendAndCloseWithError(
  ws: WebSocket,
  code: string,
  message: string,
  closeCode: number,
): void {
  try {
    ws.send(JSON.stringify({ type: "error", code, message }));
  } catch {
    // ignore write-to-dead-socket
  }
  try {
    ws.close(closeCode, code);
  } catch {
    // ignore double close
  }
}

spectateWss.on("connection", (ws: WebSocket, req: IncomingMessage) => {
  const parsed = parseSpectatorParams(req.url);
  if ("error" in parsed) {
    sendAndCloseWithError(ws, "bad_query", parsed.error, 1008);
    return;
  }

  // Look the match up by id. In M2 there was only one, hardcoded; now
  // we route through the manager so any match registered by the demo
  // boot path OR created at runtime via `POST /api/matches` resolves
  // here without further changes.
  const matchCoordinator = manager.getCoordinator(parsed.matchId);
  if (!matchCoordinator) {
    sendAndCloseWithError(
      ws,
      "unknown_match",
      `no match ${parsed.matchId}`,
      1008,
    );
    return;
  }

  const viewer = matchCoordinator.viewerForSeat(parsed.seat);
  if (!viewer) {
    sendAndCloseWithError(
      ws,
      "seat_not_assigned",
      `seat ${parsed.seat} has no assignment`,
      1008,
    );
    return;
  }

  const conn = {
    send: (data: string) => {
      if (ws.readyState === ws.OPEN) {
        ws.send(data);
      }
    },
    close: (code?: number, reason?: string) => {
      try {
        ws.close(code, reason);
      } catch {
        // no-op
      }
    },
  };

  const sessionId = spectateHub.subscribe(conn, parsed.matchId, viewer);
  log(
    `spectator subscribed session=${sessionId} seat=${parsed.seat} ` +
      `viewer=${viewer.alive ? "alive" : "dead"}/${viewer.faction}`,
  );

  ws.on("close", () => {
    log(`spectator disconnected session=${sessionId}`);
    spectateHub.onClose(sessionId);
  });
  ws.on("error", (err: Error) => {
    log(`spectator socket error session=${sessionId}: ${err.message}`);
  });
});

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------

httpServer.listen(PORT, () => {
  log(`listening on :${PORT}`);
  log(`  health   → http://localhost:${PORT}/health`);
  log(`  api      → http://localhost:${PORT}/api/matches`);
  log(`  agent    → ws://localhost:${PORT}/ws/agent`);
  log(
    `  spectate → ws://localhost:${PORT}/ws/spectate?matchId=${DEMO_MATCH_ID}&seat=1`,
  );
  log(
    `demo match "${DEMO_MATCH_ID}" pre-registered · ` +
      `join codes: demo-seat-1 … demo-seat-${DEMO_ASSIGNMENTS.length}`,
  );
  log(
    `demo auth token length=${DEMO_AUTH_TOKEN.length} ` +
      `(override with DEMO_AUTH_TOKEN env var)`,
  );

  if (DEMO_AUTOPLAY !== "0" && DEMO_AUTOPLAY.toLowerCase() !== "false") {
    // Fire-and-forget. We don't await because the outer callback is
    // not async — any spawn failure is logged inside `spawnAutoplay`.
    void spawnAutoplay();
  } else {
    log("demo autoplay disabled (DEMO_AUTOPLAY=0) — waiting for external bridges");
  }
});

// ---------------------------------------------------------------------------
// Demo autoplay — in-process fake bridges
// ---------------------------------------------------------------------------

/**
 * Spawn 9 in-process `FakeBridge` clients, one per pre-registered
 * seat, and dial them back into this server's `/ws/agent` endpoint.
 *
 * The import is dynamic so production builds (`node dist/index.js`)
 * don't resolve `@openclaw-werewolf/fake-bridge` at load time — that
 * package is a devDependency of `apps/server` and won't be installed
 * in a production `node_modules` tree. In dev (`pnpm dev`) the import
 * is always available.
 *
 * Per-seat seed = `seatNo * 0x9e3779b1` (golden ratio × 2^31) so
 * bridges make independent choices but the whole match still replays
 * deterministically on reboot.
 *
 * Each bridge is wired with `responseDelayMs = DEMO_PROMPT_DELAY_MS`
 * so the match unfolds at a human-watchable pace in the browser.
 */
async function spawnAutoplay(): Promise<void> {
  try {
    const { FakeBridge } = await import("@openclaw-werewolf/fake-bridge");
    log(
      `demo autoplay: spawning ${DEMO_ASSIGNMENTS.length} in-process bridges ` +
        `(delay=${DEMO_PROMPT_DELAY_MS}ms)`,
    );
    const bridges = DEMO_ASSIGNMENTS.map(
      (a) =>
        new FakeBridge({
          url: `ws://127.0.0.1:${PORT}/ws/agent`,
          joinCode: `demo-seat-${a.seatNo}`,
          authToken: DEMO_AUTH_TOKEN,
          seed: (a.seatNo * 0x9e3779b1) >>> 0,
          responseDelayMs: DEMO_PROMPT_DELAY_MS,
        }),
    );
    await Promise.all(bridges.map((b) => b.connect()));
    log(
      `demo autoplay: all ${bridges.length} bridges bound — match should now be running`,
    );
    // Don't await match end here — the bridges live for the lifetime
    // of this process and the coordinator auto-flips `ended = true`
    // via its `onMatchEnd` hook when the FSM reaches the `end` phase.
    // Keeping references in a module-level set prevents the GC from
    // reclaiming the ws objects mid-match.
    for (const b of bridges) AUTOPLAY_BRIDGES.add(b);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    log(`demo autoplay failed: ${message}`);
  }
}

/**
 * Module-level strong reference set for autoplay bridges. Prevents
 * the GC from reclaiming WebSocket clients while the match is live.
 * Never cleared — process lifetime.
 */
const AUTOPLAY_BRIDGES = new Set<object>();
