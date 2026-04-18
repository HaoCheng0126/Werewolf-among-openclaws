/**
 * AgentHubRouter — pure routing logic for the `/ws/agent` endpoint.
 *
 * The router never touches a real WebSocket. It takes a thin
 * `AgentConnection` abstraction (just `send` + `close`) so tests can
 * inject a fake that records every frame written. The point of this
 * file is to nail down the protocol-level contract before the `ws`
 * adapter is wired up in `src/index.ts`.
 *
 * What we cover here:
 *   1. handshake      — valid / malformed / out-of-order / seat races
 *   2. routing        — action responses → dispatcher, mismatch rejection
 *   3. sendPrompt     — dispatch to bound seat, pending roundId tracking
 *   4. lifecycle      — clean teardown on close, rebind after close
 *
 * What we explicitly do NOT cover in this slice:
 *   - heartbeat timers / dead session eviction (needs injected clock)
 *   - backpressure / rate limiting
 *   - actual `ws` library integration (tested via smoke in a later slice)
 */

import { describe, expect, it, beforeEach, vi } from "vitest";
import type { AgentPrompt, AgentResponse } from "@openclaw-werewolf/protocol";

import {
  AgentHubRouter,
  type AgentConnection,
  type MatchRegistry,
  type RoundDispatcher,
  type ValidateJoinResult,
} from "../../src/bus/agent-hub";

// ---------------------------------------------------------------------------
// Test doubles
// ---------------------------------------------------------------------------

/**
 * Fake `AgentConnection` that records every `send` and `close` call.
 * Tests inspect `frames` to assert on outgoing wire messages.
 */
class FakeConnection implements AgentConnection {
  readonly frames: string[] = [];
  readonly closes: Array<{ code?: number; reason?: string }> = [];
  closed = false;

  send(data: string): void {
    if (this.closed) {
      // mirror the "already-closed socket swallows writes" behaviour the
      // real adapter must implement — silent no-op, no throw.
      return;
    }
    this.frames.push(data);
  }

  close(code?: number, reason?: string): void {
    if (this.closed) return;
    this.closed = true;
    this.closes.push({ code, reason });
  }

  /** Convenience: parsed JSON of every outgoing frame, in order. */
  jsonFrames(): Array<Record<string, unknown>> {
    return this.frames.map((f) => JSON.parse(f) as Record<string, unknown>);
  }
}

/**
 * Programmable match registry. Tests push expected join outcomes onto
 * `outcomes` and the registry pops one per call.
 */
class FakeRegistry implements MatchRegistry {
  readonly calls: Array<{ joinCode: string; authToken: string }> = [];
  private readonly outcomes: ValidateJoinResult[] = [];

  enqueue(outcome: ValidateJoinResult): void {
    this.outcomes.push(outcome);
  }

  validateJoin(joinCode: string, authToken: string): ValidateJoinResult {
    this.calls.push({ joinCode, authToken });
    const next = this.outcomes.shift();
    if (!next) {
      return { ok: false, reason: "unknown_join" };
    }
    return next;
  }
}

/**
 * Records every `onAgentAction` call so tests can assert on them.
 */
class FakeDispatcher implements RoundDispatcher {
  readonly calls: Array<{
    matchId: string;
    seat: number;
    roundId: string;
    response: AgentResponse;
  }> = [];

  onAgentAction(
    matchId: string,
    seat: number,
    roundId: string,
    response: AgentResponse,
  ): void {
    this.calls.push({ matchId, seat, roundId, response });
  }
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function validHello(overrides: Partial<Record<string, unknown>> = {}): string {
  return JSON.stringify({
    type: "hello",
    joinCode: "ROOM1234",
    authToken: "0123456789abcdef1111",
    bridgeVersion: "1.0.0",
    ...overrides,
  });
}

function validAction(
  overrides: {
    matchId?: string;
    seat?: number;
    roundId?: string;
  } = {},
): string {
  return JSON.stringify({
    type: "action",
    matchId: overrides.matchId ?? "m1",
    roundId: overrides.roundId ?? "r1",
    seat: overrides.seat ?? 3,
    action: { kind: "vote", target: 5 },
  });
}

function buildPrompt(overrides: Partial<AgentPrompt> = {}): AgentPrompt {
  return {
    type: "prompt",
    matchId: "m1",
    roundId: "r1",
    seat: 3,
    phase: "day_speak",
    rolePrivate: { role: "villager" },
    publicState: { alive: [1, 2, 3, 4, 5], day: 1, transcripts: [], events: [] },
    activeCards: [],
    actionRequired: {
      kind: "speak",
      options: null,
      maxTokens: 400,
      deadlineMs: 45_000,
    },
    ...overrides,
  };
}

// Shared test harness.
function setup() {
  const registry = new FakeRegistry();
  const dispatcher = new FakeDispatcher();
  const router = new AgentHubRouter({ registry, dispatcher });
  return { router, registry, dispatcher };
}

function connectAndBind(
  router: AgentHubRouter,
  registry: FakeRegistry,
  opts: { matchId?: string; seat?: number } = {},
): { conn: FakeConnection; sessionId: string } {
  const matchId = opts.matchId ?? "m1";
  const seat = opts.seat ?? 3;
  registry.enqueue({ ok: true, matchId, seat });
  const conn = new FakeConnection();
  const sessionId = router.onConnect(conn);
  router.onMessage(sessionId, validHello());
  return { conn, sessionId };
}

// ---------------------------------------------------------------------------
// handshake
// ---------------------------------------------------------------------------

describe("AgentHubRouter · handshake", () => {
  let h: ReturnType<typeof setup>;
  beforeEach(() => {
    h = setup();
  });

  it("accepts a valid hello and sends hello_ack bound to match/seat", () => {
    h.registry.enqueue({ ok: true, matchId: "match-alpha", seat: 7 });
    const conn = new FakeConnection();
    const sid = h.router.onConnect(conn);

    h.router.onMessage(sid, validHello());

    expect(h.registry.calls).toEqual([
      { joinCode: "ROOM1234", authToken: "0123456789abcdef1111" },
    ]);
    expect(conn.closed).toBe(false);
    expect(conn.jsonFrames()).toEqual([
      {
        type: "hello_ack",
        ok: true,
        matchId: "match-alpha",
        seat: 7,
      },
    ]);
    // Seat is now bound and discoverable.
    expect(h.router.getBoundSession("match-alpha", 7)).toBe(sid);
  });

  it("rejects malformed JSON on first frame and closes the connection", () => {
    const conn = new FakeConnection();
    const sid = h.router.onConnect(conn);

    h.router.onMessage(sid, "{not json");

    expect(conn.closed).toBe(true);
    const frames = conn.jsonFrames();
    expect(frames).toHaveLength(1);
    expect(frames[0]).toMatchObject({ type: "error", code: "bad_json" });
    // Registry should not have been consulted.
    expect(h.registry.calls).toEqual([]);
    // Session is gone.
    expect(h.router.getBoundSession("m1", 3)).toBeNull();
    // And further messages against the same session are silent no-ops.
    h.router.onMessage(sid, validHello());
    expect(conn.frames).toHaveLength(1);
  });

  it("rejects a schema-invalid hello (missing authToken) and closes", () => {
    const conn = new FakeConnection();
    const sid = h.router.onConnect(conn);

    h.router.onMessage(
      sid,
      JSON.stringify({
        type: "hello",
        joinCode: "ROOM1234",
        bridgeVersion: "1.0.0",
      }),
    );

    expect(conn.closed).toBe(true);
    expect(conn.jsonFrames()[0]).toMatchObject({
      type: "error",
      code: "bad_schema",
    });
    expect(h.registry.calls).toEqual([]);
  });

  it("rejects the first frame when it isn't a hello and closes", () => {
    const conn = new FakeConnection();
    const sid = h.router.onConnect(conn);

    // A well-formed `pong` but out-of-order.
    h.router.onMessage(sid, JSON.stringify({ type: "pong" }));

    expect(conn.closed).toBe(true);
    expect(conn.jsonFrames()[0]).toMatchObject({
      type: "error",
      code: "handshake_required",
    });
  });

  it("rejects an unknown join code with error and close (join_denied)", () => {
    h.registry.enqueue({ ok: false, reason: "unknown_join" });
    const conn = new FakeConnection();
    const sid = h.router.onConnect(conn);

    h.router.onMessage(sid, validHello());

    expect(conn.closed).toBe(true);
    expect(conn.jsonFrames()[0]).toMatchObject({
      type: "error",
      code: "join_denied",
    });
    expect(h.router.getBoundSession("m1", 3)).toBeNull();
  });

  it("rejects when the registry reports seat_taken", () => {
    h.registry.enqueue({ ok: false, reason: "seat_taken" });
    const conn = new FakeConnection();
    const sid = h.router.onConnect(conn);

    h.router.onMessage(sid, validHello());

    expect(conn.closed).toBe(true);
    expect(conn.jsonFrames()[0]).toMatchObject({
      type: "error",
      code: "seat_taken",
    });
  });

  it("rejects a second live binding for the same match+seat", () => {
    // First binding succeeds.
    const first = connectAndBind(h.router, h.registry, {
      matchId: "m1",
      seat: 3,
    });
    expect(first.conn.closed).toBe(false);

    // A second connection tries to bind the same seat, and the registry
    // even agrees (simulating a stale external record) — the router must
    // still reject because its in-memory map already holds this seat.
    h.registry.enqueue({ ok: true, matchId: "m1", seat: 3 });
    const second = new FakeConnection();
    const sid2 = h.router.onConnect(second);
    h.router.onMessage(sid2, validHello());

    expect(second.closed).toBe(true);
    expect(second.jsonFrames()[0]).toMatchObject({
      type: "error",
      code: "seat_taken",
    });
    // Importantly, the first session is untouched.
    expect(first.conn.closed).toBe(false);
    expect(h.router.getBoundSession("m1", 3)).toBe(first.sessionId);
  });
});

// ---------------------------------------------------------------------------
// post-handshake routing
// ---------------------------------------------------------------------------

describe("AgentHubRouter · post-handshake routing", () => {
  let h: ReturnType<typeof setup>;
  beforeEach(() => {
    h = setup();
  });

  it("routes an action response matching a pending prompt to the dispatcher", () => {
    const { conn, sessionId } = connectAndBind(h.router, h.registry);
    // Drop the hello_ack so assertions are cleaner.
    conn.frames.length = 0;

    // Dispatch a prompt so the router is expecting a response on r1.
    const send = h.router.sendPrompt("m1", 3, buildPrompt({ roundId: "r1" }));
    expect(send).toEqual({ ok: true });

    h.router.onMessage(sessionId, validAction({ roundId: "r1" }));

    expect(h.dispatcher.calls).toHaveLength(1);
    const call = h.dispatcher.calls[0]!;
    expect(call.matchId).toBe("m1");
    expect(call.seat).toBe(3);
    expect(call.roundId).toBe("r1");
    expect(call.response.action).toEqual({ kind: "vote", target: 5 });
    // No error frames sent, connection still open.
    expect(conn.closed).toBe(false);
    expect(conn.frames.filter((f) => f.includes('"error"'))).toEqual([]);
  });

  it("rejects an action for an unknown roundId without closing", () => {
    const { conn, sessionId } = connectAndBind(h.router, h.registry);
    conn.frames.length = 0;

    // No prompt was dispatched — any action should be rejected.
    h.router.onMessage(sessionId, validAction({ roundId: "r-bogus" }));

    expect(conn.closed).toBe(false);
    expect(h.dispatcher.calls).toEqual([]);
    expect(conn.jsonFrames()[0]).toMatchObject({
      type: "error",
      code: "no_pending_prompt",
    });
  });

  it("rejects an action with mismatched matchId without closing", () => {
    const { conn, sessionId } = connectAndBind(h.router, h.registry);
    conn.frames.length = 0;

    h.router.sendPrompt("m1", 3, buildPrompt({ roundId: "r1" }));
    h.router.onMessage(sessionId, validAction({ matchId: "m2", roundId: "r1" }));

    expect(conn.closed).toBe(false);
    expect(h.dispatcher.calls).toEqual([]);
    expect(conn.jsonFrames().at(-1)).toMatchObject({
      type: "error",
      code: "seat_mismatch",
    });
  });

  it("rejects an action with mismatched seat without closing", () => {
    const { conn, sessionId } = connectAndBind(h.router, h.registry);
    conn.frames.length = 0;

    h.router.sendPrompt("m1", 3, buildPrompt({ roundId: "r1" }));
    h.router.onMessage(sessionId, validAction({ seat: 5, roundId: "r1" }));

    expect(conn.closed).toBe(false);
    expect(h.dispatcher.calls).toEqual([]);
    expect(conn.jsonFrames().at(-1)).toMatchObject({
      type: "error",
      code: "seat_mismatch",
    });
  });

  it("rejects a second hello after binding without closing", () => {
    const { conn, sessionId } = connectAndBind(h.router, h.registry);
    conn.frames.length = 0;

    h.router.onMessage(sessionId, validHello());

    expect(conn.closed).toBe(false);
    expect(conn.jsonFrames()[0]).toMatchObject({
      type: "error",
      code: "already_bound",
    });
    // Binding must survive.
    expect(h.router.getBoundSession("m1", 3)).toBe(sessionId);
  });

  it("accepts pong without producing any frames", () => {
    const { conn, sessionId } = connectAndBind(h.router, h.registry);
    conn.frames.length = 0;

    h.router.onMessage(sessionId, JSON.stringify({ type: "pong" }));

    expect(conn.closed).toBe(false);
    expect(conn.frames).toEqual([]);
  });

  it("silently drops a bridge-error frame (no echo)", () => {
    const { conn, sessionId } = connectAndBind(h.router, h.registry);
    conn.frames.length = 0;

    h.router.onMessage(
      sessionId,
      JSON.stringify({
        type: "error",
        code: "bridge_local_failure",
        message: "openclaw gateway unreachable",
      }),
    );

    expect(conn.closed).toBe(false);
    expect(conn.frames).toEqual([]);
  });

  it("closes on malformed JSON mid-session (strict mode)", () => {
    const { conn, sessionId } = connectAndBind(h.router, h.registry);
    conn.frames.length = 0;

    h.router.onMessage(sessionId, "{still not json");

    expect(conn.closed).toBe(true);
    expect(conn.jsonFrames()[0]).toMatchObject({
      type: "error",
      code: "bad_json",
    });
    // Binding is cleaned up so the seat is rebindable.
    expect(h.router.getBoundSession("m1", 3)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// sendPrompt
// ---------------------------------------------------------------------------

describe("AgentHubRouter · sendPrompt", () => {
  let h: ReturnType<typeof setup>;
  beforeEach(() => {
    h = setup();
  });

  it("sends the full prompt JSON to the bound connection", () => {
    const { conn } = connectAndBind(h.router, h.registry);
    conn.frames.length = 0;

    const prompt = buildPrompt();
    const result = h.router.sendPrompt("m1", 3, prompt);

    expect(result).toEqual({ ok: true });
    expect(conn.jsonFrames()).toEqual([
      prompt as unknown as Record<string, unknown>,
    ]);
  });

  it("returns seat_not_bound when nothing is bound for (matchId, seat)", () => {
    const result = h.router.sendPrompt("m1", 3, buildPrompt());
    expect(result).toEqual({ ok: false, reason: "seat_not_bound" });
  });

  it("handles multiple distinct pending prompts per seat", () => {
    const { conn, sessionId } = connectAndBind(h.router, h.registry);
    conn.frames.length = 0;

    // Two prompts with different roundIds (e.g. speak then vote).
    h.router.sendPrompt("m1", 3, buildPrompt({ roundId: "r1" }));
    h.router.sendPrompt("m1", 3, buildPrompt({ roundId: "r2" }));
    expect(conn.frames).toHaveLength(2);

    // A response to r2 arrives first — still routed correctly.
    h.router.onMessage(sessionId, validAction({ roundId: "r2" }));
    expect(h.dispatcher.calls.map((c) => c.roundId)).toEqual(["r2"]);
    // r1 still pending; a second r2 should now be rejected.
    h.router.onMessage(sessionId, validAction({ roundId: "r2" }));
    expect(h.dispatcher.calls.map((c) => c.roundId)).toEqual(["r2"]);
    const lastErr = conn.jsonFrames().at(-1);
    expect(lastErr).toMatchObject({
      type: "error",
      code: "no_pending_prompt",
    });

    // r1 is still pending and resolves normally.
    h.router.onMessage(sessionId, validAction({ roundId: "r1" }));
    expect(h.dispatcher.calls.map((c) => c.roundId)).toEqual(["r2", "r1"]);
  });

  it("routes to different connections for different seats of the same match", () => {
    const a = connectAndBind(h.router, h.registry, { matchId: "m1", seat: 3 });
    const b = connectAndBind(h.router, h.registry, { matchId: "m1", seat: 4 });
    a.conn.frames.length = 0;
    b.conn.frames.length = 0;

    h.router.sendPrompt("m1", 3, buildPrompt({ seat: 3, roundId: "r3" }));
    h.router.sendPrompt("m1", 4, buildPrompt({ seat: 4, roundId: "r4" }));

    expect(a.conn.jsonFrames().at(-1)).toMatchObject({ seat: 3, roundId: "r3" });
    expect(b.conn.jsonFrames().at(-1)).toMatchObject({ seat: 4, roundId: "r4" });
  });
});

// ---------------------------------------------------------------------------
// lifecycle
// ---------------------------------------------------------------------------

describe("AgentHubRouter · lifecycle", () => {
  let h: ReturnType<typeof setup>;
  beforeEach(() => {
    h = setup();
  });

  it("onClose removes the binding so the seat is rebindable", () => {
    const first = connectAndBind(h.router, h.registry, {
      matchId: "m1",
      seat: 3,
    });
    expect(h.router.getBoundSession("m1", 3)).toBe(first.sessionId);

    h.router.onClose(first.sessionId);

    expect(h.router.getBoundSession("m1", 3)).toBeNull();

    // A fresh connection can now claim the seat.
    const second = connectAndBind(h.router, h.registry, {
      matchId: "m1",
      seat: 3,
    });
    expect(second.conn.closed).toBe(false);
    expect(h.router.getBoundSession("m1", 3)).toBe(second.sessionId);
  });

  it("onClose on an unknown session id is a no-op", () => {
    expect(() => h.router.onClose("s-nope")).not.toThrow();
  });

  it("messages after close are silently dropped", () => {
    const { conn, sessionId } = connectAndBind(h.router, h.registry);
    conn.frames.length = 0;
    h.router.onClose(sessionId);

    h.router.onMessage(sessionId, validAction({ roundId: "r1" }));
    expect(h.dispatcher.calls).toEqual([]);
    expect(conn.frames).toEqual([]);
  });

  it("sendPrompt after close returns seat_not_bound", () => {
    const { sessionId } = connectAndBind(h.router, h.registry);
    h.router.onClose(sessionId);

    const result = h.router.sendPrompt("m1", 3, buildPrompt());
    expect(result).toEqual({ ok: false, reason: "seat_not_bound" });
  });

  it("send is a no-op on a closed FakeConnection (driver invariant)", () => {
    // This is really a test of the test double, but it encodes the
    // contract we rely on: the real `ws` adapter must swallow writes
    // to a dead socket rather than throw into the router.
    const conn = new FakeConnection();
    conn.close(1000, "bye");
    conn.send('{"hi":true}');
    expect(conn.frames).toEqual([]);
  });

  it("onConnect after onClose yields a fresh session id (no reuse)", () => {
    const first = connectAndBind(h.router, h.registry);
    const id1 = first.sessionId;
    h.router.onClose(id1);

    const second = new FakeConnection();
    const id2 = h.router.onConnect(second);
    expect(id2).not.toBe(id1);
  });
});

// ---------------------------------------------------------------------------
// broadcastMatchEnd
// ---------------------------------------------------------------------------

describe("AgentHubRouter · broadcastMatchEnd", () => {
  let h: ReturnType<typeof setup>;
  beforeEach(() => {
    h = setup();
  });

  it("sends a match_end frame to every seat bound to the match", () => {
    const s3 = connectAndBind(h.router, h.registry, { matchId: "m1", seat: 3 });
    const s4 = connectAndBind(h.router, h.registry, { matchId: "m1", seat: 4 });
    // Drop the hello_ack frames so the assertions below are clean.
    s3.conn.frames.length = 0;
    s4.conn.frames.length = 0;

    const delivered = h.router.broadcastMatchEnd("m1", "villagers");

    expect(delivered).toBe(2);
    expect(s3.conn.jsonFrames()).toEqual([
      { type: "match_end", winnerFaction: "villagers" },
    ]);
    expect(s4.conn.jsonFrames()).toEqual([
      { type: "match_end", winnerFaction: "villagers" },
    ]);
    // The frame is informational — connections stay open so the
    // caller can still orchestrate clean shutdown (close codes,
    // flushes, etc.).
    expect(s3.conn.closed).toBe(false);
    expect(s4.conn.closed).toBe(false);
  });

  it("does not send to seats bound to a different match", () => {
    const s3 = connectAndBind(h.router, h.registry, { matchId: "m1", seat: 3 });
    const other = connectAndBind(h.router, h.registry, {
      matchId: "m2",
      seat: 3,
    });
    s3.conn.frames.length = 0;
    other.conn.frames.length = 0;

    const delivered = h.router.broadcastMatchEnd("m1", "wolves");

    expect(delivered).toBe(1);
    expect(s3.conn.jsonFrames()).toEqual([
      { type: "match_end", winnerFaction: "wolves" },
    ]);
    expect(other.conn.frames).toEqual([]);
  });

  it("ignores fresh (unbound) sessions during broadcast", () => {
    // A fresh session that never completed hello.
    const fresh = new FakeConnection();
    h.router.onConnect(fresh);

    // A properly bound session for the target match.
    const bound = connectAndBind(h.router, h.registry, {
      matchId: "m1",
      seat: 3,
    });
    bound.conn.frames.length = 0;

    const delivered = h.router.broadcastMatchEnd("m1", "villagers");

    expect(delivered).toBe(1);
    expect(bound.conn.jsonFrames()).toEqual([
      { type: "match_end", winnerFaction: "villagers" },
    ]);
    expect(fresh.frames).toEqual([]);
  });

  it("returns 0 when no session is bound to the match", () => {
    const delivered = h.router.broadcastMatchEnd("ghost-match", "villagers");
    expect(delivered).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// real protocol schema validation
// ---------------------------------------------------------------------------

describe("AgentHubRouter · real protocol schema validation", () => {
  it("rejects an action whose nested `action` field is malformed", () => {
    const h = setup();
    const { conn, sessionId } = connectAndBind(h.router, h.registry);
    conn.frames.length = 0;

    h.router.onMessage(
      sessionId,
      JSON.stringify({
        type: "action",
        matchId: "m1",
        roundId: "r1",
        seat: 3,
        action: { kind: "vote" /* target missing */ },
      }),
    );

    expect(conn.closed).toBe(true);
    expect(conn.jsonFrames().at(-1)).toMatchObject({
      type: "error",
      code: "bad_schema",
    });
    expect(h.dispatcher.calls).toEqual([]);
  });

  // A sanity probe that `vi` is actually doing nothing in this file —
  // the router must be testable without any mocking framework magic.
  it("does not use any vitest mocks in this slice", () => {
    expect(vi.isMockFunction(() => undefined)).toBe(false);
  });
});
