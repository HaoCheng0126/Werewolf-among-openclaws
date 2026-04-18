/**
 * AgentHubRouter — pure routing logic for the `/ws/agent` endpoint.
 *
 * The router holds every bridge connection's protocol-level state and
 * decides what to do with each incoming frame. It never touches a real
 * WebSocket; the `AgentConnection` interface is all it needs. That
 * separation is the point — it keeps the complicated state machine
 * (handshake → bound → pending prompts → close) unit-testable without
 * spinning up real sockets or mocking the `ws` library.
 *
 * Architecture:
 *   - `AgentConnection`       thin transport handle (send/close)
 *   - `MatchRegistry`         plugs in the match lookup (DB/Redis/...)
 *   - `RoundDispatcher`       sink for validated agent actions; the FSM
 *                             runloop lives behind this
 *   - `AgentHubRouter`        pure state machine over the above
 *
 * Outgoing frames use the shared `@openclaw-werewolf/protocol` wire
 * envelopes. Incoming frames are validated with `BridgeToServerSchema`
 * before any routing decision — malformed frames never reach handlers.
 *
 * Closure semantics (strict mode):
 *   - malformed JSON       → error frame, close, session removed
 *   - schema violation     → error frame, close, session removed
 *   - wrong first frame    → error frame, close, session removed
 *   - join denied          → error frame, close, session removed
 *   - protocol error       → error frame, connection kept (bridge may
 *     while bound            recover, e.g. `already_bound`,
 *                            `seat_mismatch`, `no_pending_prompt`)
 */

import {
  BridgeToServerSchema,
  type AgentPrompt,
  type AgentResponse,
  type BridgeHello,
  type Faction,
  type ManualPlayBridgeNotice,
} from "@openclaw-werewolf/protocol";

// ---------------------------------------------------------------------------
// Public interfaces
// ---------------------------------------------------------------------------

/**
 * Minimal transport abstraction that the router uses. The real adapter
 * backs this with a `ws.WebSocket`; tests back it with a queue that
 * records every frame.
 *
 * Implementations must NOT throw on writes after close — callers rely
 * on "closed socket swallows writes" to keep the router simple.
 */
export interface AgentConnection {
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

/**
 * Outcome of `MatchRegistry.validateJoin`. `ok: true` includes the
 * authoritative (matchId, seat) pair; the router doesn't trust the
 * bridge for that. `ok: false` carries a structured reason so the
 * router can map it onto a wire error code.
 */
export type ValidateJoinResult =
  | { readonly ok: true; readonly matchId: string; readonly seat: number }
  | {
      readonly ok: false;
      readonly reason:
        | "unknown_join"
        | "bad_auth"
        | "seat_taken"
        | "match_full"
        | "match_started";
    };

/**
 * Per-match lookup for join validation. Responsible for atomicity: if
 * two bridges race on the same seat the registry must pick one.
 */
export interface MatchRegistry {
  validateJoin(joinCode: string, authToken: string): ValidateJoinResult;
}

/**
 * Sink for authenticated agent actions. The router does validation
 * and routing; the dispatcher is where the engine runloop wires the
 * action into the FSM (`step(state, ...)`).
 *
 * Implementations must be non-throwing — if the dispatcher fails the
 * connection has already been credited with a valid response, so any
 * downstream failure is an engine-side concern, not a wire concern.
 */
export interface RoundDispatcher {
  onAgentAction(
    matchId: string,
    seat: number,
    roundId: string,
    response: AgentResponse,
  ): void;
}

/**
 * Closed set of wire error codes the hub may emit. Kept as a union so
 * callers and tests pattern-match exhaustively.
 */
export type HubErrorCode =
  | "bad_json"
  | "bad_schema"
  | "handshake_required"
  | "already_bound"
  | "join_denied"
  | "seat_taken"
  | "no_pending_prompt"
  | "seat_mismatch";

export interface AgentHubDeps {
  readonly registry: MatchRegistry;
  readonly dispatcher: RoundDispatcher;
}

export type SessionId = string;

// ---------------------------------------------------------------------------
// Internal state types
// ---------------------------------------------------------------------------

/**
 * A session is either "fresh" (just connected, awaiting hello) or
 * "bound" (authenticated against a match+seat). We never transition
 * backwards — a lost connection goes straight to deletion.
 */
type Session =
  | {
      readonly kind: "fresh";
      readonly id: SessionId;
      readonly conn: AgentConnection;
    }
  | {
      readonly kind: "bound";
      readonly id: SessionId;
      readonly conn: AgentConnection;
      readonly matchId: string;
      readonly seat: number;
      /**
       * roundIds of prompts dispatched to this bridge that have not
       * yet been answered. New entries appear on `sendPrompt`; entries
       * are removed when a matching `action` arrives OR when the
       * session closes.
       */
      readonly pending: Map<string, { readonly dispatchedAt: number }>;
    };

// Composite-key helper — kept in one place so callers don't derive
// the "matchId:seat" key shape inline.
function seatKey(matchId: string, seat: number): string {
  return `${matchId}:${seat}`;
}

// ---------------------------------------------------------------------------
// AgentHubRouter
// ---------------------------------------------------------------------------

export class AgentHubRouter {
  private readonly deps: AgentHubDeps;
  private readonly sessions = new Map<SessionId, Session>();
  private readonly seatIndex = new Map<string, SessionId>();
  private nextSessionSeq = 0;

  constructor(deps: AgentHubDeps) {
    this.deps = deps;
  }

  // -------------------------------------------------------------------------
  // Lifecycle
  // -------------------------------------------------------------------------

  /**
   * Register a new connection. The returned `SessionId` is opaque —
   * the caller uses it for `onMessage` / `onClose` only.
   */
  onConnect(conn: AgentConnection): SessionId {
    this.nextSessionSeq += 1;
    const id: SessionId = `s${this.nextSessionSeq}`;
    this.sessions.set(id, { kind: "fresh", id, conn });
    return id;
  }

  /**
   * Tear down a session. Idempotent — unknown ids are no-ops. Does
   * NOT call `conn.close()`; the caller owns the socket lifecycle and
   * may already be inside a `close` event handler when this runs.
   */
  onClose(sessionId: SessionId): void {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    if (session.kind === "bound") {
      const key = seatKey(session.matchId, session.seat);
      // Guard the index delete: only clear if we still own the key.
      // In theory a race during rebind could flip it; in practice
      // `onClose` runs on the same event loop as `onMessage`, so this
      // is belt-and-suspenders.
      if (this.seatIndex.get(key) === sessionId) {
        this.seatIndex.delete(key);
      }
    }
    this.sessions.delete(sessionId);
  }

  /**
   * Dispatch an incoming text frame. `raw` must be a decoded string;
   * the `ws` adapter is responsible for decoding the buffer before
   * calling in.
   */
  onMessage(sessionId: SessionId, raw: string): void {
    const session = this.sessions.get(sessionId);
    if (!session) {
      // Frame arrived after the session was closed/cleaned up. Silent
      // drop — the socket is the owner and will finish its own close.
      return;
    }

    // 1. JSON parse. Any failure is a hard protocol error.
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      this.failHard(session, "bad_json", "frame is not valid JSON", 1002);
      return;
    }

    // 2. Schema validation against the discriminated union. This is
    //    the ONLY place the wire envelope is parsed — everything
    //    downstream works from the typed result.
    const result = BridgeToServerSchema.safeParse(parsed);
    if (!result.success) {
      // zod error messages can be large; the wire envelope only
      // carries a short summary. Full details stay server-side.
      this.failHard(
        session,
        "bad_schema",
        summarizeZodError(result.error.message),
        1002,
      );
      return;
    }
    const msg = result.data;

    // 3. Route by session state × message type.
    if (session.kind === "fresh") {
      if (msg.type !== "hello") {
        this.failHard(
          session,
          "handshake_required",
          "first frame must be hello",
          1008,
        );
        return;
      }
      this.handleHello(session, msg);
      return;
    }

    // Session is bound.
    switch (msg.type) {
      case "hello":
        // Second hello on an already-bound session is a protocol
        // error but not a reason to kick the bridge — just push back.
        this.sendError(
          session.conn,
          "already_bound",
          "session already bound; ignoring duplicate hello",
        );
        return;
      case "action":
        this.handleAction(session, msg);
        return;
      case "pong":
        // TODO(heartbeat-slice): update lastSeenAt for the session.
        return;
      case "error":
        // The bridge is reporting its own local problem. Logging it
        // is a concern for the adapter/observer; the router ignores.
        return;
      default: {
        // Exhaustiveness: if the protocol grows a new variant, TS
        // forces us to handle it here.
        const _exhaustive: never = msg;
        void _exhaustive;
        return;
      }
    }
  }

  // -------------------------------------------------------------------------
  // Outbound: engine runloop → bridge
  // -------------------------------------------------------------------------

  /**
   * Dispatch a prompt to the bound bridge for `(matchId, seat)`. On
   * success the prompt's `roundId` is recorded as pending so the
   * subsequent `action` response can be matched.
   *
   * Returns `{ ok: false, reason: "seat_not_bound" }` if no bridge is
   * currently bound to this seat; the caller should decide whether to
   * retry, fail the round, or escalate.
   */
  sendPrompt(
    matchId: string,
    seat: number,
    prompt: AgentPrompt,
  ):
    | { readonly ok: true }
    | { readonly ok: false; readonly reason: "seat_not_bound" } {
    const sessionId = this.seatIndex.get(seatKey(matchId, seat));
    if (!sessionId) return { ok: false, reason: "seat_not_bound" };
    const session = this.sessions.get(sessionId);
    if (!session || session.kind !== "bound") {
      // Defensive: seat index and session map drifted out of sync.
      // Treat as not bound and let the caller decide.
      return { ok: false, reason: "seat_not_bound" };
    }
    session.pending.set(prompt.roundId, { dispatchedAt: Date.now() });
    session.conn.send(JSON.stringify(prompt));
    return { ok: true };
  }

  /**
   * Public lookup: returns the sessionId bound to this seat, or null.
   * Exposed primarily for tests and debugging — production callers
   * should go through `sendPrompt`.
   */
  getBoundSession(matchId: string, seat: number): SessionId | null {
    return this.seatIndex.get(seatKey(matchId, seat)) ?? null;
  }

  /**
   * Broadcast a `match_end` frame to every bridge currently bound to
   * `matchId`. The wire envelope
   * (`ServerToBridgeSchema { type: "match_end", winnerFaction }`) has
   * been defined since the protocol was first drafted, but no code
   * actually emitted it until now — which is why
   * `FakeBridge.waitForMatchEnd()` used to resolve only on socket
   * close. With this method the engine runloop can deliver a clean
   * terminal frame that real bridges (and tests) can await
   * synchronously.
   *
   * Sessions still in `fresh` state are skipped — a bridge that never
   * finished its handshake has no context for a match_end. Sessions
   * on OTHER matches are skipped too. Dead sockets swallow their own
   * writes (contract on `AgentConnection.send`), so we don't need a
   * try/catch here.
   *
   * Returns the number of sessions actually notified, mainly so tests
   * can assert on the fan-out.
   */
  /**
   * Send a targeted `manual_play_resolved` notice to the bridge bound
   * to `(matchId, actorSeat)`. This is the cancellation channel for
   * human manual card play: when a seat owner resolves their
   * awaiting via the HTTP `/manual-play` route, the LLM on the other
   * end of the bridge should stop thinking and discard the prompt it
   * holds.
   *
   * Side effects:
   *   1. Removes the matching roundId from the session's `pending`
   *      map, so a late LLM response that arrives after the notice
   *      cannot match any outstanding request on this session (it
   *      would be answered with `no_pending_prompt` instead of being
   *      forwarded to the dispatcher — where the engine's duplicate
   *      guard would drop it anyway, but we'd rather not relay a
   *      decided action over the network at all).
   *   2. Writes the notice frame to `session.conn.send`. Bridges
   *      that don't implement the notice are still safe: the engine
   *      will drop any late response via its duplicate-response
   *      guard, and the bridge's own pending tracking will timeout.
   *
   * Returns `true` on successful dispatch, `false` when no bridge is
   * bound to this seat (the match is being played entirely by humans,
   * so there's nothing to cancel) or when the session is mid-
   * handshake.
   */
  sendNotice(
    matchId: string,
    actorSeat: number,
    notice: ManualPlayBridgeNotice,
  ): boolean {
    const sessionId = this.seatIndex.get(seatKey(matchId, actorSeat));
    if (!sessionId) return false;
    const session = this.sessions.get(sessionId);
    if (!session || session.kind !== "bound") return false;
    // Clean up any pending roundId for this seat so a late reply
    // from the LLM doesn't double-count. We can't identify the
    // specific round by lookup (the notice carries `round` as a
    // number but pending is keyed by the engine-generated roundId
    // string), so we clear every pending entry — a bridge session
    // never has more than one outstanding roundId at a time in
    // practice, so this is effectively a single-key delete.
    session.pending.clear();
    session.conn.send(JSON.stringify(notice));
    return true;
  }

  broadcastMatchEnd(matchId: string, winnerFaction: Faction): number {
    const envelope = JSON.stringify({
      type: "match_end",
      winnerFaction,
    });
    let sent = 0;
    for (const session of this.sessions.values()) {
      if (session.kind !== "bound") continue;
      if (session.matchId !== matchId) continue;
      session.conn.send(envelope);
      sent += 1;
    }
    return sent;
  }

  // -------------------------------------------------------------------------
  // Handlers
  // -------------------------------------------------------------------------

  private handleHello(
    session: Extract<Session, { kind: "fresh" }>,
    msg: BridgeHello,
  ): void {
    const result = this.deps.registry.validateJoin(msg.joinCode, msg.authToken);
    if (!result.ok) {
      // Map registry reason → wire error code. `seat_taken` is its
      // own code so the bridge can distinguish "you're too late" from
      // "we don't know your room".
      const code: HubErrorCode =
        result.reason === "seat_taken" ? "seat_taken" : "join_denied";
      this.failHard(session, code, result.reason, 1008);
      return;
    }

    const key = seatKey(result.matchId, result.seat);
    if (this.seatIndex.has(key)) {
      // Another live session already owns this seat. The registry
      // agreed to this join (it thinks the old one is gone), but the
      // router still holds a connection. Reject so we don't clobber
      // a working bridge.
      this.failHard(session, "seat_taken", "seat already bound", 1008);
      return;
    }

    // Promote fresh → bound. We replace the session record entirely
    // rather than mutating in place — the state is typed as a union
    // and `kind` is readonly.
    const bound: Session = {
      kind: "bound",
      id: session.id,
      conn: session.conn,
      matchId: result.matchId,
      seat: result.seat,
      pending: new Map(),
    };
    this.sessions.set(session.id, bound);
    this.seatIndex.set(key, session.id);

    session.conn.send(
      JSON.stringify({
        type: "hello_ack",
        ok: true,
        matchId: result.matchId,
        seat: result.seat,
      }),
    );
  }

  private handleAction(
    session: Extract<Session, { kind: "bound" }>,
    msg: AgentResponse,
  ): void {
    // We check identity first (matchId/seat) then the pending map.
    // Order matters for the error code the bridge gets: identity
    // mismatches are "you're confused about who you are", whereas a
    // pending miss is "you're answering a question I didn't ask".
    if (msg.matchId !== session.matchId || msg.seat !== session.seat) {
      this.sendError(
        session.conn,
        "seat_mismatch",
        `response identity (${msg.matchId}:${msg.seat}) != session identity (${session.matchId}:${session.seat})`,
      );
      return;
    }
    if (!session.pending.has(msg.roundId)) {
      this.sendError(
        session.conn,
        "no_pending_prompt",
        `no prompt dispatched for roundId=${msg.roundId}`,
      );
      return;
    }

    session.pending.delete(msg.roundId);
    this.deps.dispatcher.onAgentAction(
      session.matchId,
      session.seat,
      msg.roundId,
      msg,
    );
  }

  // -------------------------------------------------------------------------
  // Error helpers
  // -------------------------------------------------------------------------

  private sendError(
    conn: AgentConnection,
    code: HubErrorCode,
    message: string,
  ): void {
    conn.send(JSON.stringify({ type: "error", code, message }));
  }

  /**
   * Hard-fail path for strict protocol violations. Emits a wire
   * error, closes the socket with the given status code, and tears
   * down the session so its seat (if any) becomes available.
   */
  private failHard(
    session: Session,
    code: HubErrorCode,
    message: string,
    closeCode: number,
  ): void {
    this.sendError(session.conn, code, message);
    session.conn.close(closeCode, code);
    this.onClose(session.id);
  }
}

// ---------------------------------------------------------------------------
// Utilities
// ---------------------------------------------------------------------------

/**
 * Trim huge zod error messages before putting them on the wire. The
 * full JSON-shaped error stays server-side (caller should log it);
 * the bridge only needs enough to debug its payload.
 */
function summarizeZodError(raw: string): string {
  const MAX = 240;
  if (raw.length <= MAX) return raw;
  return raw.slice(0, MAX - 1) + "…";
}
