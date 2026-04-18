/**
 * Wolf-claw multi-wolf kill resolver.
 *
 * Context:
 *   `wolf_claw` is a `role_power` card force-equipped onto every
 *   werewolf seat. It is `reusable: true` — it does NOT get consumed
 *   when played — so it can fire once per `night_wolves` phase until
 *   the wolf seat is eliminated. When the match has MORE than one
 *   living wolf, the engine needs a way to collapse N wolf decisions
 *   into a single kill target. That's what this file does.
 *
 * Why the card registry does not do it itself:
 *   - The registry is a pure data module. It declares card effects,
 *     not cross-seat coordination rules.
 *   - Wolf-claw resolution depends on ORDERED inputs (human priority
 *     vs AI fallback) that the engine collects from the pack-channel
 *     and the per-seat HTTP route, not from a `CardContext`.
 *   - Engine tests want a pure unit to assert against without having
 *     to stand up the whole FSM. A standalone resolver is a small
 *     file instead of a large integration test.
 *
 * Design (approved by product lead):
 *
 *   1. **Target pool** — the engine populates a `WolfClawDecision` per
 *      living wolf seat by end of `night_wolves`:
 *        - `source: "human"`       — human behind the seat clicked in
 *                                    the /me UI before the deadline.
 *        - `source: "ai"`          — seat is `aiAutonomy: "on"` and
 *                                    the LLM picked a target of its
 *                                    own volition.
 *        - `source: "ai_fallback"` — seat is `aiAutonomy: "off"`, the
 *                                    human didn't click, and the AI
 *                                    filled in at the countdown tail
 *                                    so the FSM could advance.
 *      The pool MUST be complete (one entry per alive wolf) — the
 *      engine's countdown guarantees this; a half-full pool is a bug,
 *      and the resolver throws.
 *
 *   2. **Resolution priority**
 *        a. **Human subset first** — if at least one wolf submitted
 *           a `human` decision, ignore every `ai` / `ai_fallback`
 *           entry and vote only among the human submissions. This is
 *           "human priority": a single human click overrides any
 *           number of AI reads.
 *        b. **Majority wins** — within the chosen subset, tally
 *           targets and pick the one with the most votes.
 *        c. **Alpha-wolf tiebreak** — if the top target is tied, the
 *           alpha wolf's vote wins. Alpha = smallest seat number
 *           among `aliveWolfSeats`. If the alpha isn't in the voting
 *           subset (e.g. only one human submitted and the alpha is
 *           not that human), fall back to the smallest seat number
 *           among the tied targets themselves. Determinism first.
 *
 *   3. **Broadcast shape** — the engine logs ONLY `{finalTarget}`
 *      publicly. It never says which wolf picked what. The wolf
 *      channel itself is visibility-restricted so that wolves see
 *      each other's chosen target (not reasoning), per the "light
 *      wolf channel exposure" choice.
 *
 * This module is pure: no `Date.now()`, no randomness, no engine
 * imports. Every decision's `decidedAt` is supplied by the caller so
 * tests stay deterministic.
 */

/**
 * Where a wolf's chosen target came from. Ordered most-authoritative
 * first — `human` trumps `ai` trumps `ai_fallback` when the resolver
 * picks which subset to tally.
 */
export type WolfClawDecisionSource = "human" | "ai" | "ai_fallback";

/**
 * One living wolf's contribution to the night kill. The engine builds
 * exactly one of these per alive wolf seat before calling the resolver.
 */
export interface WolfClawDecision {
  /** The wolf seat casting the vote. MUST be in `aliveWolfSeats`. */
  readonly wolfSeat: number;
  /** The seat this wolf wants to kill. MUST be a living non-wolf seat. */
  readonly targetSeat: number;
  /** Provenance — determines priority ordering. */
  readonly source: WolfClawDecisionSource;
  /**
   * Caller-supplied monotonic timestamp (ms). Used only as a
   * deterministic secondary sort for debugging / audit logs — the
   * resolution algorithm itself never uses it to break ties.
   */
  readonly decidedAt: number;
}

/** Result of a single `night_wolves` resolution, ready for engine consumption. */
export interface WolfClawResolution {
  /** The one seat the wolves kill tonight. */
  readonly finalTarget: number;
  /** Smallest seat number among `aliveWolfSeats` — the tiebreaker authority. */
  readonly alphaSeat: number;
  /** True iff at least one `human` decision was present (subset was narrowed). */
  readonly usedHumanPriority: boolean;
  /** True iff a majority tie was broken by the alpha-vote rule. */
  readonly tieBroken: boolean;
  /**
   * The subset that actually voted, in stable order of `wolfSeat`. The
   * engine logs this to the private `match_events` table (never to the
   * spectator stream) so a post-match review can explain the outcome.
   */
  readonly countedDecisions: ReadonlyArray<WolfClawDecision>;
}

/** Invariant violation. Surfaces as an engine-level bug, not a user error. */
export class WolfClawError extends Error {
  constructor(message: string) {
    super(`[wolf_claw] ${message}`);
    this.name = "WolfClawError";
  }
}

export interface ResolveWolfClawArgs {
  /** One decision per living wolf; length MUST equal `aliveWolfSeats.length`. */
  readonly decisions: ReadonlyArray<WolfClawDecision>;
  /** All currently-living wolf seats. MUST be non-empty. */
  readonly aliveWolfSeats: ReadonlyArray<number>;
}

/**
 * Collapse N wolf decisions into one kill target.
 *
 * Pure: same inputs → same outputs, no side effects. Throws
 * `WolfClawError` on structural invariant violations — those are
 * engine bugs, not things a user can trigger.
 */
export function resolveWolfClaw(
  args: ResolveWolfClawArgs,
): WolfClawResolution {
  const { decisions, aliveWolfSeats } = args;

  // --- Structural invariants ---
  if (aliveWolfSeats.length === 0) {
    throw new WolfClawError("aliveWolfSeats is empty");
  }
  if (decisions.length !== aliveWolfSeats.length) {
    throw new WolfClawError(
      `decision count ${decisions.length} does not match alive wolf count ${aliveWolfSeats.length}`,
    );
  }

  const aliveSet = new Set<number>(aliveWolfSeats);
  const seenWolves = new Set<number>();
  for (const d of decisions) {
    if (!aliveSet.has(d.wolfSeat)) {
      throw new WolfClawError(
        `decision from non-alive wolf seat ${d.wolfSeat}`,
      );
    }
    if (seenWolves.has(d.wolfSeat)) {
      throw new WolfClawError(
        `duplicate decision from wolf seat ${d.wolfSeat}`,
      );
    }
    seenWolves.add(d.wolfSeat);
  }

  // --- Alpha wolf: smallest-numbered seat among living wolves ---
  const alphaSeat = aliveWolfSeats.reduce(
    (min, s) => (s < min ? s : min),
    aliveWolfSeats[0]!,
  );

  // --- Step 1: human priority — narrow the voting subset ---
  const humanDecisions = decisions.filter((d) => d.source === "human");
  const usedHumanPriority = humanDecisions.length > 0;
  const votingSubset: ReadonlyArray<WolfClawDecision> = usedHumanPriority
    ? humanDecisions
    : decisions;

  // --- Step 2: tally targets ---
  const tally = new Map<number, number>();
  for (const d of votingSubset) {
    tally.set(d.targetSeat, (tally.get(d.targetSeat) ?? 0) + 1);
  }

  // Find max vote count
  let topCount = 0;
  for (const count of tally.values()) {
    if (count > topCount) topCount = count;
  }

  // Collect all targets tied at the top
  const tiedTargets: number[] = [];
  for (const [target, count] of tally.entries()) {
    if (count === topCount) tiedTargets.push(target);
  }
  tiedTargets.sort((a, b) => a - b);

  // --- Step 3: tiebreaker ---
  let finalTarget: number;
  let tieBroken = false;

  if (tiedTargets.length === 1) {
    finalTarget = tiedTargets[0]!;
  } else {
    tieBroken = true;
    // Prefer the alpha wolf's own pick if the alpha is in the voting
    // subset AND picked one of the tied targets.
    const alphaDecision = votingSubset.find((d) => d.wolfSeat === alphaSeat);
    if (alphaDecision && tiedTargets.includes(alphaDecision.targetSeat)) {
      finalTarget = alphaDecision.targetSeat;
    } else {
      // Fallback: smallest-numbered tied target. Deterministic, auditable.
      finalTarget = tiedTargets[0]!;
    }
  }

  // --- Stable audit trail, ordered by wolfSeat ---
  const countedDecisions = [...votingSubset].sort(
    (a, b) => a.wolfSeat - b.wolfSeat,
  );

  return {
    finalTarget,
    alphaSeat,
    usedHumanPriority,
    tieBroken,
    countedDecisions,
  };
}
