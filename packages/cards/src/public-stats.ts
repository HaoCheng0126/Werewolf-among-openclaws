/**
 * Pure helpers to derive a `PublicStatsSnapshot` from a public event
 * stream. Used by both the game server (when wiring `CardContext` on
 * card-play) and the bridge (when building prompts for the LLM), so
 * the two sides always agree on what "public stats" means.
 *
 * The helper is deliberately structural — it accepts any iterable of
 * events with the minimal shape `{ round, kind, payload }`. Both the
 * server's `MatchEventRecord` (which has additional `seq / phase /
 * visibility / actorSeat` fields) and the bridge's
 * `PublicEventEntry` (which has only `round / kind / payload`) satisfy
 * the contract via TypeScript's structural typing. Nothing in here
 * reads private state — the server is expected to have already
 * filtered events down to `visibility: "public"` before passing them.
 *
 * Every derivation here has to be deterministic given the same input
 * events, because the snapshot feeds into card effect hooks whose
 * output must be reproducible from the match log alone.
 */

import type { PublicStatsSnapshot } from "./types.js";

// ---------------------------------------------------------------------------
// Input contracts
// ---------------------------------------------------------------------------

/**
 * Minimal event shape the derivation reads. Any extra fields on the
 * caller's event type are ignored — this is intentional so the same
 * helper works against the server's rich `MatchEventRecord` and the
 * bridge's skinnier `PublicEventEntry`.
 *
 * `payload` is typed as `unknown` so callers can pass their own
 * `Record<string, unknown>` without a cast. The helper narrows each
 * field defensively before using it.
 */
export interface PublicStatsEventLike {
  readonly round: number;
  readonly kind: string;
  readonly payload: unknown;
  /**
   * Optional top-level actor seat; present on the server's
   * `MatchEventRecord` but absent on the bridge's `PublicEventEntry`.
   * The vote-history derivation prefers this when present and falls
   * back to `payload.voter`.
   */
  readonly actorSeat?: number | null;
}

export interface PublicStatsTranscriptLike {
  readonly seat: number;
  readonly content: string;
}

export interface BuildPublicStatsInput {
  readonly events: ReadonlyArray<PublicStatsEventLike>;
  readonly transcripts: ReadonlyArray<PublicStatsTranscriptLike>;
  /**
   * Current in-game day number. Included in the output verbatim so the
   * snapshot shape is always complete.
   */
  readonly day: number;
  /**
   * Count of seats still alive at the moment the snapshot is taken.
   * The caller computes this — the event log alone isn't enough
   * because life/death bookkeeping is part of `GameState`, not the
   * public event stream.
   */
  readonly aliveCount: number;
}

// ---------------------------------------------------------------------------
// Main entry point
// ---------------------------------------------------------------------------

/**
 * Fold the inputs into a `PublicStatsSnapshot`.
 *
 * `voteHistoryLastDay` is reconstructed from `day_vote_cast` events:
 * we find the highest round that emitted any `day_vote_cast` event
 * and collect every cast from that round. Earlier days are ignored
 * because `voteHistoryLastDay` is by contract "the most recent
 * completed day-vote phase" (per `PublicStatsSnapshot`'s JSDoc).
 *
 * When no `day_vote_cast` event has been emitted yet (day 1 before
 * the first vote resolves, or a match still in night phases on
 * day 1) the result is an empty array — callers should NOT treat
 * that as an error.
 */
export function buildPublicStatsSnapshot(
  input: BuildPublicStatsInput,
): PublicStatsSnapshot {
  return {
    totalWordsBySeat: sumTranscriptLengths(input.transcripts),
    voteHistoryLastDay: extractVoteHistoryLastDay(input.events),
    aliveCount: input.aliveCount,
    day: input.day,
  };
}

// ---------------------------------------------------------------------------
// Per-field derivations
// ---------------------------------------------------------------------------

/**
 * Sum raw `content.length` per seat across the given transcripts.
 *
 * Char count (not word count) matches what `prompt-render.ts` has
 * been emitting since M3 — switching to tokenized word count is a
 * bigger project because Chinese / Japanese transcripts don't have
 * a reliable word boundary. Cards that want a more accurate metric
 * should take the raw value and divide by an estimated average.
 */
function sumTranscriptLengths(
  transcripts: ReadonlyArray<PublicStatsTranscriptLike>,
): Record<number, number> {
  const out: Record<number, number> = {};
  for (const t of transcripts) {
    out[t.seat] = (out[t.seat] ?? 0) + t.content.length;
  }
  return out;
}

interface VoteCast {
  readonly voter: number;
  readonly target: number | null;
}

/**
 * Extract the vote casts from the most recent day that has any
 * `day_vote_cast` event. Returns an empty array when no such day
 * exists yet.
 *
 * Shape of a `day_vote_cast` event (from `apps/server/src/game/fsm.ts`
 * `handleDayVote`):
 *   - `actorSeat: number` — voter
 *   - `payload: { target: number | null }` — chosen target (null on
 *     abstain; server doesn't emit that today but the field is
 *     schema-allowed)
 *
 * Not every caller's event shape exposes `actorSeat` at the top
 * level (`PublicEventEntry` on the bridge side elides it), so the
 * fallback reads `payload.voter` when present.
 *
 * Both paths silently drop malformed entries rather than throwing,
 * keeping the card-hook contract "given a match log, always produce
 * a snapshot" — we must never crash the prompt render on a single
 * bad event.
 */
function extractVoteHistoryLastDay(
  events: ReadonlyArray<PublicStatsEventLike>,
): ReadonlyArray<VoteCast> {
  let mostRecentRound = -1;
  for (const e of events) {
    if (e.kind !== "day_vote_cast") continue;
    if (e.round > mostRecentRound) mostRecentRound = e.round;
  }
  if (mostRecentRound < 0) return [];

  const out: VoteCast[] = [];
  for (const e of events) {
    if (e.kind !== "day_vote_cast") continue;
    if (e.round !== mostRecentRound) continue;
    const cast = toVoteCast(e);
    if (cast !== null) out.push(cast);
  }
  return out;
}

function toVoteCast(e: PublicStatsEventLike): VoteCast | null {
  const payload = e.payload;
  if (typeof payload !== "object" || payload === null) return null;

  const obj = payload as Record<string, unknown>;

  // Target: must be a positive integer OR null (abstain).
  const rawTarget = obj.target;
  let target: number | null;
  if (rawTarget === null) {
    target = null;
  } else if (
    typeof rawTarget === "number" &&
    Number.isInteger(rawTarget) &&
    rawTarget > 0
  ) {
    target = rawTarget;
  } else {
    return null;
  }

  // Voter: prefer `actorSeat` at the top level (server events), then
  // fall back to `payload.voter` (spectator event echoes). If neither
  // exists, drop the entry — the `voteHistoryLastDay` contract needs
  // both voter and target to be actionable.
  const actorSeat = e.actorSeat;
  const payloadVoter = obj.voter;
  const voter =
    typeof actorSeat === "number" &&
    Number.isInteger(actorSeat) &&
    actorSeat > 0
      ? actorSeat
      : typeof payloadVoter === "number" &&
          Number.isInteger(payloadVoter) &&
          payloadVoter > 0
        ? payloadVoter
        : null;
  if (voter === null) return null;

  return { voter, target };
}
