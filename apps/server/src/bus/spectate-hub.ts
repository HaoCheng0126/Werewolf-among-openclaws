/**
 * SpectateHubRouter — fan-out of match events to browser spectators.
 *
 * Mirrors the same transport-abstraction pattern as `AgentHubRouter`:
 * this file holds the state machine (subscribe → viewer binding →
 * filtered event push → close) but never touches a real WebSocket.
 * The `SpectatorConnection` interface is all it needs, so tests back
 * it with an in-memory queue and production backs it with a `ws.WebSocket`.
 *
 * Design rules:
 *   1. One connection = one viewer. A browser tab subscribes as a
 *      single seat (their own agent's seat, typically). There is no
 *      anonymous-omniscient spectator — if ops need that, they use a
 *      separate admin tool that reads from the DB.
 *   2. Every outbound event runs through `canSee(event, viewer)`.
 *      The same whitelist predicate the agent prompts use — a single
 *      source of truth prevents the two channels from drifting.
 *   3. Missed history replay. When a viewer subscribes, we replay all
 *      events that were recorded BEFORE they subscribed (but still
 *      filtered for their perspective). This is how a mid-match
 *      refresh in the browser catches up.
 *   4. No match-id validation at the router level. The caller
 *      (`/ws/spectate` adapter) is responsible for passing a valid
 *      (matchId, seat, faction, alive) tuple — usually derived from a
 *      short-lived signed token — and the router just trusts it.
 *
 * Event buffering strategy:
 *   - The router holds a per-match ring buffer of every event ever
 *     emitted by the engine (bounded by `MAX_EVENTS_PER_MATCH` so a
 *     long-running session cannot OOM the process). This buffer is
 *     the source of replay on new subscribe.
 *   - Live events arrive via `publish(matchId, event)` which the
 *     engine runloop calls from its `onEvent` hook.
 *
 * Closure semantics:
 *   - `onClose` removes the session from its match bucket and from
 *     the subscriber index. Idempotent.
 *   - Writes to an already-closed `conn` should be a no-op — the same
 *     contract `AgentConnection` has.
 */

import type { SpectatorEvent } from "@openclaw-werewolf/protocol";
import type { MatchEventRecord, Viewer } from "../game/types.js";
import { canSee } from "../game/visibility.js";

// ---------------------------------------------------------------------------
// Public interfaces
// ---------------------------------------------------------------------------

/**
 * Minimal outbound transport the router needs. Identical shape to
 * `AgentConnection` so the same `ws`-adapter code can back either hub.
 */
export interface SpectatorConnection {
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

export type SpectatorSessionId = string;

/**
 * Upper bound on per-match event history. At ~100 bytes per event and
 * ~20 events per round, a 9-round match is ~1800 events. 8192 gives
 * a ~4x safety margin without turning the router into a memory hog.
 */
export const MAX_EVENTS_PER_MATCH = 8192;

/**
 * Override hook for tests that need deterministic `ts` values on
 * pushed spectator frames. Defaults to `Date.now` in production.
 */
export interface SpectateHubDeps {
  readonly now?: () => number;
}

// ---------------------------------------------------------------------------
// Internal types
// ---------------------------------------------------------------------------

interface Session {
  readonly id: SpectatorSessionId;
  readonly conn: SpectatorConnection;
  readonly matchId: string;
  readonly viewer: Viewer;
}

interface MatchBucket {
  readonly events: MatchEventRecord[];
  readonly subscribers: Set<SpectatorSessionId>;
}

// ---------------------------------------------------------------------------
// SpectateHubRouter
// ---------------------------------------------------------------------------

export class SpectateHubRouter {
  private readonly sessions = new Map<SpectatorSessionId, Session>();
  private readonly buckets = new Map<string, MatchBucket>();
  private readonly now: () => number;
  private nextSessionSeq = 0;

  constructor(deps: SpectateHubDeps = {}) {
    this.now = deps.now ?? (() => Date.now());
  }

  // -------------------------------------------------------------------------
  // Lifecycle
  // -------------------------------------------------------------------------

  /**
   * Register a new spectator connection and bind it immediately to a
   * match + viewer. Unlike the agent hub, there is no handshake round
   * trip — the caller must already know who they are before upgrading
   * the socket.
   *
   * Replays every event currently held in the match bucket that is
   * visible to this viewer, in order. If the match doesn't exist yet
   * (spectator subscribed before the engine started), subscribe the
   * session anyway — `publish` will start pushing once events arrive.
   */
  subscribe(
    conn: SpectatorConnection,
    matchId: string,
    viewer: Viewer,
  ): SpectatorSessionId {
    this.nextSessionSeq += 1;
    const id: SpectatorSessionId = `sp${this.nextSessionSeq}`;

    const session: Session = { id, conn, matchId, viewer };
    this.sessions.set(id, session);

    const bucket = this.getOrCreateBucket(matchId);
    bucket.subscribers.add(id);

    // Replay visible history. Iterate a snapshot so even if
    // `publish` lands mid-iteration (in a synchronous test runner)
    // we don't double-send.
    const snapshot = [...bucket.events];
    for (const event of snapshot) {
      if (canSee(event, viewer)) {
        this.pushEvent(session, matchId, event);
      }
    }

    return id;
  }

  /**
   * Tear down a session. Idempotent. Does NOT call `conn.close()` —
   * the adapter owns the socket lifecycle and may already be inside
   * its own `close` event handler.
   */
  onClose(sessionId: SpectatorSessionId): void {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    this.sessions.delete(sessionId);

    const bucket = this.buckets.get(session.matchId);
    if (bucket) {
      bucket.subscribers.delete(sessionId);
    }
  }

  // -------------------------------------------------------------------------
  // Event ingress (engine → hub → browsers)
  // -------------------------------------------------------------------------

  /**
   * Ingest one newly-emitted event and fan it out to every subscriber
   * whose viewer permits it. The event is also stored in the match's
   * history buffer so future subscribers see it on replay.
   *
   * Caller is typically `MatchEngine.onEvent` — the engine runloop
   * passes each emitted event straight through.
   */
  publish(matchId: string, event: MatchEventRecord): void {
    const bucket = this.getOrCreateBucket(matchId);

    // Record in history. Enforce the cap by evicting the oldest entry
    // once full — new subscribers lose the earliest history, which is
    // acceptable for the replay use case (a multi-hour match would
    // far exceed the 15-minute attention span of any real observer).
    bucket.events.push(event);
    if (bucket.events.length > MAX_EVENTS_PER_MATCH) {
      bucket.events.shift();
    }

    // Fan-out. Iterate a snapshot so subscribers removed mid-push
    // don't invalidate the loop.
    const subscriberIds = [...bucket.subscribers];
    for (const id of subscriberIds) {
      const session = this.sessions.get(id);
      if (!session) continue;
      if (!canSee(event, session.viewer)) continue;
      this.pushEvent(session, matchId, event);
    }
  }

  /**
   * Publish an event that ORIGINATES OUTSIDE the engine (e.g. a human
   * card play via the HTTP route). The hub allocates a `seq` that is
   * guaranteed to be strictly greater than any event already in the
   * match bucket — this preserves the monotonic-seq contract without
   * requiring the caller to read the engine's internal counter.
   *
   * The caller supplies everything else in the event record. The hub
   * does NOT validate visibility — that's the record's `visibility`
   * field, which `canSee` checks on fan-out just like for engine
   * events.
   *
   * Returns the assigned `seq` so the caller can stitch it into an
   * HTTP response if needed.
   */
  publishExternal(
    matchId: string,
    partial: Omit<MatchEventRecord, "seq">,
  ): number {
    const bucket = this.getOrCreateBucket(matchId);
    const lastSeq =
      bucket.events.length > 0
        ? bucket.events[bucket.events.length - 1]!.seq
        : 0;
    const record: MatchEventRecord = { ...partial, seq: lastSeq + 1 };
    this.publish(matchId, record);
    return record.seq;
  }

  // -------------------------------------------------------------------------
  // Introspection (tests and ops dashboards)
  // -------------------------------------------------------------------------

  getSubscriberCount(matchId: string): number {
    return this.buckets.get(matchId)?.subscribers.size ?? 0;
  }

  getHistorySize(matchId: string): number {
    return this.buckets.get(matchId)?.events.length ?? 0;
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  private getOrCreateBucket(matchId: string): MatchBucket {
    let bucket = this.buckets.get(matchId);
    if (!bucket) {
      bucket = { events: [], subscribers: new Set() };
      this.buckets.set(matchId, bucket);
    }
    return bucket;
  }

  /**
   * Serialize and push one event over the wire. The wire envelope is
   * the `SpectatorEvent` schema — same shape whether the event is
   * replayed from history or freshly published. `ts` is filled at
   * push time because the engine is pure and does not record
   * timestamps — tests can pin this via `deps.now`.
   */
  private pushEvent(
    session: Session,
    matchId: string,
    event: MatchEventRecord,
  ): void {
    const frame: SpectatorEvent = {
      type: "event",
      matchId,
      seq: event.seq,
      phase: event.phase,
      round: event.round,
      kind: event.kind,
      actorSeat: event.actorSeat,
      payload: event.payload as Record<string, unknown>,
      ts: this.now(),
    };
    session.conn.send(JSON.stringify(frame));
  }
}
