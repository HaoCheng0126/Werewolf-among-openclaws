/**
 * HTTP integration tests for `/api/matches/:id/card-autonomy`.
 *
 * These tests boot a real Node HTTP server backed by the same
 * `tryHandleApiRequest` router production uses, then hit the
 * card-autonomy endpoints over the wire. We want live coverage for:
 *
 *   1. GET without auth → 400 / 401 / 404 paths
 *   2. GET with valid per-seat auth → entries seeded from the
 *      registry's `defaultAutonomy`
 *   3. POST (toggle one card to "off") → 200 `ok: true` with an
 *      `entries` snapshot that reflects the override
 *   4. A subsequent GET surfaces the override (persistence path)
 *   5. POST with a card the seat doesn't hold → `ok: false,
 *      reason: "not_in_hand"` at HTTP 200
 *   6. POST / GET for an unknown matchId → 404 (GET) or
 *      `ok: false, reason: "unknown_match"` at HTTP 200 (POST, so the
 *      UI has a single error branch).
 *   7. Malformed JSON / body shape → 400 `bad_json` / `bad_body`
 *   8. Cross-seat replay: seat 1's token does not authorize seat 2.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createServer, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";

import {
  GetCardAutonomyResponseSchema,
  SetCardAutonomyResponseSchema,
  type GetCardAutonomyResponse,
  type SetCardAutonomyResponse,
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

const MATCH_ID = "http-autonomy-1";
const AUTH_TOKEN_SEAT_1 = "seat-1-auth-token-000000000000";
const AUTH_TOKEN_SEAT_4 = "seat-4-auth-token-000000000000";
const AUTH_TOKEN_SEAT_7 = "seat-7-auth-token-000000000000";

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

function buildSpec(): ManagedMatchSpec {
  const joinCodes = new Map<string, JoinCodeEntry>();
  const tokensBySeat = new Map<number, string>([
    [1, AUTH_TOKEN_SEAT_1],
    [4, AUTH_TOKEN_SEAT_4],
    [7, AUTH_TOKEN_SEAT_7],
  ]);
  for (const a of ASSIGNMENTS) {
    const token = tokensBySeat.get(a.seatNo) ?? `seat-${a.seatNo}-auth-xxxxxxx`;
    joinCodes.set(`http-seat-${a.seatNo}`, { seat: a.seatNo, authToken: token });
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
// Harness — real http.Server routed to `tryHandleApiRequest`.
// ---------------------------------------------------------------------------

interface Harness {
  readonly baseUrl: string;
  readonly manager: MatchManager;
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
    logs,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("HTTP · /api/matches/:id/card-autonomy · GET", () => {
  let h: Harness | null = null;

  beforeEach(async () => {
    h = await startHarness();
  });

  afterEach(async () => {
    await h?.close();
    h = null;
  });

  it("returns 400 when seat / authToken query params are missing", async () => {
    const res = await fetch(
      `${h!.baseUrl}/api/matches/${MATCH_ID}/card-autonomy`,
    );
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("bad_query");
  });

  it("returns 400 when seat is not a positive integer", async () => {
    const res = await fetch(
      `${h!.baseUrl}/api/matches/${MATCH_ID}/card-autonomy?seat=not-a-number&authToken=${AUTH_TOKEN_SEAT_1}`,
    );
    expect(res.status).toBe(400);
  });

  it("returns 401 when the authToken doesn't match the seat", async () => {
    const res = await fetch(
      `${h!.baseUrl}/api/matches/${MATCH_ID}/card-autonomy?seat=1&authToken=${AUTH_TOKEN_SEAT_4}`,
    );
    expect(res.status).toBe(401);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("unauthorized");
  });

  it("returns 404 for an unknown matchId", async () => {
    const res = await fetch(
      `${h!.baseUrl}/api/matches/no-such-match/card-autonomy?seat=1&authToken=${AUTH_TOKEN_SEAT_1}`,
    );
    expect(res.status).toBe(404);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("unknown_match");
  });

  it("returns the seat's autonomy entries seeded from the registry defaults", async () => {
    const res = await fetch(
      `${h!.baseUrl}/api/matches/${MATCH_ID}/card-autonomy?seat=1&authToken=${AUTH_TOKEN_SEAT_1}`,
    );
    expect(res.status).toBe(200);

    const parsed = GetCardAutonomyResponseSchema.parse(await res.json());
    const payload: GetCardAutonomyResponse = parsed;
    expect(payload.matchId).toBe(MATCH_ID);
    expect(payload.seat).toBe(1);

    const wolfClaw = payload.entries.find((e) => e.cardId === "wolf_claw");
    expect(wolfClaw).toBeDefined();
    expect(["on", "off"]).toContain(wolfClaw!.mode);

    // Symmetry check: in-process API matches HTTP surface exactly.
    const coord = h!.manager.getCoordinator(MATCH_ID);
    expect(coord).not.toBeNull();
    const inProcess = coord!.getCardAutonomyEntries(1);
    expect(payload.entries).toEqual(inProcess);
  });
});

describe("HTTP · /api/matches/:id/card-autonomy · POST", () => {
  let h: Harness | null = null;

  beforeEach(async () => {
    h = await startHarness();
  });

  afterEach(async () => {
    await h?.close();
    h = null;
  });

  async function postAutonomy(body: unknown): Promise<Response> {
    return fetch(`${h!.baseUrl}/api/matches/${MATCH_ID}/card-autonomy`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  }

  it("toggles a valid card to 'off' and returns the updated entries", async () => {
    const res = await postAutonomy({
      seat: 1,
      authToken: AUTH_TOKEN_SEAT_1,
      cardId: "wolf_claw",
      mode: "off",
    });
    expect(res.status).toBe(200);
    const parsed = SetCardAutonomyResponseSchema.parse(await res.json());
    const payload: SetCardAutonomyResponse = parsed;
    expect(payload.ok).toBe(true);
    if (!payload.ok) throw new Error("expected ok:true");

    const wolfClaw = payload.entries.find((e) => e.cardId === "wolf_claw");
    expect(wolfClaw?.mode).toBe("off");
  });

  it("persists the override so a subsequent GET reflects the new mode", async () => {
    await postAutonomy({
      seat: 1,
      authToken: AUTH_TOKEN_SEAT_1,
      cardId: "wolf_claw",
      mode: "off",
    });
    const res = await fetch(
      `${h!.baseUrl}/api/matches/${MATCH_ID}/card-autonomy?seat=1&authToken=${AUTH_TOKEN_SEAT_1}`,
    );
    const payload = GetCardAutonomyResponseSchema.parse(await res.json());
    const wolfClaw = payload.entries.find((e) => e.cardId === "wolf_claw");
    expect(wolfClaw?.mode).toBe("off");

    // Flip back to on; override is replaced, not appended.
    const res2 = await postAutonomy({
      seat: 1,
      authToken: AUTH_TOKEN_SEAT_1,
      cardId: "wolf_claw",
      mode: "on",
    });
    const parsed2 = SetCardAutonomyResponseSchema.parse(await res2.json());
    if (!parsed2.ok) throw new Error("expected ok:true");
    const wolfClaw2 = parsed2.entries.find((e) => e.cardId === "wolf_claw");
    expect(wolfClaw2?.mode).toBe("on");
  });

  it("rejects a card the seat doesn't hold with reason 'not_in_hand'", async () => {
    const res = await postAutonomy({
      seat: 1,
      authToken: AUTH_TOKEN_SEAT_1,
      cardId: "seer_check",
      mode: "off",
    });
    expect(res.status).toBe(200);
    const parsed = SetCardAutonomyResponseSchema.parse(await res.json());
    expect(parsed.ok).toBe(false);
    if (parsed.ok) throw new Error("expected ok:false");
    expect(parsed.reason).toBe("not_in_hand");
  });

  it("rejects cross-seat replay: seat 1's token does not authorize seat 4", async () => {
    const res = await postAutonomy({
      seat: 4,
      authToken: AUTH_TOKEN_SEAT_1,
      cardId: "seer_check",
      mode: "off",
    });
    expect(res.status).toBe(200);
    const parsed = SetCardAutonomyResponseSchema.parse(await res.json());
    expect(parsed.ok).toBe(false);
    if (parsed.ok) throw new Error("expected ok:false");
    expect(parsed.reason).toBe("not_owner");
  });

  it("returns ok:false reason:unknown_match for a POST to a missing matchId", async () => {
    const res = await fetch(
      `${h!.baseUrl}/api/matches/no-such-match/card-autonomy`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          seat: 1,
          authToken: AUTH_TOKEN_SEAT_1,
          cardId: "wolf_claw",
          mode: "off",
        }),
      },
    );
    expect(res.status).toBe(200);
    const parsed = SetCardAutonomyResponseSchema.parse(await res.json());
    expect(parsed.ok).toBe(false);
    if (parsed.ok) throw new Error("expected ok:false");
    expect(parsed.reason).toBe("unknown_match");
  });

  it("returns 400 bad_json when the body is not valid JSON", async () => {
    const res = await fetch(
      `${h!.baseUrl}/api/matches/${MATCH_ID}/card-autonomy`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{this is not json",
      },
    );
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("bad_json");
  });

  it("returns 400 bad_body when the body is missing required fields", async () => {
    const res = await fetch(
      `${h!.baseUrl}/api/matches/${MATCH_ID}/card-autonomy`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ seat: 1, authToken: AUTH_TOKEN_SEAT_1 }),
      },
    );
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("bad_body");
  });

  it("returns 400 bad_body when mode is not 'on' or 'off'", async () => {
    const res = await fetch(
      `${h!.baseUrl}/api/matches/${MATCH_ID}/card-autonomy`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          seat: 1,
          authToken: AUTH_TOKEN_SEAT_1,
          cardId: "wolf_claw",
          mode: "maybe",
        }),
      },
    );
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("bad_body");
  });
});

describe("HTTP · /api/matches/:id/card-autonomy · method handling", () => {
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
      `${h!.baseUrl}/api/matches/${MATCH_ID}/card-autonomy`,
      { method: "DELETE" },
    );
    expect(res.status).toBe(405);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("method_not_allowed");
  });

  it("answers an OPTIONS preflight with 204 and permissive CORS headers", async () => {
    const res = await fetch(
      `${h!.baseUrl}/api/matches/${MATCH_ID}/card-autonomy`,
      { method: "OPTIONS" },
    );
    expect(res.status).toBe(204);
    expect(res.headers.get("access-control-allow-methods")).toContain("POST");
  });
});
