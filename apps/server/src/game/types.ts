/**
 * Core game types. Kept pure (no runtime dependencies beyond protocol
 * enums) so they can be imported by tests, the FSM, and the hub alike
 * without pulling in any I/O.
 *
 * The wire protocol lives in `@openclaw-werewolf/protocol`; these types
 * are the server-side engine representation, which is a superset (it
 * holds `admin`-visibility events that never leave the server).
 */

import type { Faction, Phase, Role } from "@openclaw-werewolf/protocol";

/**
 * A seat's runtime state. `role` is assigned at match start and is
 * never mutated once set. `alive` flips to false on elimination and
 * `eliminatedAtRound` records when.
 */
export interface SeatState {
  readonly seatNo: number;
  readonly role: Role;
  readonly faction: Faction;
  readonly alive: boolean;
  readonly eliminatedAtRound: number | null;
}

/**
 * Append-only event record. `visibility` is the authoritative ACL;
 * every read must go through `queryVisibleEvents()` which filters on it.
 *
 * Visibility grammar:
 *   "public"          — everyone
 *   "seat:<n>"        — only the named seat (n is a positive integer)
 *   "faction:<name>"  — all members of that faction
 *                        (`villagers` | `wolves`)
 *   "admin"           — server-internal; never reaches any viewer
 *
 * Any other value is treated as default-deny (whitelist, not blacklist).
 */
export interface MatchEventRecord {
  readonly seq: number;
  readonly round: number;
  readonly phase: Phase;
  readonly kind: string;
  readonly visibility: string;
  readonly actorSeat: number | null;
  readonly payload: Readonly<Record<string, unknown>>;
}

/**
 * The perspective used to filter events. A `Viewer` is always a seat
 * — even spectators watch as their own seat (i.e. "their" agent's
 * view of the match). There is no anonymous-omniscient viewer at the
 * hub; debug dumps use a separate admin tool.
 *
 * Dead seats get a post-elimination privilege: they see everything
 * except `admin` visibility. This is safe in this engine because
 * players cannot transmit information to agents — the only player
 * lever is card play, and cards apply only to the caller's own seat.
 */
export interface Viewer {
  readonly seat: number;
  readonly alive: boolean;
  readonly faction: Faction;
}

/**
 * Immutable match configuration. Assigned at match creation and never
 * mutated. The FSM treats `board` as a multiset: any permutation of the
 * same role counts is considered equivalent for board-match checks.
 */
export interface MatchConfig {
  /** Role multiset the FSM expects; length must equal `seatCount`. */
  readonly board: ReadonlyArray<Role>;
  /** Number of seats in the match. For the standard 9-player board this is 9. */
  readonly seatCount: number;
}

/**
 * One pre-shuffled seat assignment supplied to `start_match`.
 *
 * Shuffling happens OUTSIDE the FSM (e.g. in the engine runloop with a
 * seeded RNG) so that `step()` itself remains pure and deterministic —
 * every assertion in the unit tests can be reasoned about without
 * mocking a global `Math.random`.
 */
export interface SeatAssignment {
  readonly seatNo: number;
  readonly userId: string;
  readonly role: Role;
}

/**
 * A single wolf's vote on tonight's kill target. Collected by the
 * hub layer from each living wolf, then handed to the FSM as a batch
 * — aggregation (majority with deterministic tiebreak) is a game
 * rule, so it lives in the FSM, not the hub.
 */
export interface WolfVote {
  readonly seat: number;
  readonly target: number;
}

/**
 * A single living seat's vote during the daytime `day_vote` phase.
 * Same shape as `WolfVote` but kept as a distinct type because the
 * validation rules differ — day voters are "any living seat" rather
 * than "any living wolf". The hub collects one of these from every
 * living seat and passes the batch to the FSM.
 */
export interface DayVote {
  readonly seat: number;
  readonly target: number;
}

/**
 * Union of every input the FSM accepts. Extending the game with a new
 * phase handler means adding a variant here, not overloading an
 * existing one — the discriminant keeps `step()` exhaustive.
 */
/**
 * Potion choice for the witch's night action.
 *   - "heal"   — cancel tonight's wolf kill (target must equal the
 *                current `pendingNightKill`). Consumes the heal charge.
 *   - "poison" — kill an arbitrary living seat (added to the night
 *                death list). Consumes the poison charge.
 *   - "none"   — silent skip. Covers both "witch chose not to act"
 *                and "witch is dead" so the event stream cannot leak
 *                witch aliveness to other seats. Target must be null.
 */
export type WitchPotion = "heal" | "poison" | "none";

export type FsmInput =
  | {
      readonly kind: "start_match";
      readonly assignments: ReadonlyArray<SeatAssignment>;
    }
  | {
      readonly kind: "wolf_vote";
      readonly votes: ReadonlyArray<WolfVote>;
    }
  | {
      // `target: null` is a silent skip. It covers BOTH "seer is dead"
      // and "living seer chose not to check" so the event stream never
      // leaks the seer's alive/dead status to observers. The engine
      // runloop is responsible for always sending a `seer_check` input
      // during `night_seer`, even when the seer is dead — the FSM
      // simply records nothing visible to any seat in that case.
      readonly kind: "seer_check";
      readonly target: number | null;
    }
  | {
      // Same information-hiding pattern as seer_check: `potion: "none"`
      // plus `target: null` is the catch-all for "witch declined" and
      // "witch is dead" — no `seat:N` event is emitted in either case,
      // so observers cannot distinguish the two from the event stream.
      readonly kind: "witch_action";
      readonly potion: WitchPotion;
      readonly target: number | null;
    }
  | {
      // No-parameter phase advance: consume `pendingNightKill` and
      // `pendingPoisonKill`, emit public `seat_eliminated` events for
      // each death (without leaking cause), check win conditions, and
      // transition to one of {day_speak, hunter_shot, end}. The engine
      // runloop fires this automatically the moment `witch_action`
      // lands in `day_reveal` — it is not a player-visible input.
      readonly kind: "resolve_night";
    }
  | {
      // The hunter's dying shot. `target: null` is a voluntary skip —
      // the hunter chose not to fire. Unlike seer/witch skips, this
      // one IS publicly visible (the hunter is already dead and the
      // phase itself is public), so there's no information-hiding
      // constraint on whether to emit an event.
      //
      // Precondition: phase=hunter_shot, which is only entered via
      // resolve_night when the hunter is killed by wolves. A poisoned
      // hunter never reaches this input. Contract errors:
      //   - invalid_phase: wrong phase, or hunter not found, or hunter
      //                    is somehow still alive (FSM invariant broken)
      //   - invalid_target: target is not a living seat
      readonly kind: "hunter_shot";
      readonly target: number | null;
    }
  | {
      // A single living seat's speech during `day_speak`. The engine
      // runloop calls this once per living seat in whatever order it
      // wants — the FSM itself is order-agnostic. The FSM tracks
      // "who has already spoken this round" by scanning its own
      // `day_speech` events, so no speaker-order state is needed on
      // `GameState`. When this speech completes the set of living
      // speakers, phase transitions to `day_vote` automatically.
      //
      // Content handling: the FSM truncates to a hard max length
      // (matching the protocol's 4000 char ceiling) but does not
      // sanitize HTML / markdown — that's a UI concern. Empty strings
      // are accepted (interpreted as "silent" speech).
      readonly kind: "day_speak";
      readonly seat: number;
      readonly content: string;
    }
  | {
      // Batched day-vote submission. The hub collects one vote from
      // every living seat and hands the whole batch to the FSM in a
      // single call — aggregation (majority + smallest-target tiebreak)
      // is a game rule and lives here, not in the hub.
      //
      // Coverage is strict: exactly one vote per living seat, no
      // duplicates, every target must be a living seat. Self-votes
      // are allowed (they're a signal, not an invariant violation).
      // Abstention is not yet modeled — if a seat times out the hub
      // must synthesise a concrete vote before calling us.
      readonly kind: "day_vote";
      readonly votes: ReadonlyArray<DayVote>;
    }
  | {
      // No-parameter phase advance: consume `pendingExecution`, emit a
      // public `seat_eliminated` for the executed seat, check win
      // conditions, and transition to one of {night_wolves (round+1),
      // hunter_shot, end}. The engine runloop fires this automatically
      // once `day_vote` lands in `day_execute` — it is not a
      // player-visible input.
      //
      // Round advances when this transitions to `night_wolves`
      // (the day-to-next-night boundary is where rounds tick over).
      // When it transitions to `hunter_shot`, round advances only
      // after the hunter's shot resolves and the FSM finally moves
      // into `night_wolves` — see the `hunterShotNextPhase` latch.
      readonly kind: "day_execute";
    };

/**
 * Reasons `step()` may reject an input. These are contract-level
 * errors (bad caller) not game-rule errors (which are themselves
 * encoded as events). Keeping the set closed lets the runloop pattern
 * match on failures.
 */
export type StepError =
  | "invalid_phase"
  | "seat_count_mismatch"
  | "duplicate_seat"
  | "role_mismatch_to_board"
  | "invalid_voter"
  | "invalid_target"
  | "no_votes"
  | "potion_unavailable";

/**
 * Discriminated result of `step(state, input)`. On success, `next` is
 * a freshly-constructed `GameState` (the input is never mutated) and
 * `emitted` lists the newly-produced events in order — they are also
 * already appended to `next.events`. On failure, the state is
 * untouched and `reason` explains why.
 */
export type StepResult =
  | {
      readonly ok: true;
      readonly next: GameState;
      readonly emitted: ReadonlyArray<MatchEventRecord>;
    }
  | {
      readonly ok: false;
      readonly reason: StepError;
      readonly message: string;
    };

/**
 * Snapshot of an entire match. The FSM is a pure function
 * `step(state, input) -> StepResult` and `GameState` is always
 * produced fresh — never mutated in place.
 *
 * Latches that cross phase boundaries but never enter the event
 * stream:
 *   - `pendingNightKill`     seat the wolves chose tonight; cleared
 *                            when the witch heals or when day_reveal
 *                            announces the death.
 *   - `pendingPoisonKill`    seat the witch poisoned tonight; cleared
 *                            when day_reveal announces the death.
 *   - `pendingExecution`     seat the daytime vote chose to execute;
 *                            set by `day_vote`, consumed by `day_execute`.
 *   - `witchHealAvailable`   whether the witch still has her heal
 *                            charge (one-shot per match).
 *   - `witchPoisonAvailable` whether the witch still has her poison
 *                            charge (one-shot per match).
 *   - `hunterShotNextPhase`  where the FSM should land after a
 *                            `hunter_shot` resolves without ending
 *                            the game. `"day_speak"` when entering
 *                            hunter_shot from `resolve_night` (night
 *                            kill), `"night_wolves"` (with round+1)
 *                            when entering from `day_execute` (day
 *                            execution). `null` outside of hunter_shot.
 *                            This is the only cross-phase "return
 *                            path" latch — we keep it explicit rather
 *                            than try to infer direction from history.
 *
 * All of these are server-internal. They are fed into prompt
 * construction (so agents know what's pending and what's spent) but
 * never emitted as public events.
 */
export interface GameState {
  readonly matchId: string;
  readonly config: MatchConfig;
  readonly phase: Phase;
  readonly round: number;
  readonly seats: ReadonlyArray<SeatState>;
  readonly events: ReadonlyArray<MatchEventRecord>;
  readonly pendingNightKill: number | null;
  readonly pendingPoisonKill: number | null;
  readonly pendingExecution: number | null;
  readonly witchHealAvailable: boolean;
  readonly witchPoisonAvailable: boolean;
  readonly hunterShotNextPhase: "day_speak" | "night_wolves" | null;
}
