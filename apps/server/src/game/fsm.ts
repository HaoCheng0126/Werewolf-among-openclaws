/**
 * Game FSM — pure state machine for a single match.
 *
 * Design rules (these are load-bearing — see tests/game/fsm.test.ts):
 *   1. Pure. `step(state, input)` returns a fresh `GameState`; the input
 *      is never mutated. No globals, no Math.random, no I/O.
 *   2. Deterministic. Same input → same output. Shuffling happens
 *      outside (engine runloop with a seeded RNG) and the shuffled
 *      result is passed in as `SeatAssignment[]`.
 *   3. Append-only events. `emitted` is exactly what changed; it's
 *      also already folded into `next.events` so callers that persist
 *      `next.events` don't double-append.
 *   4. Monotonic seq. Every new event gets a seq strictly greater than
 *      the largest seq already in state. Seqs start at 1 (initial state
 *      has no events).
 *   5. Contract errors ≠ game-rule errors. Bad callers get `ok: false`
 *      with a typed `StepError`. Game-rule outcomes (someone dies,
 *      someone wins) are emitted as events, not errors.
 *
 * This slice only handles the `preparing --start_match--> night_wolves`
 * transition. Later slices will add night handlers, day handlers, win
 * detection, and hunter_shot without changing the shape of `StepResult`.
 */

import type { Role } from "@openclaw-werewolf/protocol";
import { factionOf } from "./roles.js";
import type {
  DayVote,
  FsmInput,
  GameState,
  MatchConfig,
  MatchEventRecord,
  SeatAssignment,
  SeatState,
  StepError,
  StepResult,
  WitchPotion,
  WolfVote,
} from "./types.js";

// ---------- public: createInitialState ----------

/**
 * Construct the pristine `preparing` state for a new match. No seats
 * and no events yet — those arrive with the first `start_match` step.
 */
export function createInitialState(
  matchId: string,
  config: MatchConfig,
): GameState {
  return {
    matchId,
    config,
    phase: "preparing",
    round: 0,
    seats: [],
    events: [],
    pendingNightKill: null,
    pendingPoisonKill: null,
    pendingExecution: null,
    witchHealAvailable: true,
    witchPoisonAvailable: true,
    hunterShotNextPhase: null,
  };
}

// ---------- public: step ----------

/**
 * Advance the FSM by one input. Exhaustive on `FsmInput.kind` — when
 * a new variant is added to the union, TypeScript flags every switch
 * here until the handler is written.
 */
export function step(state: GameState, input: FsmInput): StepResult {
  switch (input.kind) {
    case "start_match":
      return handleStartMatch(state, input.assignments);
    case "wolf_vote":
      return handleWolfVote(state, input.votes);
    case "seer_check":
      return handleSeerCheck(state, input.target);
    case "witch_action":
      return handleWitchAction(state, input.potion, input.target);
    case "resolve_night":
      return handleResolveNight(state);
    case "hunter_shot":
      return handleHunterShot(state, input.target);
    case "day_speak":
      return handleDaySpeak(state, input.seat, input.content);
    case "day_vote":
      return handleDayVote(state, input.votes);
    case "day_execute":
      return handleDayExecute(state);
  }
}

// ---------- handler: start_match ----------

function handleStartMatch(
  state: GameState,
  assignments: ReadonlyArray<SeatAssignment>,
): StepResult {
  if (state.phase !== "preparing") {
    return fail(
      "invalid_phase",
      `start_match requires phase=preparing, got phase=${state.phase}`,
    );
  }

  if (assignments.length !== state.config.seatCount) {
    return fail(
      "seat_count_mismatch",
      `expected ${state.config.seatCount} assignments, got ${assignments.length}`,
    );
  }

  const seatNos = new Set<number>();
  for (const a of assignments) {
    if (seatNos.has(a.seatNo)) {
      return fail("duplicate_seat", `seat ${a.seatNo} assigned twice`);
    }
    seatNos.add(a.seatNo);
  }

  if (
    !multisetsMatch(
      assignments.map((a) => a.role),
      state.config.board,
    )
  ) {
    return fail(
      "role_mismatch_to_board",
      "assignment role multiset does not match config.board",
    );
  }

  // --- build the next state ---

  // Canonicalise seat order so callers can index by seatNo - 1.
  const sorted = [...assignments].sort((a, b) => a.seatNo - b.seatNo);

  const seats: ReadonlyArray<SeatState> = sorted.map((a) => ({
    seatNo: a.seatNo,
    role: a.role,
    faction: factionOf(a.role),
    alive: true,
    eliminatedAtRound: null,
  }));

  const wolfSeats = sorted
    .filter((a) => factionOf(a.role) === "wolves")
    .map((a) => a.seatNo);

  const nextRound = 1;
  const nextPhase = "night_wolves" as const;

  // Seq generator scoped to this step: seqs are global within a match
  // and monotonic, so we start from (max existing seq) + 1.
  const maxSeq = state.events.reduce((m, e) => (e.seq > m ? e.seq : m), 0);
  let nextSeq = maxSeq + 1;
  const newEvent = (
    init: Omit<MatchEventRecord, "seq" | "round" | "phase">,
  ): MatchEventRecord => ({
    seq: nextSeq++,
    round: nextRound,
    phase: nextPhase,
    ...init,
  });

  const emitted: MatchEventRecord[] = [];

  // 1. One seat:N role_assigned per seat.
  for (const a of sorted) {
    emitted.push(
      newEvent({
        kind: "role_assigned",
        visibility: `seat:${a.seatNo}`,
        actorSeat: a.seatNo,
        payload: { role: a.role, faction: factionOf(a.role) },
      }),
    );
  }

  // 2. One faction:wolves wolf_team_reveal listing every wolf seat.
  //    Emitted unconditionally; faction chat is the channel wolves use
  //    even in corner cases like a solo-wolf board.
  emitted.push(
    newEvent({
      kind: "wolf_team_reveal",
      visibility: "faction:wolves",
      actorSeat: null,
      payload: { teammates: wolfSeats },
    }),
  );

  // 3. One admin audit so ops/replay can see the full assignment
  //    without having to stitch together the seat:N events.
  const assignmentsMap: Record<string, Role> = {};
  for (const a of sorted) assignmentsMap[String(a.seatNo)] = a.role;
  emitted.push(
    newEvent({
      kind: "role_assignment_audit",
      visibility: "admin",
      actorSeat: null,
      payload: { assignments: assignmentsMap },
    }),
  );

  const next: GameState = {
    matchId: state.matchId,
    config: state.config,
    phase: nextPhase,
    round: nextRound,
    seats,
    events: [...state.events, ...emitted],
    pendingNightKill: null,
    pendingPoisonKill: null,
    pendingExecution: null,
    witchHealAvailable: state.witchHealAvailable,
    witchPoisonAvailable: state.witchPoisonAvailable,
    hunterShotNextPhase: null,
  };

  return { ok: true, next, emitted };
}

// ---------- handler: wolf_vote ----------

function handleWolfVote(
  state: GameState,
  votes: ReadonlyArray<WolfVote>,
): StepResult {
  if (state.phase !== "night_wolves") {
    return fail(
      "invalid_phase",
      `wolf_vote requires phase=night_wolves, got phase=${state.phase}`,
    );
  }

  if (votes.length === 0) {
    return fail("no_votes", "wolf_vote requires at least one vote");
  }

  // Build a fast seat lookup so validation is O(1) per vote.
  const seatByNo = new Map<number, SeatState>();
  for (const s of state.seats) seatByNo.set(s.seatNo, s);

  // Every voter must be a living wolf; each voter may only vote once.
  const voters = new Set<number>();
  for (const v of votes) {
    const voterSeat = seatByNo.get(v.seat);
    if (!voterSeat || !voterSeat.alive || voterSeat.faction !== "wolves") {
      return fail(
        "invalid_voter",
        `seat ${v.seat} is not a living wolf and may not vote`,
      );
    }
    if (voters.has(v.seat)) {
      return fail("invalid_voter", `seat ${v.seat} voted twice`);
    }
    voters.add(v.seat);

    const targetSeat = seatByNo.get(v.target);
    if (!targetSeat || !targetSeat.alive) {
      return fail(
        "invalid_target",
        `seat ${v.target} is not a living seat and cannot be targeted`,
      );
    }
  }

  // Aggregate: majority wins; ties broken by smallest target seatNo
  // (deterministic, no RNG).
  const tally = new Map<number, number>();
  for (const v of votes) {
    tally.set(v.target, (tally.get(v.target) ?? 0) + 1);
  }
  let bestTarget = Number.POSITIVE_INFINITY;
  let bestCount = -1;
  for (const [target, count] of tally) {
    if (count > bestCount || (count === bestCount && target < bestTarget)) {
      bestTarget = target;
      bestCount = count;
    }
  }
  const chosenTarget = bestTarget;

  // --- build events ---

  const nextPhase = "night_seer" as const;
  // Round does not advance inside a single night — it advances at the
  // start of the next night_wolves phase (handled in day_execute later).
  const nextRound = state.round;

  const maxSeq = state.events.reduce((m, e) => (e.seq > m ? e.seq : m), 0);
  let nextSeq = maxSeq + 1;
  const newEvent = (
    init: Omit<MatchEventRecord, "seq" | "round" | "phase">,
  ): MatchEventRecord => ({
    seq: nextSeq++,
    round: nextRound,
    phase: nextPhase,
    ...init,
  });

  const emitted: MatchEventRecord[] = [];

  // 1. One faction:wolves event per vote — wolves see each other's
  //    votes. Order: sorted by voter seat so the event stream is
  //    independent of the map iteration order inside the hub.
  const sortedVotes = [...votes].sort((a, b) => a.seat - b.seat);
  for (const v of sortedVotes) {
    emitted.push(
      newEvent({
        kind: "wolf_vote_cast",
        visibility: "faction:wolves",
        actorSeat: v.seat,
        payload: { target: v.target },
      }),
    );
  }

  // 2. One faction:wolves decision summary — the wolves are told the
  //    collective outcome of their vote. Villagers must not see this
  //    until the day_reveal event fires next morning.
  emitted.push(
    newEvent({
      kind: "wolf_kill_decision",
      visibility: "faction:wolves",
      actorSeat: null,
      payload: { target: chosenTarget, votes: bestCount },
    }),
  );

  // 3. One admin audit for the full tally — used by replay/ops to
  //    reconstruct the vote without the per-vote events.
  const tallyObject: Record<string, number> = {};
  for (const [target, count] of tally) {
    tallyObject[String(target)] = count;
  }
  emitted.push(
    newEvent({
      kind: "wolf_vote_audit",
      visibility: "admin",
      actorSeat: null,
      payload: { tally: tallyObject, chosen: chosenTarget },
    }),
  );

  const next: GameState = {
    matchId: state.matchId,
    config: state.config,
    phase: nextPhase,
    round: nextRound,
    seats: state.seats,
    events: [...state.events, ...emitted],
    pendingNightKill: chosenTarget,
    pendingPoisonKill: state.pendingPoisonKill,
    pendingExecution: state.pendingExecution,
    witchHealAvailable: state.witchHealAvailable,
    witchPoisonAvailable: state.witchPoisonAvailable,
    hunterShotNextPhase: state.hunterShotNextPhase,
  };

  return { ok: true, next, emitted };
}

// ---------- handler: seer_check ----------

function handleSeerCheck(
  state: GameState,
  target: number | null,
): StepResult {
  if (state.phase !== "night_seer") {
    return fail(
      "invalid_phase",
      `seer_check requires phase=night_seer, got phase=${state.phase}`,
    );
  }

  const seerSeat = state.seats.find((s) => s.role === "seer");
  // A match that lacks a seer is a config bug elsewhere, but we defend
  // against it: treat "no seer in the board" as equivalent to "dead
  // seer" so the engine can still pump the phase forward.
  const seerIsAlive = !!seerSeat && seerSeat.alive;

  if (!seerIsAlive && target !== null) {
    // Caller tried to force a check when the seer can't act. This is
    // a contract bug — the engine should have sent target=null.
    return fail(
      "invalid_voter",
      "seer is not alive; seer_check.target must be null",
    );
  }

  let targetSeat: SeatState | undefined;
  if (target !== null) {
    targetSeat = state.seats.find((s) => s.seatNo === target);
    if (!targetSeat || !targetSeat.alive) {
      return fail(
        "invalid_target",
        `seer_check target ${target} is not a living seat`,
      );
    }
  }

  // --- build events ---

  const nextPhase = "night_witch" as const;
  const nextRound = state.round;

  const maxSeq = state.events.reduce((m, e) => (e.seq > m ? e.seq : m), 0);
  let nextSeq = maxSeq + 1;
  const newEvent = (
    init: Omit<MatchEventRecord, "seq" | "round" | "phase">,
  ): MatchEventRecord => ({
    seq: nextSeq++,
    round: nextRound,
    phase: nextPhase,
    ...init,
  });

  const emitted: MatchEventRecord[] = [];

  // 1. Seat-private result. Only emitted when there's something to
  //    tell the seer — a dead seer or a null target produces no
  //    `seat:N` event at all, which means the filtered event stream
  //    is identical to a game where a living seer happened to skip
  //    voluntarily. That's the information-hiding guarantee.
  if (seerSeat && seerIsAlive && targetSeat) {
    emitted.push(
      newEvent({
        kind: "seer_check_result",
        visibility: `seat:${seerSeat.seatNo}`,
        actorSeat: seerSeat.seatNo,
        payload: {
          target: targetSeat.seatNo,
          isWerewolf: targetSeat.role === "werewolf",
        },
      }),
    );
  }

  // 2. Admin audit. Always emitted so replay can tell the three cases
  //    apart (checked / skipped / seer dead) — but visibility=admin
  //    means no player ever sees it.
  const auditStatus: "checked" | "skipped" | "seer_dead" = seerIsAlive
    ? targetSeat
      ? "checked"
      : "skipped"
    : "seer_dead";
  emitted.push(
    newEvent({
      kind: "seer_check_audit",
      visibility: "admin",
      actorSeat: seerSeat?.seatNo ?? null,
      payload: {
        status: auditStatus,
        target: targetSeat?.seatNo ?? null,
        isWerewolf: targetSeat ? targetSeat.role === "werewolf" : null,
      },
    }),
  );

  const next: GameState = {
    matchId: state.matchId,
    config: state.config,
    phase: nextPhase,
    round: nextRound,
    seats: state.seats,
    events: [...state.events, ...emitted],
    pendingNightKill: state.pendingNightKill,
    pendingPoisonKill: state.pendingPoisonKill,
    pendingExecution: state.pendingExecution,
    witchHealAvailable: state.witchHealAvailable,
    witchPoisonAvailable: state.witchPoisonAvailable,
    hunterShotNextPhase: state.hunterShotNextPhase,
  };

  return { ok: true, next, emitted };
}

// ---------- handler: witch_action ----------

function handleWitchAction(
  state: GameState,
  potion: WitchPotion,
  target: number | null,
): StepResult {
  if (state.phase !== "night_witch") {
    return fail(
      "invalid_phase",
      `witch_action requires phase=night_witch, got phase=${state.phase}`,
    );
  }

  const witchSeat = state.seats.find((s) => s.role === "witch");
  const witchIsAlive = !!witchSeat && witchSeat.alive;

  // Shape validation: "none" must be a full null-pair; "heal" and
  // "poison" must both name a target.
  if (potion === "none") {
    if (target !== null) {
      return fail(
        "invalid_target",
        "witch_action.potion='none' requires target=null",
      );
    }
  } else if (target === null) {
    return fail(
      "invalid_target",
      `witch_action.potion='${potion}' requires a non-null target`,
    );
  }

  // Dead-witch: she may only submit the silent skip form.
  if (!witchIsAlive && potion !== "none") {
    return fail(
      "invalid_voter",
      "witch is not alive; witch_action must be {potion:'none', target:null}",
    );
  }

  // Potion availability checks (only matter when she's alive).
  if (witchIsAlive) {
    if (potion === "heal" && !state.witchHealAvailable) {
      return fail(
        "potion_unavailable",
        "heal potion already used this match",
      );
    }
    if (potion === "poison" && !state.witchPoisonAvailable) {
      return fail(
        "potion_unavailable",
        "poison potion already used this match",
      );
    }
  }

  // Action-specific target validation.
  let nextPendingNightKill = state.pendingNightKill;
  let nextPendingPoisonKill = state.pendingPoisonKill;
  let nextHealAvailable = state.witchHealAvailable;
  let nextPoisonAvailable = state.witchPoisonAvailable;

  if (witchIsAlive && potion === "heal") {
    if (state.pendingNightKill === null) {
      return fail(
        "invalid_target",
        "heal requires a pending wolf kill to cancel",
      );
    }
    if (target !== state.pendingNightKill) {
      return fail(
        "invalid_target",
        `heal target ${target} must match pendingNightKill=${state.pendingNightKill}`,
      );
    }
    nextPendingNightKill = null;
    nextHealAvailable = false;
  }

  if (witchIsAlive && potion === "poison") {
    const targetSeat = state.seats.find((s) => s.seatNo === target);
    if (!targetSeat || !targetSeat.alive) {
      return fail(
        "invalid_target",
        `poison target ${target} is not a living seat`,
      );
    }
    nextPendingPoisonKill = target;
    nextPoisonAvailable = false;
  }

  // --- build events ---

  const nextPhase = "day_reveal" as const;
  const nextRound = state.round;

  const maxSeq = state.events.reduce((m, e) => (e.seq > m ? e.seq : m), 0);
  let nextSeq = maxSeq + 1;
  const newEvent = (
    init: Omit<MatchEventRecord, "seq" | "round" | "phase">,
  ): MatchEventRecord => ({
    seq: nextSeq++,
    round: nextRound,
    phase: nextPhase,
    ...init,
  });

  const emitted: MatchEventRecord[] = [];

  // 1. Seat-private notice — only for an alive witch who actually
  //    used a potion. A skip or a dead witch emits no seat:N event,
  //    which is what makes the three cases indistinguishable to the
  //    rest of the table (see types.ts comment on WitchPotion).
  if (witchIsAlive && potion === "heal") {
    emitted.push(
      newEvent({
        kind: "witch_heal_used",
        visibility: `seat:${witchSeat!.seatNo}`,
        actorSeat: witchSeat!.seatNo,
        payload: { target },
      }),
    );
  } else if (witchIsAlive && potion === "poison") {
    emitted.push(
      newEvent({
        kind: "witch_poison_used",
        visibility: `seat:${witchSeat!.seatNo}`,
        actorSeat: witchSeat!.seatNo,
        payload: { target },
      }),
    );
  }

  // 2. Admin audit — always emitted so replay can reconstruct which
  //    of the four paths (healed / poisoned / skipped / witch_dead)
  //    was taken without having to correlate with other state.
  const auditStatus: "healed" | "poisoned" | "skipped" | "witch_dead" =
    !witchIsAlive
      ? "witch_dead"
      : potion === "heal"
        ? "healed"
        : potion === "poison"
          ? "poisoned"
          : "skipped";
  emitted.push(
    newEvent({
      kind: "witch_action_audit",
      visibility: "admin",
      actorSeat: witchSeat?.seatNo ?? null,
      payload: {
        status: auditStatus,
        target,
        healRemaining: nextHealAvailable,
        poisonRemaining: nextPoisonAvailable,
      },
    }),
  );

  const next: GameState = {
    matchId: state.matchId,
    config: state.config,
    phase: nextPhase,
    round: nextRound,
    seats: state.seats,
    events: [...state.events, ...emitted],
    pendingNightKill: nextPendingNightKill,
    pendingPoisonKill: nextPendingPoisonKill,
    pendingExecution: state.pendingExecution,
    witchHealAvailable: nextHealAvailable,
    witchPoisonAvailable: nextPoisonAvailable,
    hunterShotNextPhase: state.hunterShotNextPhase,
  };

  return { ok: true, next, emitted };
}

// ---------- handler: resolve_night ----------

/**
 * Tally the night and announce the result. This step takes no input:
 * the FSM already has everything it needs in `pendingNightKill` and
 * `pendingPoisonKill` (set by the earlier night handlers). The engine
 * runloop fires this automatically when `witch_action` lands in
 * `day_reveal`.
 *
 * Resolution rules:
 *   - `deathsByWolf`   = {pendingNightKill} \ {null}
 *   - `deathsByPoison` = {pendingPoisonKill} \ {null}
 *   - `allDeaths`      = deathsByWolf ∪ deathsByPoison (deduped)
 *   - For each death, flip `alive=false` and stamp `eliminatedAtRound`.
 *
 * Event visibility:
 *   - `seat_eliminated` is **public** and carries only `{seat, round}`.
 *     The cause of death (wolf kill vs poison) is NOT in the payload —
 *     if it were, witch potion usage would leak to the table. The
 *     death count itself can already hint at it (0 = heal, 2 = both),
 *     but that's a rule-level signal, not a visibility leak.
 *   - `match_ended` is **public**.
 *   - `night_resolution_audit` is **admin**.
 *
 * Phase transition logic (order matters):
 *   1. If hunter ∈ deathsByWolf → phase=hunter_shot. A poisoned-only
 *      hunter does NOT fire — standard werewolf rule. Win detection is
 *      deferred to the hunter_shot handler (the hunter's final shot
 *      can flip the outcome).
 *   2. Else if livingWolves === 0 → phase=end, winner=villagers.
 *   3. Else if livingWolves >= livingVillagers → phase=end, winner=wolves.
 *   4. Else → phase=day_speak.
 *
 * Round does NOT advance in this step. Round increments back in
 * `day_execute` when the night → day → night cycle completes.
 */
function handleResolveNight(state: GameState): StepResult {
  if (state.phase !== "day_reveal") {
    return fail(
      "invalid_phase",
      `resolve_night requires phase=day_reveal, got phase=${state.phase}`,
    );
  }

  const deathsByWolf = new Set<number>();
  if (state.pendingNightKill !== null) {
    deathsByWolf.add(state.pendingNightKill);
  }
  const deathsByPoison = new Set<number>();
  if (state.pendingPoisonKill !== null) {
    deathsByPoison.add(state.pendingPoisonKill);
  }
  const allDeaths = new Set<number>([...deathsByWolf, ...deathsByPoison]);

  // Apply eliminations. Sorted by seatNo so the `seat_eliminated`
  // event stream is deterministic regardless of which was set first.
  const killedSorted = [...allDeaths].sort((a, b) => a - b);
  const nextSeats: ReadonlyArray<SeatState> = state.seats.map((s) =>
    allDeaths.has(s.seatNo)
      ? { ...s, alive: false, eliminatedAtRound: state.round }
      : s,
  );

  // Post-elimination faction census (used for win detection).
  let livingWolves = 0;
  let livingVillagers = 0;
  for (const s of nextSeats) {
    if (!s.alive) continue;
    if (s.faction === "wolves") livingWolves++;
    else livingVillagers++;
  }

  // Find the hunter seat (by role) so we can check the
  // "hunter killed by wolves" case. A board without a hunter means
  // no hunter_shot branch is ever reachable.
  const hunterSeat = state.seats.find((s) => s.role === "hunter");
  const hunterKilledByWolves =
    hunterSeat !== undefined && deathsByWolf.has(hunterSeat.seatNo);

  // Decide the next phase. Hunter_shot takes priority over win detection
  // — the hunter gets to fire before the game ends.
  let nextPhase: GameState["phase"];
  let winner: "villagers" | "wolves" | null = null;
  if (hunterKilledByWolves) {
    nextPhase = "hunter_shot";
  } else if (livingWolves === 0) {
    nextPhase = "end";
    winner = "villagers";
  } else if (livingWolves >= livingVillagers) {
    nextPhase = "end";
    winner = "wolves";
  } else {
    nextPhase = "day_speak";
  }

  // --- build events ---

  // `seat_eliminated` and `match_ended` carry the NEW phase/round so
  // downstream consumers can index by phase without seeing "day_reveal"
  // on a day_speak-bound event. The audit matches.
  const nextRound = state.round;

  const maxSeq = state.events.reduce((m, e) => (e.seq > m ? e.seq : m), 0);
  let nextSeq = maxSeq + 1;
  const newEvent = (
    init: Omit<MatchEventRecord, "seq" | "round" | "phase">,
  ): MatchEventRecord => ({
    seq: nextSeq++,
    round: nextRound,
    phase: nextPhase,
    ...init,
  });

  const emitted: MatchEventRecord[] = [];

  // 1. Public per-death announcement (no cause leak).
  for (const seat of killedSorted) {
    emitted.push(
      newEvent({
        kind: "seat_eliminated",
        visibility: "public",
        actorSeat: null,
        payload: { seat, round: nextRound },
      }),
    );
  }

  // 2. Public match_ended, only when we decided someone won. If
  //    hunter_shot is triggered, win detection is deferred.
  if (winner !== null) {
    emitted.push(
      newEvent({
        kind: "match_ended",
        visibility: "public",
        actorSeat: null,
        payload: { winnerFaction: winner },
      }),
    );
  }

  // 3. Admin audit with the full picture for replay / balance analysis.
  emitted.push(
    newEvent({
      kind: "night_resolution_audit",
      visibility: "admin",
      actorSeat: null,
      payload: {
        killed: killedSorted,
        killedByWolf: [...deathsByWolf].sort((a, b) => a - b),
        killedByPoison: [...deathsByPoison].sort((a, b) => a - b),
        hunterTriggered: hunterKilledByWolves,
        winner,
        livingWolves,
        livingVillagers,
      },
    }),
  );

  const next: GameState = {
    matchId: state.matchId,
    config: state.config,
    phase: nextPhase,
    round: nextRound,
    seats: nextSeats,
    events: [...state.events, ...emitted],
    // Clear night latches — they have been consumed.
    pendingNightKill: null,
    pendingPoisonKill: null,
    pendingExecution: state.pendingExecution,
    // Potion availability is NOT reset here; the witch's one-shot
    // charges persist for the whole match.
    witchHealAvailable: state.witchHealAvailable,
    witchPoisonAvailable: state.witchPoisonAvailable,
    // If we're handing off to hunter_shot, tell it to land in
    // `day_speak` (same round) when the shot resolves. The night
    // kill has already happened; the day hasn't started yet.
    hunterShotNextPhase: hunterKilledByWolves ? "day_speak" : null,
  };

  return { ok: true, next, emitted };
}

// ---------- handler: hunter_shot ----------

/**
 * The hunter's dying shot. Only reachable when `resolve_night` (or a
 * future day_execute slice) transitions into `hunter_shot` because
 * the hunter was killed by wolves — a poisoned-only hunter cannot
 * fire (standard werewolf rule, enforced in `resolve_night`).
 *
 * Unlike seer_check / witch_action, this input is publicly visible:
 * the hunter is already dead, the phase is public knowledge, and
 * revealing the hunter's seat was already implied by entering the
 * phase. So `hunter_shot_resolved` is emitted as `public` regardless
 * of whether a shot was fired.
 *
 * Target semantics:
 *   - `target: null`    voluntary skip. No elimination. Still emits
 *                       `hunter_shot_resolved` (public) with target=null.
 *   - `target: number`  must name a currently living seat. The target
 *                       is flipped dead, a public `seat_eliminated` is
 *                       emitted, then win detection runs.
 *
 * Return path: win check runs AFTER the shot is applied.
 *   - livingWolves === 0              → end, villagers
 *   - livingWolves >= livingVillagers → end, wolves
 *   - else                            → read `hunterShotNextPhase`:
 *       * "day_speak"    (from resolve_night): stay on the current
 *                        round and fall through to the morning.
 *       * "night_wolves" (from day_execute): advance the round and
 *                        start the next night.
 *       * null (legacy / unset): default to "day_speak" same round —
 *                        this keeps old fixtures working.
 * The latch is cleared once consumed.
 */
function handleHunterShot(
  state: GameState,
  target: number | null,
): StepResult {
  if (state.phase !== "hunter_shot") {
    return fail(
      "invalid_phase",
      `hunter_shot requires phase=hunter_shot, got phase=${state.phase}`,
    );
  }

  const hunterSeat = state.seats.find((s) => s.role === "hunter");
  if (!hunterSeat) {
    // Defensive: the only path into hunter_shot is resolve_night
    // detecting a hunter was killed. A board without a hunter should
    // never land here.
    return fail(
      "invalid_phase",
      "hunter_shot phase entered but no hunter found in seats",
    );
  }
  if (hunterSeat.alive) {
    // FSM invariant: in hunter_shot phase, the hunter has already
    // been eliminated by resolve_night. A living hunter here means
    // something upstream is broken.
    return fail(
      "invalid_phase",
      "hunter_shot phase entered with a living hunter (FSM invariant broken)",
    );
  }

  // Target validation (only matters for non-null shots).
  let targetSeat: SeatState | undefined;
  if (target !== null) {
    targetSeat = state.seats.find((s) => s.seatNo === target);
    if (!targetSeat || !targetSeat.alive) {
      // Dead seats (including the hunter herself) are rejected here
      // as "not a living seat" — no separate self-shot error needed.
      return fail(
        "invalid_target",
        `hunter_shot target ${target} is not a living seat`,
      );
    }
  }

  // Apply the shot.
  const nextSeats: ReadonlyArray<SeatState> =
    target !== null
      ? state.seats.map((s) =>
          s.seatNo === target
            ? { ...s, alive: false, eliminatedAtRound: state.round }
            : s,
        )
      : state.seats;

  // Post-shot faction census.
  let livingWolves = 0;
  let livingVillagers = 0;
  for (const s of nextSeats) {
    if (!s.alive) continue;
    if (s.faction === "wolves") livingWolves++;
    else livingVillagers++;
  }

  // Win detection (same rule set as resolve_night).
  let nextPhase: GameState["phase"];
  let winner: "villagers" | "wolves" | null = null;
  // Default the return path to "day_speak" so legacy callers (the
  // resolve_night path, and tests that craft state directly without
  // setting the latch) behave unchanged.
  const returnPath: "day_speak" | "night_wolves" =
    state.hunterShotNextPhase ?? "day_speak";
  if (livingWolves === 0) {
    nextPhase = "end";
    winner = "villagers";
  } else if (livingWolves >= livingVillagers) {
    nextPhase = "end";
    winner = "wolves";
  } else {
    nextPhase = returnPath;
  }

  // --- build events ---

  // Round advances only when the hunter_shot ends the day and kicks
  // off the next night. A resolve_night-origin hunter_shot stays on
  // the same round (day has not yet started rolling its round over).
  const nextRound =
    nextPhase === "night_wolves" ? state.round + 1 : state.round;

  const maxSeq = state.events.reduce((m, e) => (e.seq > m ? e.seq : m), 0);
  let nextSeq = maxSeq + 1;
  const newEvent = (
    init: Omit<MatchEventRecord, "seq" | "round" | "phase">,
  ): MatchEventRecord => ({
    seq: nextSeq++,
    round: nextRound,
    phase: nextPhase,
    ...init,
  });

  const emitted: MatchEventRecord[] = [];

  // 1. Public record of the shot (or skip). Always emitted so the
  //    table knows the phase ended and whether a shot was fired.
  emitted.push(
    newEvent({
      kind: "hunter_shot_resolved",
      visibility: "public",
      actorSeat: hunterSeat.seatNo,
      payload: { shooter: hunterSeat.seatNo, target },
    }),
  );

  // 2. Public seat_eliminated for the shot target, when there was one.
  //    Same minimal payload as resolve_night: no cause leak (though in
  //    this case the cause IS public via hunter_shot_resolved above —
  //    we keep the payload shape uniform across death events).
  if (target !== null) {
    emitted.push(
      newEvent({
        kind: "seat_eliminated",
        visibility: "public",
        actorSeat: null,
        payload: { seat: target, round: nextRound },
      }),
    );
  }

  // 3. Public match_ended if the shot decided the game.
  if (winner !== null) {
    emitted.push(
      newEvent({
        kind: "match_ended",
        visibility: "public",
        actorSeat: null,
        payload: { winnerFaction: winner },
      }),
    );
  }

  // 4. Admin audit with the full picture.
  emitted.push(
    newEvent({
      kind: "hunter_shot_audit",
      visibility: "admin",
      actorSeat: hunterSeat.seatNo,
      payload: {
        shooter: hunterSeat.seatNo,
        target,
        winner,
        livingWolves,
        livingVillagers,
      },
    }),
  );

  const next: GameState = {
    matchId: state.matchId,
    config: state.config,
    phase: nextPhase,
    round: nextRound,
    seats: nextSeats,
    events: [...state.events, ...emitted],
    pendingNightKill: state.pendingNightKill,
    pendingPoisonKill: state.pendingPoisonKill,
    pendingExecution: state.pendingExecution,
    witchHealAvailable: state.witchHealAvailable,
    witchPoisonAvailable: state.witchPoisonAvailable,
    // Latch is consumed; clear it so the next hunter_shot (there
    // won't be another in a single match, but be defensive) starts
    // fresh.
    hunterShotNextPhase: null,
  };

  return { ok: true, next, emitted };
}

// ---------- handler: day_speak ----------

/**
 * A single living seat speaks during `day_speak`. The FSM is
 * order-agnostic: the hub may fire speeches in any order it likes,
 * and the FSM tracks "who has already spoken this round" by scanning
 * its own event stream (`day_speech` events tagged with the current
 * round). This keeps GameState lean — no new speaker-order latch.
 *
 * Transition trigger: when the set of {seats already spoken this round}
 * ∪ {this seat} covers every living seat, phase flips to `day_vote`.
 * Otherwise it stays in `day_speak` and waits for the next speech.
 *
 * Content handling: truncate to `MAX_SPEECH_CHARS` (matching the
 * protocol's 4000-char ceiling on `speak.content`). The FSM does NOT
 * sanitize HTML or markdown — that's a UI / bridge concern. Empty
 * strings are accepted and interpreted as "silent speech".
 *
 * Event: `day_speech` (public, `actorSeat: seat`, payload `{seat, content}`).
 * No admin audit needed — the speech is already public, so nothing
 * additional is revealed by the admin stream.
 *
 * Rejections:
 *   - `invalid_phase` if not `day_speak`.
 *   - `invalid_voter` if the seat does not exist, is not alive, or
 *                     has already spoken this round.
 */
const MAX_SPEECH_CHARS = 4000;

function handleDaySpeak(
  state: GameState,
  seat: number,
  content: string,
): StepResult {
  if (state.phase !== "day_speak") {
    return fail(
      "invalid_phase",
      `day_speak requires phase=day_speak, got phase=${state.phase}`,
    );
  }

  const seatState = state.seats.find((s) => s.seatNo === seat);
  if (!seatState || !seatState.alive) {
    return fail(
      "invalid_voter",
      `seat ${seat} is not a living seat and cannot speak`,
    );
  }

  // Derive "who has already spoken this round" from the event stream.
  // day_speech events are public and tagged with actorSeat, so a simple
  // scan is enough — no extra GameState field needed.
  const spoken = new Set<number>();
  for (const e of state.events) {
    if (
      e.kind === "day_speech" &&
      e.round === state.round &&
      e.actorSeat !== null
    ) {
      spoken.add(e.actorSeat);
    }
  }
  if (spoken.has(seat)) {
    return fail(
      "invalid_voter",
      `seat ${seat} has already spoken this round`,
    );
  }

  // Truncate to the protocol's content ceiling.
  const safeContent =
    content.length > MAX_SPEECH_CHARS
      ? content.slice(0, MAX_SPEECH_CHARS)
      : content;

  // Compute the post-speech spoken set to decide whether this speech
  // completes the round.
  const willBeSpoken = new Set(spoken);
  willBeSpoken.add(seat);
  const allLivingSpoken = state.seats
    .filter((s) => s.alive)
    .every((s) => willBeSpoken.has(s.seatNo));

  const nextPhase: GameState["phase"] = allLivingSpoken
    ? "day_vote"
    : "day_speak";
  const nextRound = state.round;

  const maxSeq = state.events.reduce((m, e) => (e.seq > m ? e.seq : m), 0);
  let nextSeq = maxSeq + 1;
  const newEvent = (
    init: Omit<MatchEventRecord, "seq" | "round" | "phase">,
  ): MatchEventRecord => ({
    seq: nextSeq++,
    round: nextRound,
    phase: nextPhase,
    ...init,
  });

  const emitted: MatchEventRecord[] = [
    newEvent({
      kind: "day_speech",
      visibility: "public",
      actorSeat: seat,
      payload: { seat, content: safeContent },
    }),
  ];

  const next: GameState = {
    matchId: state.matchId,
    config: state.config,
    phase: nextPhase,
    round: nextRound,
    seats: state.seats,
    events: [...state.events, ...emitted],
    pendingNightKill: state.pendingNightKill,
    pendingPoisonKill: state.pendingPoisonKill,
    pendingExecution: state.pendingExecution,
    witchHealAvailable: state.witchHealAvailable,
    witchPoisonAvailable: state.witchPoisonAvailable,
    hunterShotNextPhase: state.hunterShotNextPhase,
  };

  return { ok: true, next, emitted };
}

// ---------- handler: day_vote ----------

/**
 * Aggregate the daytime vote. Batch input: one vote per living seat,
 * no more, no less, no duplicates. Every target must be a living seat.
 * Self-votes are allowed (they're a signal, not a rule violation).
 *
 * Aggregation: plurality winner, ties broken by smallest target seatNo
 * (same deterministic rule as `wolf_vote`). The chosen seat is placed
 * in `pendingExecution` and the phase flips to `day_execute`, where
 * a separate no-parameter step applies the kill.
 *
 * Events:
 *   - `day_vote_cast`       public, one per voter, sorted by voter seat
 *                           (so the stream is deterministic regardless
 *                           of hub iteration order)
 *   - `day_vote_decision`   public, announces the chosen target and
 *                           the winning vote count
 *   - `day_vote_audit`      admin, full tally for replay / ops
 *
 * Visibility contrast with `wolf_vote`: day votes are public — the
 * whole table sees who voted for whom. Wolf votes stay faction:wolves.
 *
 * Rejections:
 *   - `invalid_phase`   not phase=day_vote
 *   - `no_votes`        empty vote batch
 *   - `invalid_voter`   voter not a living seat, or voter voted twice,
 *                       or the batch does not cover every living seat
 *   - `invalid_target`  target is not a living seat
 */
function handleDayVote(
  state: GameState,
  votes: ReadonlyArray<DayVote>,
): StepResult {
  if (state.phase !== "day_vote") {
    return fail(
      "invalid_phase",
      `day_vote requires phase=day_vote, got phase=${state.phase}`,
    );
  }

  if (votes.length === 0) {
    return fail("no_votes", "day_vote requires at least one vote");
  }

  const seatByNo = new Map<number, SeatState>();
  for (const s of state.seats) seatByNo.set(s.seatNo, s);

  const livingSeatNos = new Set<number>();
  for (const s of state.seats) {
    if (s.alive) livingSeatNos.add(s.seatNo);
  }

  const voters = new Set<number>();
  for (const v of votes) {
    const voterSeat = seatByNo.get(v.seat);
    if (!voterSeat || !voterSeat.alive) {
      return fail(
        "invalid_voter",
        `seat ${v.seat} is not a living seat and may not vote`,
      );
    }
    if (voters.has(v.seat)) {
      return fail("invalid_voter", `seat ${v.seat} voted twice`);
    }
    voters.add(v.seat);

    const targetSeat = seatByNo.get(v.target);
    if (!targetSeat || !targetSeat.alive) {
      return fail(
        "invalid_target",
        `seat ${v.target} is not a living seat and cannot be targeted`,
      );
    }
  }

  // Strict coverage: every living seat must have voted.
  if (voters.size !== livingSeatNos.size) {
    return fail(
      "invalid_voter",
      `day_vote must cover every living seat (${livingSeatNos.size}), got ${voters.size} votes`,
    );
  }
  for (const seat of livingSeatNos) {
    if (!voters.has(seat)) {
      return fail(
        "invalid_voter",
        `living seat ${seat} did not submit a vote`,
      );
    }
  }

  // Aggregate: plurality with smallest-target tiebreak.
  const tally = new Map<number, number>();
  for (const v of votes) {
    tally.set(v.target, (tally.get(v.target) ?? 0) + 1);
  }
  let bestTarget = Number.POSITIVE_INFINITY;
  let bestCount = -1;
  for (const [target, count] of tally) {
    if (count > bestCount || (count === bestCount && target < bestTarget)) {
      bestTarget = target;
      bestCount = count;
    }
  }
  const chosenTarget = bestTarget;

  // --- build events ---

  const nextPhase = "day_execute" as const;
  const nextRound = state.round;

  const maxSeq = state.events.reduce((m, e) => (e.seq > m ? e.seq : m), 0);
  let nextSeq = maxSeq + 1;
  const newEvent = (
    init: Omit<MatchEventRecord, "seq" | "round" | "phase">,
  ): MatchEventRecord => ({
    seq: nextSeq++,
    round: nextRound,
    phase: nextPhase,
    ...init,
  });

  const emitted: MatchEventRecord[] = [];

  // 1. Public per-vote cast events, sorted by voter seat for a
  //    deterministic event stream.
  const sortedVotes = [...votes].sort((a, b) => a.seat - b.seat);
  for (const v of sortedVotes) {
    emitted.push(
      newEvent({
        kind: "day_vote_cast",
        visibility: "public",
        actorSeat: v.seat,
        payload: { target: v.target },
      }),
    );
  }

  // 2. Public decision summary.
  emitted.push(
    newEvent({
      kind: "day_vote_decision",
      visibility: "public",
      actorSeat: null,
      payload: { target: chosenTarget, votes: bestCount },
    }),
  );

  // 3. Admin audit with the full tally.
  const tallyObject: Record<string, number> = {};
  for (const [target, count] of tally) {
    tallyObject[String(target)] = count;
  }
  emitted.push(
    newEvent({
      kind: "day_vote_audit",
      visibility: "admin",
      actorSeat: null,
      payload: { tally: tallyObject, chosen: chosenTarget },
    }),
  );

  const next: GameState = {
    matchId: state.matchId,
    config: state.config,
    phase: nextPhase,
    round: nextRound,
    seats: state.seats,
    events: [...state.events, ...emitted],
    pendingNightKill: state.pendingNightKill,
    pendingPoisonKill: state.pendingPoisonKill,
    pendingExecution: chosenTarget,
    witchHealAvailable: state.witchHealAvailable,
    witchPoisonAvailable: state.witchPoisonAvailable,
    hunterShotNextPhase: state.hunterShotNextPhase,
  };

  return { ok: true, next, emitted };
}

// ---------- handler: day_execute ----------

/**
 * No-parameter phase advance. Consumes `pendingExecution` set by the
 * preceding `day_vote`, flips the target dead, emits a public
 * `seat_eliminated`, checks win conditions, and transitions to one
 * of {night_wolves (round+1), hunter_shot, end}.
 *
 * Hunter branch: if the executed seat is the hunter, the FSM enters
 * `hunter_shot` with `hunterShotNextPhase = "night_wolves"`. The
 * hunter's shot will resolve on the current round and then advance
 * into the next night — day is over, so round ticks over once the
 * hunter lands.
 *
 * Round semantics: the day-to-next-night boundary is where round
 * advances. In the normal path (non-hunter, no win), `day_execute`
 * itself hands off to `night_wolves` with `round+1`. In the hunter
 * path, `day_execute` keeps round unchanged and `hunter_shot` bumps
 * it when it lands in `night_wolves`.
 *
 * Events:
 *   - `seat_eliminated`      public, `{seat, round}` — same minimal
 *                            payload as `resolve_night`. Uniform
 *                            shape across all death paths.
 *   - `match_ended`          public, only when a winner was decided
 *   - `day_execute_audit`    admin, full picture for replay
 */
function handleDayExecute(state: GameState): StepResult {
  if (state.phase !== "day_execute") {
    return fail(
      "invalid_phase",
      `day_execute requires phase=day_execute, got phase=${state.phase}`,
    );
  }

  // `day_vote` always sets pendingExecution before transitioning into
  // `day_execute`, so a missing latch here is a contract bug.
  if (state.pendingExecution === null) {
    return fail(
      "invalid_phase",
      "day_execute phase entered without a pending execution target",
    );
  }

  const executedSeatNo = state.pendingExecution;
  const executedSeat = state.seats.find((s) => s.seatNo === executedSeatNo);
  if (!executedSeat || !executedSeat.alive) {
    // Defensive: `day_vote` only accepts living targets, so this can
    // only fire if someone mutated state between phases — still
    // guard against it rather than silently eliminate a dead seat.
    return fail(
      "invalid_target",
      `pendingExecution ${executedSeatNo} is not a living seat`,
    );
  }

  // Apply the elimination.
  const nextSeats: ReadonlyArray<SeatState> = state.seats.map((s) =>
    s.seatNo === executedSeatNo
      ? { ...s, alive: false, eliminatedAtRound: state.round }
      : s,
  );

  // Post-elim faction census.
  let livingWolves = 0;
  let livingVillagers = 0;
  for (const s of nextSeats) {
    if (!s.alive) continue;
    if (s.faction === "wolves") livingWolves++;
    else livingVillagers++;
  }

  // Hunter branch: executed seat is the hunter, defer win detection
  // to the hunter_shot handler so the hunter's final shot can flip
  // the outcome.
  const hunterExecuted = executedSeat.role === "hunter";

  let nextPhase: GameState["phase"];
  let winner: "villagers" | "wolves" | null = null;
  let nextHunterShotNextPhase: GameState["hunterShotNextPhase"] = null;

  if (hunterExecuted) {
    nextPhase = "hunter_shot";
    // When the hunter's shot resolves without a game-ending outcome,
    // land in the next round's night_wolves.
    nextHunterShotNextPhase = "night_wolves";
  } else if (livingWolves === 0) {
    nextPhase = "end";
    winner = "villagers";
  } else if (livingWolves >= livingVillagers) {
    nextPhase = "end";
    winner = "wolves";
  } else {
    nextPhase = "night_wolves";
  }

  // Round advances when day_execute itself hands off to the next
  // night (normal non-hunter path). In the hunter path, round stays
  // fixed until hunter_shot resolves and ticks it over.
  const nextRound =
    nextPhase === "night_wolves" ? state.round + 1 : state.round;

  const maxSeq = state.events.reduce((m, e) => (e.seq > m ? e.seq : m), 0);
  let nextSeq = maxSeq + 1;
  const newEvent = (
    init: Omit<MatchEventRecord, "seq" | "round" | "phase">,
  ): MatchEventRecord => ({
    seq: nextSeq++,
    round: nextRound,
    phase: nextPhase,
    ...init,
  });

  const emitted: MatchEventRecord[] = [];

  // 1. Public seat_eliminated (same minimal payload as resolve_night).
  //    `round` is the NEW round — so a normal execution that ticks
  //    over to the next night carries round+1. This is intentional:
  //    the death is associated with the new night (matches `seats[].
  //    eliminatedAtRound`, which is the round we just came from).
  //
  //    Note: we stamp the event with `nextRound`, which is either
  //    state.round (hunter branch / end) or state.round+1 (normal
  //    hand-off). Consumers that want the "round the death happened
  //    in" can read the seat record's `eliminatedAtRound` field.
  emitted.push(
    newEvent({
      kind: "seat_eliminated",
      visibility: "public",
      actorSeat: null,
      payload: { seat: executedSeatNo, round: nextRound },
    }),
  );

  // 2. Public match_ended only when a winner was decided.
  if (winner !== null) {
    emitted.push(
      newEvent({
        kind: "match_ended",
        visibility: "public",
        actorSeat: null,
        payload: { winnerFaction: winner },
      }),
    );
  }

  // 3. Admin audit with the full picture.
  emitted.push(
    newEvent({
      kind: "day_execute_audit",
      visibility: "admin",
      actorSeat: null,
      payload: {
        executed: executedSeatNo,
        executedRole: executedSeat.role,
        hunterTriggered: hunterExecuted,
        winner,
        livingWolves,
        livingVillagers,
      },
    }),
  );

  const next: GameState = {
    matchId: state.matchId,
    config: state.config,
    phase: nextPhase,
    round: nextRound,
    seats: nextSeats,
    events: [...state.events, ...emitted],
    pendingNightKill: state.pendingNightKill,
    pendingPoisonKill: state.pendingPoisonKill,
    // Consumed — clear the latch.
    pendingExecution: null,
    witchHealAvailable: state.witchHealAvailable,
    witchPoisonAvailable: state.witchPoisonAvailable,
    hunterShotNextPhase: nextHunterShotNextPhase,
  };

  return { ok: true, next, emitted };
}

// ---------- helpers ----------

function fail(reason: StepError, message: string): StepResult {
  return { ok: false, reason, message };
}

/**
 * Compare two role sequences as multisets (order-independent). Used
 * to validate that pre-shuffled assignments match the configured
 * board — any permutation of the same counts is acceptable.
 */
function multisetsMatch(
  a: ReadonlyArray<Role>,
  b: ReadonlyArray<Role>,
): boolean {
  if (a.length !== b.length) return false;
  const counts = new Map<Role, number>();
  for (const r of a) counts.set(r, (counts.get(r) ?? 0) + 1);
  for (const r of b) {
    const c = counts.get(r);
    if (!c) return false;
    counts.set(r, c - 1);
  }
  for (const c of counts.values()) {
    if (c !== 0) return false;
  }
  return true;
}
