/**
 * HTTP integration tests for `/api/matches/:id/manual-play`.
 *
 * Like `http-card-autonomy.test.ts` these tests boot a real Node HTTP
 * server backed by `tryHandleApiRequest`, then hit the manual-play
 * endpoint over the wire. The purpose is to cover the live HTTP
 * surface — body parsing, error envelopes, status codes, method
 * handling — and to prove the end-to-end path from fetch to the
 * coordinator's `manualPlay` domain method works without mocks.
 *
 * Coverage:
 *   1. Request validation errors:
 *        - 400 bad_json for non-JSON body
 *        - 400 bad_body for missing / wrongly-typed fields
 *        - 400 bad_body when action shape is invalid
 *   2. Unknown match → 200 ok:false reason:unknown_match (so the UI
 *      has a single rejection branch)
 *   3. Domain rejections surfaced over HTTP:
 *        - match_not_started before the engine starts
 *        - not_owner when authToken doesn't belong to the seat
 *        - autonomy_on when the card's autonomy isn't flipped off
 *        - unknown_card when cardId+action shape are inconsistent
 *        - not_awaited_seat when a non-awaited seat tries to resolve
 *   4. Happy path: wolf seat + autonomy=off + valid pick_target →
 *      200 ok:true with `round` + `phase` echo
 *   5. Method handling: 405 for DELETE, 204 for OPTIONS preflight
 *
 * Test construction notes:
 *   - To exercise the happy path we need an awaiting state in the
 *     engine. With no bridges the engine runs to completion
 *     synchronously on its fallback policy, so we drive the shared
 *     agent hub with silent fake connections (one per seat) to wedge
 *     the engine at its first awaiting (`night_wolves`). This mirrors
 *     the `makeWedgedHarness` pattern in `demo-coordinator.test.ts`.
 *   - Autonomy is flipped off in-process (via `coordinator.setCardAutonomy`)
 *     before the happy-path HTTP call so the only thing under test is
 *     the HTTP → coordinator plumbing, not the autonomy flow itself
 *     (that has its own dedicated HTTP test file).
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createServer, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";

import {
  ManualRolePowerPlayResponseSchema,
  type ManualRolePowerPlayResponse,
} from "@openclaw-werewolf/protocol";

import { MatchManager } from "../../src/bus/match-manager";
import type { ManagedMatchSpec } from "../../src/bus/match-manager";
import { AgentHubRouter } from "../../src/bus/agent-hub";
import { SpectateHubRouter } from "../../src/bus/spectate-hub";
import { tryHandleApiRequest } from "../../src/bus/http-routes";
import { STANDARD_9P_BOARD } from "../../src/game/roles";
import type { MatchConfig, SeatAssignment } from "../../src/game/types";
import type { JoinCodeEntry } from "../../src/bus/demo-coordinator";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const MATCH_ID = "http-manual-1";
const AUTH_TOKEN_SEAT_1 = "seat-1-auth-token-000000000000";
const AUTH_TOKEN_SEAT_4 = "seat-4-auth-token-000000000000";
const AUTH_TOKEN_SEAT_7 = "seat-7-auth-token-000000000000";

// Canonical 9-seat shuffle (matches STANDARD_9P_BOARD role multiset).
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

function tokenFor(seat: number): string {
  if (seat === 1) return AUTH_TOKEN_SEAT_1;
  if (seat === 4) return AUTH_TOKEN_SEAT_4;
  if (seat === 7) return AUTH_TOKEN_SEAT_7;
  return `seat-${seat}-auth-token-000000000000`;
}

function buildSpec(): ManagedMatchSpec {
  const joinCodes = new Map<string, JoinCodeEntry>();
  for (const a of ASSIGNMENTS) {
    joinCodes.set(`http-seat-${a.seatNo}`, {
      seat: a.seatNo,
      authToken: tokenFor(a.seatNo),
    });
  }
  return {
    matchId: MATCH_ID,
    displayCode: "HTTP",
    config: CONFIG,
    assignments: ASSIGNMENTS,
    joinCodes,
    createdBy: null,
  };
}

// ---------------------------------------------------------------------------
// Silent connection — wedges the engine at its first awaiting so the
// coordinator's manual-play code path has a real awaiting to resolve.
// ---------------------------------------------------------------------------

class SilentAgentConnection {
  readonly sent: string[] = [];
  send(data: string): void {
    this.sent.push(data);
  }
  close(): void {}
}

// ---------------------------------------------------------------------------
// Harness — real http.Server routed through `tryHandleApiRequest`.
// ---------------------------------------------------------------------------

interface Harness {
  readonly baseUrl: string;
  readonly manager: MatchManager;
  readonly agentHub: AgentHubRouter;
  readonly logs: string[];
  close(): Promise<void>;
}

async function startHarness(): Promise<Harness> {
  const logs: string[] = [];
  const spectateHub = new SpectateHubRouter();
  const manager = new MatchManager({
    spectateHub,
    onLog: (m) => logs.push(m),
    rng: Math.random,
    now: () => 1_700_000_000_000,
    idGen: () => `id-${logs.length}`,
  });
  const agentHub = new AgentHubRouter({
    registry: manager,
    dispatcher: manager,
  });
  manager.attachAgentHub(agentHub);
  manager.registerMatch(buildSpec());

  const server: HttpServer = createServer((req, res) => {
    void (async () => {
      const handled = await tryHandleApiRequest(req, res, manager, (m) =>
        logs.push(m),
      );
      if (!handled) {
        res.writeHead(404, { "content-type": "text/plain" });
        res.end("not handled");
      }
    })().catch((err) => {
      if (!res.headersSent) {
        res.writeHead(500, { "content-type": "text/plain" });
      }
      res.end(`fatal: ${err instanceof Error ? err.message : String(err)}`);
    });
  });

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  return {
    baseUrl,
    manager,
    agentHub,
    logs,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}

/**
 * Wedge the engine at `night_wolves` by binding every seat through
 * the real hub handshake with silent connections that never reply.
 * Returns after flushing one microtask so `engine.start()` has run
 * and the first awaiting is live.
 */
async function wedgeEngine(h: Harness): Promise<void> {
  for (const a of ASSIGNMENTS) {
    const conn = new SilentAgentConnection();
    const sid = h.agentHub.onConnect(conn);
    h.agentHub.onMessage(
      sid,
      JSON.stringify({
        type: "hello",
        joinCode: `http-seat-${a.seatNo}`,
        authToken: tokenFor(a.seatNo),
        bridgeVersion: "test-0.0.1",
      }),
    );
  }
  await Promise.resolve();
}

function postManual(baseUrl: string, matchId: string, body: unknown) {
  return fetch(`${baseUrl}/api/matches/${matchId}/manual-play`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("HTTP · /api/matches/:id/manual-play · request validation", () => {
  let h: Harness | null = null;

  beforeEach(async () => {
    h = await startHarness();
  });

  afterEach(async () => {
    await h?.close();
    h = null;
  });

  it("returns 400 bad_json when the body is not valid JSON", async () => {
    const res = await fetch(`${h!.baseUrl}/api/matches/${MATCH_ID}/manual-play`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{not-json",
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("bad_json");
  });

  it("returns 400 bad_body when required fields are missing", async () => {
    const res = await postManual(h!.baseUrl, MATCH_ID, {
      seat: 1,
      authToken: AUTH_TOKEN_SEAT_1,
      // missing cardId + action
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("bad_body");
  });

  it("returns 400 bad_body when action shape is invalid", async () => {
    const res = await postManual(h!.baseUrl, MATCH_ID, {
      seat: 1,
      authToken: AUTH_TOKEN_SEAT_1,
      cardId: "wolf_claw",
      action: { kind: "bogus" },
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("bad_body");
  });

  it("returns 400 bad_body when authToken is too short", async () => {
    const res = await postManual(h!.baseUrl, MATCH_ID, {
      seat: 1,
      authToken: "short",
      cardId: "wolf_claw",
      action: { kind: "pick_target", target: 7 },
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("bad_body");
  });
});

describe("HTTP · /api/matches/:id/manual-play · domain rejections", () => {
  let h: Harness | null = null;

  beforeEach(async () => {
    h = await startHarness();
  });

  afterEach(async () => {
    await h?.close();
    h = null;
  });

  it("returns ok:false reason:unknown_match for an unregistered matchId", async () => {
    const res = await postManual(h!.baseUrl, "no-such-match", {
      seat: 1,
      authToken: AUTH_TOKEN_SEAT_1,
      cardId: "wolf_claw",
      action: { kind: "pick_target", target: 7 },
    });
    expect(res.status).toBe(200);
    const parsed = ManualRolePowerPlayResponseSchema.parse(await res.json());
    expect(parsed.ok).toBe(false);
    if (parsed.ok) throw new Error("expected ok:false");
    expect(parsed.reason).toBe("unknown_match");
  });

  it("returns ok:false reason:match_not_started before the engine runs", async () => {
    // No wedge — no seats bound, engine never started.
    const res = await postManual(h!.baseUrl, MATCH_ID, {
      seat: 1,
      authToken: AUTH_TOKEN_SEAT_1,
      cardId: "wolf_claw",
      action: { kind: "pick_target", target: 7 },
    });
    expect(res.status).toBe(200);
    const parsed = ManualRolePowerPlayResponseSchema.parse(await res.json());
    expect(parsed.ok).toBe(false);
    if (parsed.ok) throw new Error("expected ok:false");
    expect(parsed.reason).toBe("match_not_started");
  });

  it("returns ok:false reason:not_owner when authToken doesn't match the seat", async () => {
    await wedgeEngine(h!);
    const res = await postManual(h!.baseUrl, MATCH_ID, {
      seat: 1,
      authToken: AUTH_TOKEN_SEAT_4, // wrong seat's token
      cardId: "wolf_claw",
      action: { kind: "pick_target", target: 7 },
    });
    expect(res.status).toBe(200);
    const parsed = ManualRolePowerPlayResponseSchema.parse(await res.json());
    expect(parsed.ok).toBe(false);
    if (parsed.ok) throw new Error("expected ok:false");
    expect(parsed.reason).toBe("not_owner");

    // The route logs auth rejections so we can spot token misuse.
    expect(h!.logs.some((m) => m.includes("manual-play auth rejected"))).toBe(
      true,
    );
  });

  it("returns ok:false reason:autonomy_on when wolf_claw autonomy is not flipped off", async () => {
    await wedgeEngine(h!);
    // wolf_claw defaults to autonomy=on. Without flipping it off the
    // manual-play attempt races the LLM path and is rejected.
    const res = await postManual(h!.baseUrl, MATCH_ID, {
      seat: 1,
      authToken: AUTH_TOKEN_SEAT_1,
      cardId: "wolf_claw",
      action: { kind: "pick_target", target: 7 },
    });
    expect(res.status).toBe(200);
    const parsed = ManualRolePowerPlayResponseSchema.parse(await res.json());
    expect(parsed.ok).toBe(false);
    if (parsed.ok) throw new Error("expected ok:false");
    expect(parsed.reason).toBe("autonomy_on");
  });

  it("returns ok:false reason:unknown_card when cardId+action are inconsistent", async () => {
    await wedgeEngine(h!);
    // Wolf seat trying to "play" witch_poison with pick_target shape.
    const res = await postManual(h!.baseUrl, MATCH_ID, {
      seat: 1,
      authToken: AUTH_TOKEN_SEAT_1,
      cardId: "witch_poison",
      action: { kind: "pick_target", target: 7 },
    });
    expect(res.status).toBe(200);
    const parsed = ManualRolePowerPlayResponseSchema.parse(await res.json());
    expect(parsed.ok).toBe(false);
    if (parsed.ok) throw new Error("expected ok:false");
    expect(parsed.reason).toBe("unknown_card");
  });

  it("returns ok:false reason:not_awaited_seat when a non-wolf seat tries wolf_claw during wolf_vote", async () => {
    await wedgeEngine(h!);
    // Seat 7 is a villager and not in the wolf_vote awaiting set.
    const res = await postManual(h!.baseUrl, MATCH_ID, {
      seat: 7,
      authToken: AUTH_TOKEN_SEAT_7,
      cardId: "wolf_claw",
      action: { kind: "pick_target", target: 2 },
    });
    expect(res.status).toBe(200);
    const parsed = ManualRolePowerPlayResponseSchema.parse(await res.json());
    expect(parsed.ok).toBe(false);
    if (parsed.ok) throw new Error("expected ok:false");
    expect(parsed.reason).toBe("not_awaited_seat");
  });

  it("returns ok:false reason:bad_target when the target is not a living seat", async () => {
    await wedgeEngine(h!);
    // Flip autonomy off so we get past that gate.
    const coordinator = h!.manager.getCoordinator(MATCH_ID);
    expect(coordinator).not.toBeNull();
    coordinator!.setCardAutonomy({
      seat: 1,
      authToken: AUTH_TOKEN_SEAT_1,
      cardId: "wolf_claw",
      mode: "off",
    });

    const res = await postManual(h!.baseUrl, MATCH_ID, {
      seat: 1,
      authToken: AUTH_TOKEN_SEAT_1,
      cardId: "wolf_claw",
      action: { kind: "pick_target", target: 99 },
    });
    expect(res.status).toBe(200);
    const parsed = ManualRolePowerPlayResponseSchema.parse(await res.json());
    expect(parsed.ok).toBe(false);
    if (parsed.ok) throw new Error("expected ok:false");
    expect(parsed.reason).toBe("bad_target");
  });
});

describe("HTTP · /api/matches/:id/manual-play · happy path", () => {
  let h: Harness | null = null;

  beforeEach(async () => {
    h = await startHarness();
  });

  afterEach(async () => {
    await h?.close();
    h = null;
  });

  it("resolves wolf_claw over the wire and echoes round+phase", async () => {
    await wedgeEngine(h!);

    const coordinator = h!.manager.getCoordinator(MATCH_ID);
    expect(coordinator).not.toBeNull();
    // Flip autonomy off for seat 1 so manual play is authorized.
    coordinator!.setCardAutonomy({
      seat: 1,
      authToken: AUTH_TOKEN_SEAT_1,
      cardId: "wolf_claw",
      mode: "off",
    });

    const res = await postManual(h!.baseUrl, MATCH_ID, {
      seat: 1,
      authToken: AUTH_TOKEN_SEAT_1,
      cardId: "wolf_claw",
      action: { kind: "pick_target", target: 7 },
    });
    expect(res.status).toBe(200);
    const parsed = ManualRolePowerPlayResponseSchema.parse(await res.json());
    const payload: ManualRolePowerPlayResponse = parsed;
    expect(payload.ok).toBe(true);
    if (!payload.ok) throw new Error("expected ok:true");
    expect(payload.round).toBeGreaterThanOrEqual(0);
    expect(typeof payload.phase).toBe("string");
    expect(payload.phase.length).toBeGreaterThan(0);
  });
});

describe("HTTP · /api/matches/:id/manual-play · method handling", () => {
  let h: Harness | null = null;

  beforeEach(async () => {
    h = await startHarness();
  });

  afterEach(async () => {
    await h?.close();
    h = null;
  });

  it("returns 405 for an unsupported method (e.g. DELETE)", async () => {
    const res = await fetch(
      `${h!.baseUrl}/api/matches/${MATCH_ID}/manual-play`,
      { method: "DELETE" },
    );
    expect(res.status).toBe(405);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("method_not_allowed");
  });

  it("answers an OPTIONS preflight with 204 and permissive CORS headers", async () => {
    const res = await fetch(
      `${h!.baseUrl}/api/matches/${MATCH_ID}/manual-play`,
      { method: "OPTIONS" },
    );
    expect(res.status).toBe(204);
    expect(res.headers.get("access-control-allow-methods")).toContain("POST");
  });
});
