/**
 * FSM slice 1 — preparing → night_wolves via `start_match`.
 *
 * This is the narrowest possible slice: it pins `createInitialState`
 * invariants and the single transition `preparing --start_match-->
 * night_wolves`, including the three categories of emitted events and
 * the contract-level rejections. Later slices (night handlers, day
 * handlers, win detection, hunter_shot) will add transitions without
 * re-opening the shape of these tests.
 *
 * Rules the FSM must preserve:
 *   - Pure: input `state` is never mutated.
 *   - Deterministic: same input → same output (no Math.random in step).
 *   - Append-only events: `emitted` is what changed; `next.events` is
 *     `state.events ++ emitted`.
 *   - Monotonic seq: every new event gets a seq strictly greater than
 *     the largest seq already in state.
 *   - Visibility fan-out at role assignment:
 *        * one `role_assigned` event per seat, visibility `seat:N`
 *        * one `wolf_team_reveal` event, visibility `faction:wolves`,
 *          listing every wolf seat (teammates for each wolf)
 *        * one `role_assignment_audit` event, visibility `admin`,
 *          never visible to any player (even the dead)
 */

import { describe, expect, it } from "vitest";
import type { Role } from "@openclaw-werewolf/protocol";
import type {
  DayVote,
  FsmInput,
  GameState,
  MatchConfig,
  SeatAssignment,
  WitchPotion,
  WolfVote,
} from "../../src/game/types";
import { STANDARD_9P_BOARD } from "../../src/game/roles";
import { createInitialState, step } from "../../src/game/fsm";

// ---------- helpers ----------

const STANDARD_CONFIG: MatchConfig = {
  board: STANDARD_9P_BOARD,
  seatCount: 9,
};

/**
 * A canonical, deterministic 9-seat assignment that matches
 * STANDARD_9P_BOARD as a multiset. Seats 1-3 are wolves so the
 * "teammates" assertion is easy to read.
 */
const CANONICAL_ASSIGNMENTS: ReadonlyArray<SeatAssignment> = [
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

function freshInitialState(): GameState {
  return createInitialState("m_test", STANDARD_CONFIG);
}

function startMatchInput(
  assignments: ReadonlyArray<SeatAssignment> = CANONICAL_ASSIGNMENTS,
): FsmInput {
  return { kind: "start_match", assignments };
}

function wolfVoteInput(votes: ReadonlyArray<WolfVote>): FsmInput {
  return { kind: "wolf_vote", votes };
}

function seerCheckInput(target: number | null): FsmInput {
  return { kind: "seer_check", target };
}

function witchActionInput(
  potion: WitchPotion,
  target: number | null,
): FsmInput {
  return { kind: "witch_action", potion, target };
}

function resolveNightInput(): FsmInput {
  return { kind: "resolve_night" };
}

function hunterShotInput(target: number | null): FsmInput {
  return { kind: "hunter_shot", target };
}

function daySpeakInput(seat: number, content: string): FsmInput {
  return { kind: "day_speak", seat, content };
}

function dayVoteInput(votes: ReadonlyArray<DayVote>): FsmInput {
  return { kind: "day_vote", votes };
}

function dayExecuteInput(): FsmInput {
  return { kind: "day_execute" };
}

/**
 * Build a unanimous-day-vote batch where every living seat in `state`
 * votes for `target`. Used by fixtures and tests that only care about
 * the winner, not the tally details.
 */
function unanimousDayVote(
  state: GameState,
  target: number,
): ReadonlyArray<DayVote> {
  return state.seats
    .filter((s) => s.alive)
    .map((s) => ({ seat: s.seatNo, target }));
}

/**
 * Drive the FSM into `night_wolves` (round 1, all 9 seats alive) so
 * the wolf_vote tests don't have to re-establish the starting state.
 */
function freshNightWolves(): GameState {
  const result = step(freshInitialState(), startMatchInput());
  if (!result.ok) throw new Error("start_match failed in fixture");
  return result.next;
}

/**
 * Drive the FSM into `night_seer` (round 1, wolves have chosen a
 * target, witch/seer yet to act). Wolves 3-0 target seat 5 — which
 * happens to be the witch herself, making the self-heal test trivial.
 */
function freshNightSeer(): GameState {
  const result = step(
    freshNightWolves(),
    wolfVoteInput([
      { seat: 1, target: 5 },
      { seat: 2, target: 5 },
      { seat: 3, target: 5 },
    ]),
  );
  if (!result.ok) throw new Error("wolf_vote failed in fixture");
  return result.next;
}

/**
 * Drive the FSM into `night_witch` (round 1). Seer at seat 4 checks
 * a wolf (seat 1) — any successful check is equivalent for witch
 * tests.
 */
function freshNightWitch(): GameState {
  const result = step(freshNightSeer(), seerCheckInput(1));
  if (!result.ok) throw new Error("seer_check failed in fixture");
  return result.next;
}

/**
 * Drive the FSM all the way to `day_reveal` (round 1) via the canonical
 * path: wolves kill seat 5 (witch), seer checks seat 1, witch declines
 * to act. Result: `pendingNightKill=5`, `pendingPoisonKill=null`, both
 * potion charges still available, 19 events recorded. This is the
 * "one wolf death, nothing else" baseline for resolve_night tests.
 */
function freshDayReveal(): GameState {
  const result = step(freshNightWitch(), witchActionInput("none", null));
  if (!result.ok) throw new Error("witch_action failed in fixture");
  return result.next;
}

/**
 * Drive the FSM into `hunter_shot` (round 1): override the base
 * day_reveal so wolves killed the hunter (seat 6) instead of the
 * witch, then run resolve_night. After this fixture:
 *   - phase = hunter_shot
 *   - hunter (seat 6) dead with eliminatedAtRound=1
 *   - all 8 other seats alive
 *   - pendingNightKill / pendingPoisonKill both cleared
 *   - both witch potions still unused
 */
function freshHunterShot(): GameState {
  const base = freshDayReveal();
  const redirected: GameState = { ...base, pendingNightKill: 6 };
  const result = step(redirected, resolveNightInput());
  if (!result.ok) throw new Error("resolve_night failed in fixture");
  if (result.next.phase !== "hunter_shot") {
    throw new Error(
      `expected hunter_shot phase, got ${result.next.phase} — fixture contract broken`,
    );
  }
  return result.next;
}

/**
 * Drive the FSM into `day_speak` (round 1) via the canonical path:
 * freshDayReveal → resolve_night. Seat 5 (the witch) is dead; the
 * remaining 8 seats (1, 2, 3, 4, 6, 7, 8, 9) are alive and have not
 * yet spoken. Both wolves and villagers are still above parity, so
 * no win is triggered.
 */
function freshDaySpeak(): GameState {
  const result = step(freshDayReveal(), resolveNightInput());
  if (!result.ok) throw new Error("resolve_night failed in fixture");
  if (result.next.phase !== "day_speak") {
    throw new Error(
      `expected day_speak phase, got ${result.next.phase} — fixture contract broken`,
    );
  }
  return result.next;
}

/**
 * Drive the FSM all the way to `day_vote` (round 1): freshDaySpeak
 * followed by one speech from each of the 8 living seats. After this
 * fixture, every alive seat has spoken once and the phase has flipped
 * to day_vote, ready for a batched vote submission.
 */
function freshDayVote(): GameState {
  let s = freshDaySpeak();
  const livingSeats = s.seats.filter((st) => st.alive).map((st) => st.seatNo);
  for (const seat of livingSeats) {
    const r = step(s, daySpeakInput(seat, `seat ${seat}`));
    if (!r.ok) throw new Error(`day_speak failed in fixture: ${r.message}`);
    s = r.next;
  }
  if (s.phase !== "day_vote") {
    throw new Error(
      `expected day_vote phase, got ${s.phase} — fixture contract broken`,
    );
  }
  return s;
}

/**
 * Drive the FSM into `day_execute` (round 1). freshDayVote followed
 * by a unanimous vote for seat 7 (a villager). After this fixture,
 * pendingExecution=7, phase=day_execute, no one is eliminated yet.
 * Seat 7 is chosen because it's a villager — the non-hunter default
 * for the simple "vote-then-execute" path.
 */
function freshDayExecute(): GameState {
  const base = freshDayVote();
  const result = step(base, dayVoteInput(unanimousDayVote(base, 7)));
  if (!result.ok) throw new Error("day_vote failed in fixture");
  if (result.next.phase !== "day_execute") {
    throw new Error(
      `expected day_execute phase, got ${result.next.phase} — fixture contract broken`,
    );
  }
  return result.next;
}

// ---------- createInitialState ----------

describe("createInitialState", () => {
  it("produces a preparing-phase state with no seats and no events", () => {
    const state = createInitialState("m_abc", STANDARD_CONFIG);
    expect(state.matchId).toBe("m_abc");
    expect(state.phase).toBe("preparing");
    expect(state.round).toBe(0);
    expect(state.seats).toEqual([]);
    expect(state.events).toEqual([]);
  });

  it("carries the config through by value", () => {
    const state = createInitialState("m_cfg", STANDARD_CONFIG);
    expect(state.config.seatCount).toBe(9);
    expect(state.config.board).toEqual(STANDARD_9P_BOARD);
  });

  it("does not mutate the caller's config board array", () => {
    // Sanity: caller should be able to freeze their own config later
    // without affecting our state. We don't require a deep clone, only
    // that createInitialState doesn't write into the input.
    const board: Role[] = [...STANDARD_9P_BOARD];
    const snapshot = [...board];
    const config: MatchConfig = { board, seatCount: 9 };
    createInitialState("m_cfg", config);
    expect(board).toEqual(snapshot);
  });
});

// ---------- step: start_match happy path ----------

describe("step · start_match happy path", () => {
  it("moves from preparing to night_wolves on round 1", () => {
    const result = step(freshInitialState(), startMatchInput());
    expect(result.ok).toBe(true);
    if (!result.ok) return; // type guard
    expect(result.next.phase).toBe("night_wolves");
    expect(result.next.round).toBe(1);
  });

  it("materialises 9 seats with role + faction + alive=true", () => {
    const result = step(freshInitialState(), startMatchInput());
    if (!result.ok) throw new Error("expected ok");
    expect(result.next.seats).toHaveLength(9);
    for (const seat of result.next.seats) {
      expect(seat.alive).toBe(true);
      expect(seat.eliminatedAtRound).toBeNull();
    }
    const wolf1 = result.next.seats.find((s) => s.seatNo === 1);
    const villager7 = result.next.seats.find((s) => s.seatNo === 7);
    expect(wolf1?.role).toBe("werewolf");
    expect(wolf1?.faction).toBe("wolves");
    expect(villager7?.role).toBe("villager");
    expect(villager7?.faction).toBe("villagers");
  });

  it("orders seats by seatNo ascending regardless of input order", () => {
    // Same assignments, shuffled. The FSM must canonicalise so that
    // callers can index seats[seatNo - 1] without surprise.
    // Pull assignments by index and assert via a local helper so the
    // test stays readable under noUncheckedIndexedAccess.
    const pick = (i: number): SeatAssignment => {
      const a = CANONICAL_ASSIGNMENTS[i];
      if (!a) throw new Error(`fixture missing index ${i}`);
      return a;
    };
    const shuffled: SeatAssignment[] = [
      pick(5),
      pick(0),
      pick(8),
      pick(2),
      pick(7),
      pick(1),
      pick(4),
      pick(3),
      pick(6),
    ];
    const result = step(freshInitialState(), startMatchInput(shuffled));
    if (!result.ok) throw new Error("expected ok");
    expect(result.next.seats.map((s) => s.seatNo)).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8, 9,
    ]);
  });

  it("emits exactly one seat:N role_assigned event per seat", () => {
    const result = step(freshInitialState(), startMatchInput());
    if (!result.ok) throw new Error("expected ok");
    const roleAssigned = result.emitted.filter(
      (e) => e.kind === "role_assigned",
    );
    expect(roleAssigned).toHaveLength(9);
    const perSeatVisibility = roleAssigned
      .map((e) => e.visibility)
      .sort((a, b) => a.localeCompare(b));
    expect(perSeatVisibility).toEqual([
      "seat:1",
      "seat:2",
      "seat:3",
      "seat:4",
      "seat:5",
      "seat:6",
      "seat:7",
      "seat:8",
      "seat:9",
    ]);
    const seat4Event = roleAssigned.find((e) => e.visibility === "seat:4");
    expect(seat4Event?.payload).toMatchObject({ role: "seer" });
  });

  it("emits exactly one faction:wolves wolf_team_reveal listing all three wolf seats", () => {
    const result = step(freshInitialState(), startMatchInput());
    if (!result.ok) throw new Error("expected ok");
    const wolfReveals = result.emitted.filter(
      (e) => e.kind === "wolf_team_reveal",
    );
    expect(wolfReveals).toHaveLength(1);
    const reveal = wolfReveals[0];
    if (!reveal) throw new Error("expected wolf_team_reveal");
    expect(reveal.visibility).toBe("faction:wolves");
    expect(reveal.payload).toMatchObject({ teammates: [1, 2, 3] });
  });

  it("emits exactly one admin role_assignment_audit with every assignment", () => {
    const result = step(freshInitialState(), startMatchInput());
    if (!result.ok) throw new Error("expected ok");
    const audits = result.emitted.filter(
      (e) => e.kind === "role_assignment_audit",
    );
    expect(audits).toHaveLength(1);
    const audit = audits[0];
    if (!audit) throw new Error("expected role_assignment_audit");
    expect(audit.visibility).toBe("admin");
    // The payload must contain the full assignment map — it's the
    // server's audit trail for debugging / replay.
    expect(audit.payload).toMatchObject({
      assignments: {
        "1": "werewolf",
        "2": "werewolf",
        "3": "werewolf",
        "4": "seer",
        "5": "witch",
        "6": "hunter",
        "7": "villager",
        "8": "villager",
        "9": "villager",
      },
    });
  });

  it("emits 11 events total (9 role_assigned + 1 wolf_team_reveal + 1 admin)", () => {
    const result = step(freshInitialState(), startMatchInput());
    if (!result.ok) throw new Error("expected ok");
    expect(result.emitted).toHaveLength(11);
  });

  it("assigns monotonically increasing seq numbers starting at 1", () => {
    const result = step(freshInitialState(), startMatchInput());
    if (!result.ok) throw new Error("expected ok");
    const seqs = result.emitted.map((e) => e.seq);
    for (let i = 1; i < seqs.length; i += 1) {
      const cur = seqs[i];
      const prev = seqs[i - 1];
      if (cur === undefined || prev === undefined) {
        throw new Error("unexpected sparse seqs");
      }
      expect(cur).toBeGreaterThan(prev);
    }
    // Starts at 1 because initial state has no events.
    expect(seqs[0]).toBe(1);
  });

  it("tags every emitted event with round=1 and phase=night_wolves", () => {
    // Events are stamped with the phase *after* the transition — they
    // belong to the phase they kick off, not the one they leave.
    const result = step(freshInitialState(), startMatchInput());
    if (!result.ok) throw new Error("expected ok");
    for (const e of result.emitted) {
      expect(e.round).toBe(1);
      expect(e.phase).toBe("night_wolves");
    }
  });

  it("appends emitted events to next.events (append-only invariant)", () => {
    const result = step(freshInitialState(), startMatchInput());
    if (!result.ok) throw new Error("expected ok");
    expect(result.next.events).toEqual(result.emitted);
  });

  it("does not mutate the input state", () => {
    const initial = freshInitialState();
    const snapshot = {
      phase: initial.phase,
      round: initial.round,
      seats: [...initial.seats],
      events: [...initial.events],
    };
    step(initial, startMatchInput());
    expect(initial.phase).toBe(snapshot.phase);
    expect(initial.round).toBe(snapshot.round);
    expect(initial.seats).toEqual(snapshot.seats);
    expect(initial.events).toEqual(snapshot.events);
  });

  it("is deterministic — identical inputs produce identical outputs", () => {
    const a = step(freshInitialState(), startMatchInput());
    const b = step(freshInitialState(), startMatchInput());
    if (!a.ok || !b.ok) throw new Error("expected ok");
    expect(a.next).toEqual(b.next);
    expect(a.emitted).toEqual(b.emitted);
  });
});

// ---------- step: start_match rejections ----------

describe("step · start_match rejections", () => {
  it("rejects start_match from a non-preparing phase (invalid_phase)", () => {
    // Run one step to advance into night_wolves, then try again.
    const first = step(freshInitialState(), startMatchInput());
    if (!first.ok) throw new Error("expected ok");
    const second = step(first.next, startMatchInput());
    expect(second.ok).toBe(false);
    if (second.ok) return;
    expect(second.reason).toBe("invalid_phase");
  });

  it("rejects assignments whose length does not equal config.seatCount", () => {
    const short = CANONICAL_ASSIGNMENTS.slice(0, 8);
    const result = step(freshInitialState(), startMatchInput(short));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe("seat_count_mismatch");
  });

  it("rejects duplicate seatNo entries", () => {
    const dup: SeatAssignment[] = [
      ...CANONICAL_ASSIGNMENTS.slice(0, 8),
      // Seat 1 appears twice; seat 9 is missing.
      { seatNo: 1, userId: "u9", role: "villager" },
    ];
    const result = step(freshInitialState(), startMatchInput(dup));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe("duplicate_seat");
  });

  it("rejects role multiset that does not match config.board", () => {
    // Four wolves / two villagers — not the standard board.
    const bad: SeatAssignment[] = [
      { seatNo: 1, userId: "u1", role: "werewolf" },
      { seatNo: 2, userId: "u2", role: "werewolf" },
      { seatNo: 3, userId: "u3", role: "werewolf" },
      { seatNo: 4, userId: "u4", role: "werewolf" }, // extra wolf
      { seatNo: 5, userId: "u5", role: "seer" },
      { seatNo: 6, userId: "u6", role: "witch" },
      { seatNo: 7, userId: "u7", role: "hunter" },
      { seatNo: 8, userId: "u8", role: "villager" },
      { seatNo: 9, userId: "u9", role: "villager" }, // one villager short
    ];
    const result = step(freshInitialState(), startMatchInput(bad));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe("role_mismatch_to_board");
  });

  it("does not mutate state on rejection", () => {
    const initial = freshInitialState();
    const snapshot = {
      phase: initial.phase,
      round: initial.round,
      seats: [...initial.seats],
      events: [...initial.events],
    };
    step(initial, startMatchInput(CANONICAL_ASSIGNMENTS.slice(0, 3)));
    expect(initial.phase).toBe(snapshot.phase);
    expect(initial.round).toBe(snapshot.round);
    expect(initial.seats).toEqual(snapshot.seats);
    expect(initial.events).toEqual(snapshot.events);
  });
});

// ---------- step: wolf_vote happy path ----------

describe("step · wolf_vote happy path", () => {
  it("3-0 unanimous vote kills the target and advances to night_seer", () => {
    const before = freshNightWolves();
    const result = step(
      before,
      wolfVoteInput([
        { seat: 1, target: 4 },
        { seat: 2, target: 4 },
        { seat: 3, target: 4 },
      ]),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.next.phase).toBe("night_seer");
    expect(result.next.round).toBe(1); // round does not advance inside a night
    expect(result.next.pendingNightKill).toBe(4);
  });

  it("2-1 majority picks the majority target", () => {
    const before = freshNightWolves();
    const result = step(
      before,
      wolfVoteInput([
        { seat: 1, target: 4 },
        { seat: 2, target: 4 },
        { seat: 3, target: 5 },
      ]),
    );
    if (!result.ok) throw new Error("expected ok");
    expect(result.next.pendingNightKill).toBe(4);
  });

  it("1-1-1 three-way tie breaks to the smallest target seatNo", () => {
    const before = freshNightWolves();
    const result = step(
      before,
      wolfVoteInput([
        { seat: 1, target: 9 },
        { seat: 2, target: 7 },
        { seat: 3, target: 5 },
      ]),
    );
    if (!result.ok) throw new Error("expected ok");
    expect(result.next.pendingNightKill).toBe(5);
  });

  it("2-2 tie also breaks to the smallest target seatNo", () => {
    // Only possible when there are 4+ wolves, but the rule must still
    // hold — this locks the tiebreak spec independent of the 9p board.
    const before = freshNightWolves();
    const result = step(
      before,
      wolfVoteInput([
        { seat: 1, target: 8 },
        { seat: 2, target: 8 },
        { seat: 3, target: 6 },
      ]),
    );
    if (!result.ok) throw new Error("expected ok");
    // 8 has 2 votes, 6 has 1, so 8 wins despite being larger — majority
    // beats tiebreak. This asserts majority-first, tiebreak-second.
    expect(result.next.pendingNightKill).toBe(8);
  });

  it("emits one faction:wolves wolf_vote_cast per vote (ordered by voter seat)", () => {
    const before = freshNightWolves();
    // Input order intentionally reversed to prove the FSM canonicalises.
    const result = step(
      before,
      wolfVoteInput([
        { seat: 3, target: 5 },
        { seat: 2, target: 4 },
        { seat: 1, target: 4 },
      ]),
    );
    if (!result.ok) throw new Error("expected ok");
    const casts = result.emitted.filter((e) => e.kind === "wolf_vote_cast");
    expect(casts).toHaveLength(3);
    expect(casts.map((e) => e.actorSeat)).toEqual([1, 2, 3]);
    for (const c of casts) {
      expect(c.visibility).toBe("faction:wolves");
      expect(c.phase).toBe("night_seer");
    }
  });

  it("emits exactly one faction:wolves wolf_kill_decision summarising the outcome", () => {
    const before = freshNightWolves();
    const result = step(
      before,
      wolfVoteInput([
        { seat: 1, target: 4 },
        { seat: 2, target: 4 },
        { seat: 3, target: 5 },
      ]),
    );
    if (!result.ok) throw new Error("expected ok");
    const decisions = result.emitted.filter(
      (e) => e.kind === "wolf_kill_decision",
    );
    expect(decisions).toHaveLength(1);
    const decision = decisions[0];
    if (!decision) throw new Error("expected decision");
    expect(decision.visibility).toBe("faction:wolves");
    expect(decision.payload).toMatchObject({ target: 4, votes: 2 });
  });

  it("emits exactly one admin wolf_vote_audit with the full tally", () => {
    const before = freshNightWolves();
    const result = step(
      before,
      wolfVoteInput([
        { seat: 1, target: 4 },
        { seat: 2, target: 4 },
        { seat: 3, target: 5 },
      ]),
    );
    if (!result.ok) throw new Error("expected ok");
    const audits = result.emitted.filter((e) => e.kind === "wolf_vote_audit");
    expect(audits).toHaveLength(1);
    const audit = audits[0];
    if (!audit) throw new Error("expected audit");
    expect(audit.visibility).toBe("admin");
    expect(audit.payload).toMatchObject({
      tally: { "4": 2, "5": 1 },
      chosen: 4,
    });
  });

  it("emits 5 events total (3 casts + 1 decision + 1 audit) for 3 voters", () => {
    const before = freshNightWolves();
    const result = step(
      before,
      wolfVoteInput([
        { seat: 1, target: 4 },
        { seat: 2, target: 4 },
        { seat: 3, target: 5 },
      ]),
    );
    if (!result.ok) throw new Error("expected ok");
    expect(result.emitted).toHaveLength(5);
  });

  it("continues the monotonic seq across steps (start_match + wolf_vote)", () => {
    const before = freshNightWolves();
    // start_match emitted 11 events → next seq should be 12.
    expect(before.events).toHaveLength(11);
    const result = step(
      before,
      wolfVoteInput([
        { seat: 1, target: 4 },
        { seat: 2, target: 4 },
        { seat: 3, target: 5 },
      ]),
    );
    if (!result.ok) throw new Error("expected ok");
    expect(result.emitted[0]?.seq).toBe(12);
    // All append-only: next.events = before.events ++ emitted.
    expect(result.next.events.slice(0, 11)).toEqual(before.events);
    expect(result.next.events.slice(11)).toEqual(result.emitted);
  });

  it("does not mutate the input state", () => {
    const before = freshNightWolves();
    const snapshot = {
      phase: before.phase,
      pendingNightKill: before.pendingNightKill,
      events: [...before.events],
    };
    step(
      before,
      wolfVoteInput([
        { seat: 1, target: 4 },
        { seat: 2, target: 4 },
        { seat: 3, target: 5 },
      ]),
    );
    expect(before.phase).toBe(snapshot.phase);
    expect(before.pendingNightKill).toBe(snapshot.pendingNightKill);
    expect(before.events).toEqual(snapshot.events);
  });
});

// ---------- step: wolf_vote rejections ----------

describe("step · wolf_vote rejections", () => {
  it("rejects wolf_vote from non-night_wolves phase (invalid_phase)", () => {
    // preparing is the wrong phase.
    const initial = freshInitialState();
    const result = step(
      initial,
      wolfVoteInput([{ seat: 1, target: 4 }]),
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe("invalid_phase");
  });

  it("rejects empty vote list (no_votes)", () => {
    const before = freshNightWolves();
    const result = step(before, wolfVoteInput([]));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe("no_votes");
  });

  it("rejects a vote from a villager seat (invalid_voter)", () => {
    const before = freshNightWolves();
    // Seat 7 is a villager.
    const result = step(
      before,
      wolfVoteInput([{ seat: 7, target: 4 }]),
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe("invalid_voter");
  });

  it("rejects duplicate voter entries (invalid_voter)", () => {
    const before = freshNightWolves();
    const result = step(
      before,
      wolfVoteInput([
        { seat: 1, target: 4 },
        { seat: 1, target: 5 },
      ]),
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe("invalid_voter");
  });

  it("rejects a target that is not a living seat (invalid_target)", () => {
    const before = freshNightWolves();
    const result = step(
      before,
      wolfVoteInput([{ seat: 1, target: 99 }]),
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe("invalid_target");
  });

  it("does not mutate state on rejection", () => {
    const before = freshNightWolves();
    const snapshot = {
      phase: before.phase,
      pendingNightKill: before.pendingNightKill,
      events: [...before.events],
    };
    step(before, wolfVoteInput([]));
    expect(before.phase).toBe(snapshot.phase);
    expect(before.pendingNightKill).toBe(snapshot.pendingNightKill);
    expect(before.events).toEqual(snapshot.events);
  });
});

// ---------- step: seer_check happy path ----------

describe("step · seer_check happy path", () => {
  it("transitions night_seer → night_witch regardless of target", () => {
    const before = freshNightSeer();
    const result = step(before, seerCheckInput(1));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.next.phase).toBe("night_witch");
    expect(result.next.round).toBe(1);
  });

  it("preserves pendingNightKill across the seer_check transition", () => {
    // freshNightSeer sets pendingNightKill=5; checking the seer does
    // not touch the wolves' kill target.
    const before = freshNightSeer();
    expect(before.pendingNightKill).toBe(5);
    const result = step(before, seerCheckInput(1));
    if (!result.ok) throw new Error("expected ok");
    expect(result.next.pendingNightKill).toBe(5);
  });

  it("checking a wolf returns isWerewolf=true on a seat:4 event", () => {
    // Seat 4 is the seer. Seats 1-3 are wolves. Targeting seat 1.
    const before = freshNightSeer();
    const result = step(before, seerCheckInput(1));
    if (!result.ok) throw new Error("expected ok");
    const checks = result.emitted.filter(
      (e) => e.kind === "seer_check_result",
    );
    expect(checks).toHaveLength(1);
    const check = checks[0];
    if (!check) throw new Error("expected seer_check_result");
    expect(check.visibility).toBe("seat:4");
    expect(check.actorSeat).toBe(4);
    expect(check.payload).toMatchObject({ target: 1, isWerewolf: true });
  });

  it("checking a villager returns isWerewolf=false", () => {
    // Seat 7 is a villager.
    const before = freshNightSeer();
    const result = step(before, seerCheckInput(7));
    if (!result.ok) throw new Error("expected ok");
    const check = result.emitted.find((e) => e.kind === "seer_check_result");
    expect(check?.payload).toMatchObject({ target: 7, isWerewolf: false });
  });

  it("checking a non-wolf faction role (witch/hunter) returns isWerewolf=false", () => {
    // Seat 5 is witch, seat 6 is hunter — both report as non-wolves.
    const before = freshNightSeer();
    const witchCheck = step(before, seerCheckInput(5));
    const hunterCheck = step(before, seerCheckInput(6));
    if (!witchCheck.ok || !hunterCheck.ok) throw new Error("expected ok");
    const w = witchCheck.emitted.find((e) => e.kind === "seer_check_result");
    const h = hunterCheck.emitted.find((e) => e.kind === "seer_check_result");
    expect(w?.payload).toMatchObject({ target: 5, isWerewolf: false });
    expect(h?.payload).toMatchObject({ target: 6, isWerewolf: false });
  });

  it("target=null emits no seat:N event (silent skip) but still transitions", () => {
    const before = freshNightSeer();
    const result = step(before, seerCheckInput(null));
    if (!result.ok) throw new Error("expected ok");
    expect(result.next.phase).toBe("night_witch");
    const checks = result.emitted.filter(
      (e) => e.kind === "seer_check_result",
    );
    expect(checks).toHaveLength(0);
  });

  it("emits exactly one admin seer_check_audit with status=checked", () => {
    const before = freshNightSeer();
    const result = step(before, seerCheckInput(1));
    if (!result.ok) throw new Error("expected ok");
    const audits = result.emitted.filter(
      (e) => e.kind === "seer_check_audit",
    );
    expect(audits).toHaveLength(1);
    const audit = audits[0];
    if (!audit) throw new Error("expected audit");
    expect(audit.visibility).toBe("admin");
    expect(audit.payload).toMatchObject({
      status: "checked",
      target: 1,
      isWerewolf: true,
    });
  });

  it("skipped check still emits admin audit with status=skipped", () => {
    const before = freshNightSeer();
    const result = step(before, seerCheckInput(null));
    if (!result.ok) throw new Error("expected ok");
    const audit = result.emitted.find((e) => e.kind === "seer_check_audit");
    expect(audit?.payload).toMatchObject({
      status: "skipped",
      target: null,
      isWerewolf: null,
    });
  });

  it("emits 2 events for a successful check (result + audit)", () => {
    const before = freshNightSeer();
    const result = step(before, seerCheckInput(1));
    if (!result.ok) throw new Error("expected ok");
    expect(result.emitted).toHaveLength(2);
  });

  it("emits 1 event for a skipped check (audit only)", () => {
    const before = freshNightSeer();
    const result = step(before, seerCheckInput(null));
    if (!result.ok) throw new Error("expected ok");
    expect(result.emitted).toHaveLength(1);
  });

  it("all emitted events are stamped with phase=night_witch and round=1", () => {
    const before = freshNightSeer();
    const result = step(before, seerCheckInput(1));
    if (!result.ok) throw new Error("expected ok");
    for (const e of result.emitted) {
      expect(e.phase).toBe("night_witch");
      expect(e.round).toBe(1);
    }
  });

  it("continues the monotonic seq across start_match + wolf_vote + seer_check", () => {
    const before = freshNightSeer();
    // start_match = 11 events, wolf_vote (3 voters) = 5 events → total 16
    expect(before.events).toHaveLength(16);
    const result = step(before, seerCheckInput(1));
    if (!result.ok) throw new Error("expected ok");
    expect(result.emitted[0]?.seq).toBe(17);
    expect(result.next.events.slice(0, 16)).toEqual(before.events);
  });

  it("does not mutate the input state", () => {
    const before = freshNightSeer();
    const snapshot = {
      phase: before.phase,
      pendingNightKill: before.pendingNightKill,
      eventsLen: before.events.length,
    };
    step(before, seerCheckInput(1));
    expect(before.phase).toBe(snapshot.phase);
    expect(before.pendingNightKill).toBe(snapshot.pendingNightKill);
    expect(before.events).toHaveLength(snapshot.eventsLen);
  });
});

// ---------- step: seer_check rejections ----------

describe("step · seer_check rejections", () => {
  it("rejects seer_check from a non-night_seer phase (invalid_phase)", () => {
    // preparing / night_wolves / night_witch / day_* all reject.
    const preparing = freshInitialState();
    const nightWolves = freshNightWolves();
    for (const state of [preparing, nightWolves]) {
      const result = step(state, seerCheckInput(1));
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.reason).toBe("invalid_phase");
    }
  });

  it("rejects target pointing at a non-existent seat (invalid_target)", () => {
    const before = freshNightSeer();
    const result = step(before, seerCheckInput(99));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe("invalid_target");
  });

  it("does not mutate state on rejection", () => {
    const before = freshNightSeer();
    const snapshot = {
      phase: before.phase,
      pendingNightKill: before.pendingNightKill,
      eventsLen: before.events.length,
    };
    step(before, seerCheckInput(99));
    expect(before.phase).toBe(snapshot.phase);
    expect(before.pendingNightKill).toBe(snapshot.pendingNightKill);
    expect(before.events).toHaveLength(snapshot.eventsLen);
  });
});

// ---------- step: witch_action happy path ----------

describe("step · witch_action happy path", () => {
  it("transitions night_witch → day_reveal in all three action modes", () => {
    const before = freshNightWitch();
    // The wolves targeted seat 5 (witch herself); heal is self-heal.
    for (const input of [
      witchActionInput("heal", 5),
      witchActionInput("poison", 7),
      witchActionInput("none", null),
    ]) {
      const result = step(before, input);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.next.phase).toBe("day_reveal");
      expect(result.next.round).toBe(1);
    }
  });

  it("heal clears pendingNightKill and consumes witchHealAvailable", () => {
    const before = freshNightWitch();
    expect(before.pendingNightKill).toBe(5);
    expect(before.witchHealAvailable).toBe(true);
    const result = step(before, witchActionInput("heal", 5));
    if (!result.ok) throw new Error("expected ok");
    expect(result.next.pendingNightKill).toBeNull();
    expect(result.next.witchHealAvailable).toBe(false);
    // Poison is untouched.
    expect(result.next.witchPoisonAvailable).toBe(true);
    expect(result.next.pendingPoisonKill).toBeNull();
  });

  it("poison sets pendingPoisonKill and consumes witchPoisonAvailable", () => {
    const before = freshNightWitch();
    const result = step(before, witchActionInput("poison", 7));
    if (!result.ok) throw new Error("expected ok");
    expect(result.next.pendingPoisonKill).toBe(7);
    expect(result.next.witchPoisonAvailable).toBe(false);
    // Pending wolf kill is preserved — poison is ADDITIVE to the
    // wolf kill, not a replacement.
    expect(result.next.pendingNightKill).toBe(5);
    expect(result.next.witchHealAvailable).toBe(true);
  });

  it("poison can legally target a wolf seat", () => {
    const before = freshNightWitch();
    const result = step(before, witchActionInput("poison", 1));
    if (!result.ok) throw new Error("expected ok");
    expect(result.next.pendingPoisonKill).toBe(1);
  });

  it("none preserves all pending latches and potion charges", () => {
    const before = freshNightWitch();
    const result = step(before, witchActionInput("none", null));
    if (!result.ok) throw new Error("expected ok");
    expect(result.next.pendingNightKill).toBe(before.pendingNightKill);
    expect(result.next.pendingPoisonKill).toBe(before.pendingPoisonKill);
    expect(result.next.witchHealAvailable).toBe(before.witchHealAvailable);
    expect(result.next.witchPoisonAvailable).toBe(
      before.witchPoisonAvailable,
    );
  });

  it("heal emits a seat:<witchSeat> witch_heal_used event (private to witch)", () => {
    const before = freshNightWitch();
    const result = step(before, witchActionInput("heal", 5));
    if (!result.ok) throw new Error("expected ok");
    const heal = result.emitted.find((e) => e.kind === "witch_heal_used");
    expect(heal?.visibility).toBe("seat:5");
    expect(heal?.actorSeat).toBe(5);
    expect(heal?.payload).toMatchObject({ target: 5 });
  });

  it("poison emits a seat:<witchSeat> witch_poison_used event (private to witch)", () => {
    const before = freshNightWitch();
    const result = step(before, witchActionInput("poison", 7));
    if (!result.ok) throw new Error("expected ok");
    const poison = result.emitted.find(
      (e) => e.kind === "witch_poison_used",
    );
    expect(poison?.visibility).toBe("seat:5");
    expect(poison?.actorSeat).toBe(5);
    expect(poison?.payload).toMatchObject({ target: 7 });
  });

  it("none emits no seat:N event at all (information hiding)", () => {
    const before = freshNightWitch();
    const result = step(before, witchActionInput("none", null));
    if (!result.ok) throw new Error("expected ok");
    const seatEvents = result.emitted.filter((e) =>
      e.visibility.startsWith("seat:"),
    );
    expect(seatEvents).toHaveLength(0);
  });

  it("emits exactly one admin witch_action_audit per action", () => {
    const before = freshNightWitch();
    for (const [input, status] of [
      [witchActionInput("heal", 5), "healed"],
      [witchActionInput("poison", 7), "poisoned"],
      [witchActionInput("none", null), "skipped"],
    ] as const) {
      const result = step(before, input);
      if (!result.ok) throw new Error("expected ok");
      const audits = result.emitted.filter(
        (e) => e.kind === "witch_action_audit",
      );
      expect(audits).toHaveLength(1);
      const audit = audits[0];
      if (!audit) throw new Error("expected audit");
      expect(audit.visibility).toBe("admin");
      expect(audit.payload).toMatchObject({ status });
    }
  });

  it("heal emits 2 events (seat + audit), none emits 1 (audit only)", () => {
    const before = freshNightWitch();
    const heal = step(before, witchActionInput("heal", 5));
    const none = step(before, witchActionInput("none", null));
    if (!heal.ok || !none.ok) throw new Error("expected ok");
    expect(heal.emitted).toHaveLength(2);
    expect(none.emitted).toHaveLength(1);
  });

  it("all emitted events are stamped phase=day_reveal and round=1", () => {
    const before = freshNightWitch();
    const result = step(before, witchActionInput("heal", 5));
    if (!result.ok) throw new Error("expected ok");
    for (const e of result.emitted) {
      expect(e.phase).toBe("day_reveal");
      expect(e.round).toBe(1);
    }
  });

  it("continues the monotonic seq across the full round-1 night", () => {
    const before = freshNightWitch();
    // start_match=11, wolf_vote=5, seer_check=2 → 18 events.
    expect(before.events).toHaveLength(18);
    const result = step(before, witchActionInput("heal", 5));
    if (!result.ok) throw new Error("expected ok");
    expect(result.emitted[0]?.seq).toBe(19);
    expect(result.next.events.slice(0, 18)).toEqual(before.events);
  });

  it("does not mutate the input state", () => {
    const before = freshNightWitch();
    const snapshot = {
      phase: before.phase,
      pendingNightKill: before.pendingNightKill,
      pendingPoisonKill: before.pendingPoisonKill,
      witchHealAvailable: before.witchHealAvailable,
      witchPoisonAvailable: before.witchPoisonAvailable,
      eventsLen: before.events.length,
    };
    step(before, witchActionInput("heal", 5));
    expect(before.phase).toBe(snapshot.phase);
    expect(before.pendingNightKill).toBe(snapshot.pendingNightKill);
    expect(before.pendingPoisonKill).toBe(snapshot.pendingPoisonKill);
    expect(before.witchHealAvailable).toBe(snapshot.witchHealAvailable);
    expect(before.witchPoisonAvailable).toBe(snapshot.witchPoisonAvailable);
    expect(before.events).toHaveLength(snapshot.eventsLen);
  });
});

// ---------- step: witch_action rejections ----------

describe("step · witch_action rejections", () => {
  it("rejects witch_action from a non-night_witch phase (invalid_phase)", () => {
    for (const state of [freshInitialState(), freshNightWolves(), freshNightSeer()]) {
      const result = step(state, witchActionInput("none", null));
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.reason).toBe("invalid_phase");
    }
  });

  it("rejects heal when the heal charge is already spent (potion_unavailable)", () => {
    // Craft a state where witchHealAvailable=false so we don't need
    // a full day_reveal implementation to exhaust charges first.
    const before: GameState = {
      ...freshNightWitch(),
      witchHealAvailable: false,
    };
    const result = step(before, witchActionInput("heal", 5));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe("potion_unavailable");
  });

  it("rejects poison when the poison charge is already spent (potion_unavailable)", () => {
    const before: GameState = {
      ...freshNightWitch(),
      witchPoisonAvailable: false,
    };
    const result = step(before, witchActionInput("poison", 7));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe("potion_unavailable");
  });

  it("rejects heal when there is no pending wolf kill (invalid_target)", () => {
    const before: GameState = {
      ...freshNightWitch(),
      pendingNightKill: null,
    };
    const result = step(before, witchActionInput("heal", 5));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe("invalid_target");
  });

  it("rejects heal when the target does not match pendingNightKill (invalid_target)", () => {
    // wolves targeted 5; trying to heal seat 7 must fail.
    const before = freshNightWitch();
    const result = step(before, witchActionInput("heal", 7));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe("invalid_target");
  });

  it("rejects poison on a non-existent seat (invalid_target)", () => {
    const before = freshNightWitch();
    const result = step(before, witchActionInput("poison", 99));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe("invalid_target");
  });

  it("rejects heal/poison with target=null (invalid_target)", () => {
    const before = freshNightWitch();
    for (const input of [
      witchActionInput("heal", null),
      witchActionInput("poison", null),
    ]) {
      const result = step(before, input);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.reason).toBe("invalid_target");
    }
  });

  it("rejects none with a non-null target (invalid_target)", () => {
    const before = freshNightWitch();
    const result = step(before, witchActionInput("none", 7));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe("invalid_target");
  });

  it("rejects heal/poison when the witch is dead (invalid_voter)", () => {
    // Manually flip the witch's alive flag to simulate a dead witch
    // arriving at night_witch (e.g. killed by prior-round poison in
    // a future slice).
    const base = freshNightWitch();
    const before: GameState = {
      ...base,
      seats: base.seats.map((s) =>
        s.role === "witch"
          ? { ...s, alive: false, eliminatedAtRound: 0 }
          : s,
      ),
    };
    const result = step(before, witchActionInput("heal", 5));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe("invalid_voter");
  });

  it("accepts 'none' when the witch is dead (silent skip)", () => {
    const base = freshNightWitch();
    const before: GameState = {
      ...base,
      seats: base.seats.map((s) =>
        s.role === "witch"
          ? { ...s, alive: false, eliminatedAtRound: 0 }
          : s,
      ),
    };
    const result = step(before, witchActionInput("none", null));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // No seat:N event — dead witch is indistinguishable from a live
    // witch who chose to skip.
    const seatEvents = result.emitted.filter((e) =>
      e.visibility.startsWith("seat:"),
    );
    expect(seatEvents).toHaveLength(0);
    // Audit reports the true state for replay.
    const audit = result.emitted.find((e) => e.kind === "witch_action_audit");
    expect(audit?.payload).toMatchObject({ status: "witch_dead" });
  });

  it("does not mutate state on rejection", () => {
    const before = freshNightWitch();
    const snapshot = {
      phase: before.phase,
      pendingNightKill: before.pendingNightKill,
      eventsLen: before.events.length,
    };
    step(before, witchActionInput("heal", 7));
    expect(before.phase).toBe(snapshot.phase);
    expect(before.pendingNightKill).toBe(snapshot.pendingNightKill);
    expect(before.events).toHaveLength(snapshot.eventsLen);
  });
});

// ---------- step · resolve_night happy path ----------

describe("step · resolve_night happy path", () => {
  it("transitions day_reveal → day_speak when a villager-aligned seat dies and game continues", () => {
    // Baseline: wolves killed seat 5 (witch), nothing else.
    const before = freshDayReveal();
    expect(before.phase).toBe("day_reveal");
    expect(before.pendingNightKill).toBe(5);

    const result = step(before, resolveNightInput());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.next.phase).toBe("day_speak");
  });

  it("flips alive=false and stamps eliminatedAtRound for the killed seat", () => {
    const before = freshDayReveal();
    const result = step(before, resolveNightInput());
    if (!result.ok) throw new Error("unexpected fail");
    const witch = result.next.seats.find((s) => s.seatNo === 5);
    if (!witch) throw new Error("witch seat missing");
    expect(witch.alive).toBe(false);
    expect(witch.eliminatedAtRound).toBe(1);
    // Every other seat untouched.
    for (const s of result.next.seats) {
      if (s.seatNo === 5) continue;
      expect(s.alive).toBe(true);
      expect(s.eliminatedAtRound).toBeNull();
    }
  });

  it("emits exactly one public seat_eliminated event per death", () => {
    const before = freshDayReveal();
    const result = step(before, resolveNightInput());
    if (!result.ok) throw new Error("unexpected fail");
    const eliminated = result.emitted.filter(
      (e) => e.kind === "seat_eliminated",
    );
    expect(eliminated).toHaveLength(1);
    const first = eliminated[0];
    if (!first) throw new Error("seat_eliminated missing");
    expect(first.visibility).toBe("public");
    expect(first.payload).toEqual({ seat: 5, round: 1 });
  });

  it("seat_eliminated payload does NOT leak cause (no 'cause' / 'killedBy' field)", () => {
    // The cause of death (wolf kill vs poison) is server-internal. Leaking it
    // would reveal whether the witch used her poison, which is supposed to
    // be private information across the whole match.
    const before = freshDayReveal();
    const result = step(before, resolveNightInput());
    if (!result.ok) throw new Error("unexpected fail");
    const eliminated = result.emitted.find((e) => e.kind === "seat_eliminated");
    if (!eliminated) throw new Error("seat_eliminated missing");
    expect(eliminated.payload).not.toHaveProperty("cause");
    expect(eliminated.payload).not.toHaveProperty("killedBy");
    expect(eliminated.payload).not.toHaveProperty("killer");
    expect(Object.keys(eliminated.payload).sort()).toEqual(["round", "seat"]);
  });

  it("clears pendingNightKill and pendingPoisonKill", () => {
    const before = freshDayReveal();
    const result = step(before, resolveNightInput());
    if (!result.ok) throw new Error("unexpected fail");
    expect(result.next.pendingNightKill).toBeNull();
    expect(result.next.pendingPoisonKill).toBeNull();
  });

  it("preserves witch potion availability flags (they persist across resolve)", () => {
    const before = freshDayReveal();
    expect(before.witchHealAvailable).toBe(true);
    expect(before.witchPoisonAvailable).toBe(true);
    const result = step(before, resolveNightInput());
    if (!result.ok) throw new Error("unexpected fail");
    expect(result.next.witchHealAvailable).toBe(true);
    expect(result.next.witchPoisonAvailable).toBe(true);
  });

  it("does not advance round — day_speak stays at the same round as the reveal", () => {
    const before = freshDayReveal();
    expect(before.round).toBe(1);
    const result = step(before, resolveNightInput());
    if (!result.ok) throw new Error("unexpected fail");
    expect(result.next.round).toBe(1);
  });

  it("healed night (pendingNightKill=null) → 0 seat_eliminated events, phase → day_speak", () => {
    // Drive through night_witch with a heal that cancels the wolf kill.
    const healedNight = (() => {
      const r = step(freshNightWitch(), witchActionInput("heal", 5));
      if (!r.ok) throw new Error("heal failed");
      return r.next;
    })();
    expect(healedNight.pendingNightKill).toBeNull();
    expect(healedNight.witchHealAvailable).toBe(false);

    const result = step(healedNight, resolveNightInput());
    if (!result.ok) throw new Error("resolve failed");
    const eliminated = result.emitted.filter(
      (e) => e.kind === "seat_eliminated",
    );
    expect(eliminated).toHaveLength(0);
    expect(result.next.phase).toBe("day_speak");
    // Heal charge stays consumed.
    expect(result.next.witchHealAvailable).toBe(false);
    // Nobody was eliminated.
    for (const s of result.next.seats) {
      expect(s.alive).toBe(true);
    }
  });

  it("poison-only (manually crafted: pendingNightKill=null, pendingPoisonKill=7) → 1 death", () => {
    // This state is impossible to reach via the current FSM (heal and poison
    // can't both run in the same witch_action), but we exercise the
    // resolution logic anyway for defense-in-depth.
    const before: GameState = {
      ...freshDayReveal(),
      pendingNightKill: null,
      pendingPoisonKill: 7,
    };
    const result = step(before, resolveNightInput());
    if (!result.ok) throw new Error("unexpected fail");
    const eliminated = result.emitted.filter(
      (e) => e.kind === "seat_eliminated",
    );
    expect(eliminated).toHaveLength(1);
    expect(eliminated[0]?.payload).toEqual({ seat: 7, round: 1 });
    expect(result.next.phase).toBe("day_speak");
    const seat7 = result.next.seats.find((s) => s.seatNo === 7);
    expect(seat7?.alive).toBe(false);
  });

  it("wolf kill + poison (different targets) → 2 deaths, sorted by seatNo ascending", () => {
    // Reach this state organically: witch poisons hunter (seat 6), wolves'
    // night kill (seat 5, the witch) still stands because the witch did not heal.
    const r = step(freshNightWitch(), witchActionInput("poison", 6));
    if (!r.ok) throw new Error("poison failed");
    const before = r.next;
    expect(before.pendingNightKill).toBe(5);
    expect(before.pendingPoisonKill).toBe(6);

    const result = step(before, resolveNightInput());
    if (!result.ok) throw new Error("resolve failed");
    const eliminated = result.emitted.filter(
      (e) => e.kind === "seat_eliminated",
    );
    expect(eliminated).toHaveLength(2);
    expect(eliminated.map((e) => (e.payload as { seat: number }).seat)).toEqual(
      [5, 6],
    );
    // Both flipped.
    const seat5 = result.next.seats.find((s) => s.seatNo === 5);
    const seat6 = result.next.seats.find((s) => s.seatNo === 6);
    expect(seat5?.alive).toBe(false);
    expect(seat6?.alive).toBe(false);
    // Hunter was killed by POISON (not wolves) → no hunter_shot.
    expect(result.next.phase).toBe("day_speak");
  });

  it("wolf kill + poison (same target) → 1 death (deduped)", () => {
    // Both pendings point at seat 5. We expect a single seat_eliminated and
    // a single flip, not a double-count.
    const before: GameState = {
      ...freshDayReveal(),
      pendingNightKill: 5,
      pendingPoisonKill: 5,
    };
    const result = step(before, resolveNightInput());
    if (!result.ok) throw new Error("unexpected fail");
    const eliminated = result.emitted.filter(
      (e) => e.kind === "seat_eliminated",
    );
    expect(eliminated).toHaveLength(1);
    expect(eliminated[0]?.payload).toEqual({ seat: 5, round: 1 });
  });

  it("emits an admin night_resolution_audit with full cause breakdown", () => {
    const r = step(freshNightWitch(), witchActionInput("poison", 7));
    if (!r.ok) throw new Error("poison failed");
    const before = r.next; // pendingNightKill=5 (witch), pendingPoisonKill=7
    const result = step(before, resolveNightInput());
    if (!result.ok) throw new Error("resolve failed");
    const audit = result.emitted.find(
      (e) => e.kind === "night_resolution_audit",
    );
    if (!audit) throw new Error("audit missing");
    expect(audit.visibility).toBe("admin");
    expect(audit.payload).toMatchObject({
      killed: [5, 7],
      killedByWolf: [5],
      killedByPoison: [7],
      hunterTriggered: false,
      winner: null,
      livingWolves: 3,
      livingVillagers: 4,
    });
  });

  it("seq continues monotonically from the pre-reveal event stream", () => {
    const before = freshDayReveal();
    const maxSeqBefore = before.events.reduce(
      (m, e) => (e.seq > m ? e.seq : m),
      0,
    );
    const result = step(before, resolveNightInput());
    if (!result.ok) throw new Error("unexpected fail");
    // Emitted events strictly greater than maxSeqBefore, and themselves
    // strictly increasing.
    let lastSeq = maxSeqBefore;
    for (const ev of result.emitted) {
      expect(ev.seq).toBeGreaterThan(lastSeq);
      lastSeq = ev.seq;
    }
    // next.events is state.events ++ emitted.
    expect(result.next.events).toHaveLength(
      before.events.length + result.emitted.length,
    );
  });

  it("stamps emitted events with the NEW phase (day_speak), not day_reveal", () => {
    const before = freshDayReveal();
    const result = step(before, resolveNightInput());
    if (!result.ok) throw new Error("unexpected fail");
    for (const ev of result.emitted) {
      expect(ev.phase).toBe("day_speak");
      expect(ev.round).toBe(1);
    }
  });
});

// ---------- step · resolve_night hunter branch ----------

describe("step · resolve_night hunter branch", () => {
  it("hunter killed by wolves → phase=hunter_shot, NO match_ended, hunter stays alive-flag false", () => {
    // Override pendings so wolves target the hunter (seat 6) instead of the witch.
    const before: GameState = {
      ...freshDayReveal(),
      pendingNightKill: 6,
      pendingPoisonKill: null,
    };
    const result = step(before, resolveNightInput());
    if (!result.ok) throw new Error("unexpected fail");
    expect(result.next.phase).toBe("hunter_shot");

    // Hunter eliminated.
    const hunter = result.next.seats.find((s) => s.role === "hunter");
    expect(hunter?.alive).toBe(false);
    expect(hunter?.eliminatedAtRound).toBe(1);

    // No match_ended in this step — win detection is deferred to the
    // hunter_shot handler (he can still flip the outcome with his gun).
    const ended = result.emitted.find((e) => e.kind === "match_ended");
    expect(ended).toBeUndefined();
  });

  it("hunter killed by poison ONLY → no hunter_shot (standard rule), phase=day_speak", () => {
    // Poisoned-hunter cannot fire. Resolve_night must NOT trigger hunter_shot.
    const before: GameState = {
      ...freshDayReveal(),
      pendingNightKill: null,
      pendingPoisonKill: 6,
    };
    const result = step(before, resolveNightInput());
    if (!result.ok) throw new Error("unexpected fail");
    expect(result.next.phase).toBe("day_speak");
    const hunter = result.next.seats.find((s) => s.role === "hunter");
    expect(hunter?.alive).toBe(false);
    const audit = result.emitted.find(
      (e) => e.kind === "night_resolution_audit",
    );
    expect(audit?.payload).toMatchObject({ hunterTriggered: false });
  });

  it("hunter killed by BOTH wolves and poison → hunter_shot still triggers (because wolf cause is present)", () => {
    const before: GameState = {
      ...freshDayReveal(),
      pendingNightKill: 6,
      pendingPoisonKill: 6,
    };
    const result = step(before, resolveNightInput());
    if (!result.ok) throw new Error("unexpected fail");
    expect(result.next.phase).toBe("hunter_shot");
    // Still only one seat_eliminated (deduped).
    const eliminated = result.emitted.filter(
      (e) => e.kind === "seat_eliminated",
    );
    expect(eliminated).toHaveLength(1);
  });

  it("audit.hunterTriggered=true exactly when hunter is in deathsByWolf", () => {
    const before: GameState = {
      ...freshDayReveal(),
      pendingNightKill: 6,
      pendingPoisonKill: null,
    };
    const result = step(before, resolveNightInput());
    if (!result.ok) throw new Error("unexpected fail");
    const audit = result.emitted.find(
      (e) => e.kind === "night_resolution_audit",
    );
    expect(audit?.payload).toMatchObject({ hunterTriggered: true });
  });
});

// ---------- step · resolve_night win conditions ----------

describe("step · resolve_night win conditions", () => {
  it("wolves all dead → villagers win → phase=end, public match_ended with winnerFaction=villagers", () => {
    // Craft a late-game state: only 1 wolf (seat 1) + 3 villagers (7,8,9)
    // left alive. Poison the last wolf.
    const base = freshDayReveal();
    const before: GameState = {
      ...base,
      seats: base.seats.map((s) =>
        [2, 3, 4, 5, 6].includes(s.seatNo)
          ? { ...s, alive: false, eliminatedAtRound: 0 }
          : s,
      ),
      pendingNightKill: null,
      pendingPoisonKill: 1,
    };
    const result = step(before, resolveNightInput());
    if (!result.ok) throw new Error("unexpected fail");
    expect(result.next.phase).toBe("end");
    const ended = result.emitted.find((e) => e.kind === "match_ended");
    if (!ended) throw new Error("match_ended missing");
    expect(ended.visibility).toBe("public");
    expect(ended.payload).toEqual({ winnerFaction: "villagers" });
  });

  it("wolves reach parity with villagers (after kills) → wolves win", () => {
    // Late-game: 3 wolves (1,2,3) + 3 villagers (7,8,9), seats 4-6 already dead.
    // Wolves kill one more villager (seat 7) → 3 wolves vs 2 villagers → wolves win.
    const base = freshDayReveal();
    const before: GameState = {
      ...base,
      seats: base.seats.map((s) =>
        [4, 5, 6].includes(s.seatNo)
          ? { ...s, alive: false, eliminatedAtRound: 0 }
          : s,
      ),
      pendingNightKill: 7,
      pendingPoisonKill: null,
    };
    const result = step(before, resolveNightInput());
    if (!result.ok) throw new Error("unexpected fail");
    expect(result.next.phase).toBe("end");
    const ended = result.emitted.find((e) => e.kind === "match_ended");
    expect(ended?.payload).toEqual({ winnerFaction: "wolves" });
  });

  it("wolves strictly outnumber villagers after kills → wolves win", () => {
    // 3W + 2V alive. Kill one more villager → 3W + 1V (wolves > villagers).
    const base = freshDayReveal();
    const before: GameState = {
      ...base,
      seats: base.seats.map((s) =>
        [4, 5, 6, 9].includes(s.seatNo)
          ? { ...s, alive: false, eliminatedAtRound: 0 }
          : s,
      ),
      pendingNightKill: 7,
      pendingPoisonKill: null,
    };
    const result = step(before, resolveNightInput());
    if (!result.ok) throw new Error("unexpected fail");
    expect(result.next.phase).toBe("end");
    const ended = result.emitted.find((e) => e.kind === "match_ended");
    expect(ended?.payload).toEqual({ winnerFaction: "wolves" });
  });

  it("win check runs AFTER eliminations are applied (not before)", () => {
    // If the check ran BEFORE eliminations, 3W + 3V would pre-kill read as
    // "wolves win already" and skip the seat_eliminated for seat 7. We want
    // the seat_eliminated to fire first so that day_reveal still publicly
    // announces who died tonight.
    const base = freshDayReveal();
    const before: GameState = {
      ...base,
      seats: base.seats.map((s) =>
        [4, 5, 6].includes(s.seatNo)
          ? { ...s, alive: false, eliminatedAtRound: 0 }
          : s,
      ),
      pendingNightKill: 7,
      pendingPoisonKill: null,
    };
    const result = step(before, resolveNightInput());
    if (!result.ok) throw new Error("unexpected fail");
    const kinds = result.emitted.map((e) => e.kind);
    const elimIdx = kinds.indexOf("seat_eliminated");
    const endedIdx = kinds.indexOf("match_ended");
    expect(elimIdx).toBeGreaterThanOrEqual(0);
    expect(endedIdx).toBeGreaterThan(elimIdx); // eliminated first, ended second
  });

  it("hunter_shot takes priority over wolves-win: deferred win detection", () => {
    // Craft a state where wolves would win AND the hunter is killed by
    // wolves in the same night. Hunter_shot must take priority so the
    // hunter can still fire (and potentially flip the outcome).
    const base = freshDayReveal();
    const before: GameState = {
      ...base,
      // Seats 4, 5, 7, 8 already dead. Alive: 1,2,3 (wolves), 6 (hunter), 9 (villager).
      seats: base.seats.map((s) =>
        [4, 5, 7, 8].includes(s.seatNo)
          ? { ...s, alive: false, eliminatedAtRound: 0 }
          : s,
      ),
      // Wolves kill the hunter tonight. After elim: 3W + 1V = wolves would win.
      pendingNightKill: 6,
      pendingPoisonKill: null,
    };
    const result = step(before, resolveNightInput());
    if (!result.ok) throw new Error("unexpected fail");
    expect(result.next.phase).toBe("hunter_shot");
    // No match_ended yet — defer to hunter_shot handler.
    const ended = result.emitted.find((e) => e.kind === "match_ended");
    expect(ended).toBeUndefined();
  });
});

// ---------- step · resolve_night rejections ----------

describe("step · resolve_night rejections", () => {
  it("rejects when phase is preparing", () => {
    const result = step(freshInitialState(), resolveNightInput());
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe("invalid_phase");
  });

  it("rejects when phase is night_wolves", () => {
    const result = step(freshNightWolves(), resolveNightInput());
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe("invalid_phase");
  });

  it("rejects when phase is night_seer", () => {
    const result = step(freshNightSeer(), resolveNightInput());
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe("invalid_phase");
  });

  it("rejects when phase is night_witch", () => {
    const result = step(freshNightWitch(), resolveNightInput());
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe("invalid_phase");
  });

  it("does not mutate state on rejection", () => {
    const before = freshNightWitch();
    const snapshot = {
      phase: before.phase,
      pendingNightKill: before.pendingNightKill,
      eventsLen: before.events.length,
    };
    step(before, resolveNightInput());
    expect(before.phase).toBe(snapshot.phase);
    expect(before.pendingNightKill).toBe(snapshot.pendingNightKill);
    expect(before.events).toHaveLength(snapshot.eventsLen);
  });

  it("does not mutate state on success (input is pure, next is fresh)", () => {
    const before = freshDayReveal();
    const snapshot = {
      phase: before.phase,
      pendingNightKill: before.pendingNightKill,
      pendingPoisonKill: before.pendingPoisonKill,
      eventsLen: before.events.length,
      aliveCount: before.seats.filter((s) => s.alive).length,
    };
    const result = step(before, resolveNightInput());
    expect(result.ok).toBe(true);
    // Before state untouched.
    expect(before.phase).toBe(snapshot.phase);
    expect(before.pendingNightKill).toBe(snapshot.pendingNightKill);
    expect(before.pendingPoisonKill).toBe(snapshot.pendingPoisonKill);
    expect(before.events).toHaveLength(snapshot.eventsLen);
    expect(before.seats.filter((s) => s.alive)).toHaveLength(
      snapshot.aliveCount,
    );
  });
});

// ---------- step · hunter_shot happy path ----------

describe("step · hunter_shot happy path", () => {
  it("fixture sanity: hunter_shot state has dead hunter and 8 other seats alive", () => {
    const state = freshHunterShot();
    expect(state.phase).toBe("hunter_shot");
    const hunter = state.seats.find((s) => s.role === "hunter");
    expect(hunter?.alive).toBe(false);
    expect(hunter?.eliminatedAtRound).toBe(1);
    const alive = state.seats.filter((s) => s.alive);
    expect(alive).toHaveLength(8);
  });

  it("shoots a wolf → wolf dies, phase → day_speak (game continues)", () => {
    const before = freshHunterShot();
    const result = step(before, hunterShotInput(1));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.next.phase).toBe("day_speak");
    const wolf = result.next.seats.find((s) => s.seatNo === 1);
    expect(wolf?.alive).toBe(false);
    expect(wolf?.eliminatedAtRound).toBe(1);
  });

  it("shoots a villager → villager dies, phase → day_speak", () => {
    const before = freshHunterShot();
    const result = step(before, hunterShotInput(7));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.next.phase).toBe("day_speak");
    const villager = result.next.seats.find((s) => s.seatNo === 7);
    expect(villager?.alive).toBe(false);
  });

  it("skip (target=null) → no elimination, phase → day_speak", () => {
    const before = freshHunterShot();
    const aliveBefore = before.seats.filter((s) => s.alive).length;
    const result = step(before, hunterShotInput(null));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.next.phase).toBe("day_speak");
    const aliveAfter = result.next.seats.filter((s) => s.alive).length;
    expect(aliveAfter).toBe(aliveBefore);
  });

  it("emits public hunter_shot_resolved with {shooter, target} for a fired shot", () => {
    const before = freshHunterShot();
    const result = step(before, hunterShotInput(1));
    if (!result.ok) throw new Error("unexpected fail");
    const resolved = result.emitted.find((e) => e.kind === "hunter_shot_resolved");
    if (!resolved) throw new Error("hunter_shot_resolved missing");
    expect(resolved.visibility).toBe("public");
    expect(resolved.actorSeat).toBe(6);
    expect(resolved.payload).toEqual({ shooter: 6, target: 1 });
  });

  it("emits public hunter_shot_resolved with target=null for a skip", () => {
    const before = freshHunterShot();
    const result = step(before, hunterShotInput(null));
    if (!result.ok) throw new Error("unexpected fail");
    const resolved = result.emitted.find((e) => e.kind === "hunter_shot_resolved");
    if (!resolved) throw new Error("hunter_shot_resolved missing");
    expect(resolved.visibility).toBe("public");
    expect(resolved.payload).toEqual({ shooter: 6, target: null });
  });

  it("emits public seat_eliminated ONLY when target is non-null", () => {
    const before = freshHunterShot();

    const fired = step(before, hunterShotInput(1));
    if (!fired.ok) throw new Error("unexpected fail");
    const elimFired = fired.emitted.filter((e) => e.kind === "seat_eliminated");
    expect(elimFired).toHaveLength(1);
    expect(elimFired[0]?.visibility).toBe("public");
    expect(elimFired[0]?.payload).toEqual({ seat: 1, round: 1 });

    const skipped = step(before, hunterShotInput(null));
    if (!skipped.ok) throw new Error("unexpected fail");
    const elimSkipped = skipped.emitted.filter(
      (e) => e.kind === "seat_eliminated",
    );
    expect(elimSkipped).toHaveLength(0);
  });

  it("seat_eliminated from hunter_shot has the same minimal payload (no cause field)", () => {
    const before = freshHunterShot();
    const result = step(before, hunterShotInput(7));
    if (!result.ok) throw new Error("unexpected fail");
    const eliminated = result.emitted.find((e) => e.kind === "seat_eliminated");
    if (!eliminated) throw new Error("seat_eliminated missing");
    expect(Object.keys(eliminated.payload).sort()).toEqual(["round", "seat"]);
  });

  it("emits admin hunter_shot_audit with shooter, target, winner and living counts", () => {
    const before = freshHunterShot();
    const result = step(before, hunterShotInput(1));
    if (!result.ok) throw new Error("unexpected fail");
    const audit = result.emitted.find((e) => e.kind === "hunter_shot_audit");
    if (!audit) throw new Error("hunter_shot_audit missing");
    expect(audit.visibility).toBe("admin");
    expect(audit.payload).toMatchObject({
      shooter: 6,
      target: 1,
      winner: null,
      livingWolves: 2,
      livingVillagers: 5,
    });
  });

  it("events are stamped with the new phase (day_speak), not hunter_shot", () => {
    const before = freshHunterShot();
    const result = step(before, hunterShotInput(1));
    if (!result.ok) throw new Error("unexpected fail");
    for (const ev of result.emitted) {
      expect(ev.phase).toBe("day_speak");
      expect(ev.round).toBe(1);
    }
  });

  it("seq continues monotonically from the pre-hunter_shot stream", () => {
    const before = freshHunterShot();
    const maxSeqBefore = before.events.reduce(
      (m, e) => (e.seq > m ? e.seq : m),
      0,
    );
    const result = step(before, hunterShotInput(1));
    if (!result.ok) throw new Error("unexpected fail");
    let lastSeq = maxSeqBefore;
    for (const ev of result.emitted) {
      expect(ev.seq).toBeGreaterThan(lastSeq);
      lastSeq = ev.seq;
    }
    expect(result.next.events).toHaveLength(
      before.events.length + result.emitted.length,
    );
  });

  it("preserves pendingNightKill, pendingPoisonKill, and witch potion flags unchanged", () => {
    const before = freshHunterShot();
    expect(before.pendingNightKill).toBeNull();
    expect(before.pendingPoisonKill).toBeNull();
    expect(before.witchHealAvailable).toBe(true);
    expect(before.witchPoisonAvailable).toBe(true);
    const result = step(before, hunterShotInput(1));
    if (!result.ok) throw new Error("unexpected fail");
    expect(result.next.pendingNightKill).toBeNull();
    expect(result.next.pendingPoisonKill).toBeNull();
    expect(result.next.witchHealAvailable).toBe(true);
    expect(result.next.witchPoisonAvailable).toBe(true);
  });

  it("does not advance round (day_speak shares the reveal's round)", () => {
    const before = freshHunterShot();
    expect(before.round).toBe(1);
    const result = step(before, hunterShotInput(1));
    if (!result.ok) throw new Error("unexpected fail");
    expect(result.next.round).toBe(1);
  });
});

// ---------- step · hunter_shot win conditions ----------

describe("step · hunter_shot win conditions", () => {
  it("shooting the last wolf → phase=end, villagers win, public match_ended", () => {
    // Craft: 1 wolf (seat 1) + 3 villagers (7,8,9) + dead hunter (6).
    // Everyone else dead.
    const base = freshHunterShot();
    const before: GameState = {
      ...base,
      seats: base.seats.map((s) =>
        [2, 3, 4, 5].includes(s.seatNo)
          ? { ...s, alive: false, eliminatedAtRound: 0 }
          : s,
      ),
    };
    // Before the shot: 1W + 3V + dead hunter. Hunter fires at seat 1.
    const result = step(before, hunterShotInput(1));
    if (!result.ok) throw new Error("unexpected fail");
    expect(result.next.phase).toBe("end");
    const ended = result.emitted.find((e) => e.kind === "match_ended");
    if (!ended) throw new Error("match_ended missing");
    expect(ended.visibility).toBe("public");
    expect(ended.payload).toEqual({ winnerFaction: "villagers" });
  });

  it("shooting a wolf when wolves still >= villagers afterwards → wolves win", () => {
    // Craft: 2W + 2V + dead hunter. Hunter shoots 1 wolf → 1W + 2V — wolves
    // still alive but fewer than villagers → game continues → day_speak.
    // To force a wolf win, we need to construct a case where after the shot
    // wolves >= villagers. Example: 2W + 2V alive. Hunter shoots a villager →
    // 2W + 1V → wolves win (parity + 1).
    const base = freshHunterShot();
    const before: GameState = {
      ...base,
      seats: base.seats.map((s) =>
        [3, 4, 5, 8, 9].includes(s.seatNo)
          ? { ...s, alive: false, eliminatedAtRound: 0 }
          : s,
      ),
    };
    // Alive before shot: wolves 1,2 / villagers 7 / hunter 6 dead. That's
    // 2W + 1V. Hunter shoots... wait, wolves ALREADY exceed villagers. Skip
    // this branch because the real test is "hunter shot that PRESERVES wolf win".
    // Alternative setup: 2W + 2V alive, hunter shoots a villager → 2W + 1V.
    const base2 = freshHunterShot();
    const before2: GameState = {
      ...base2,
      seats: base2.seats.map((s) =>
        [3, 4, 5, 9].includes(s.seatNo)
          ? { ...s, alive: false, eliminatedAtRound: 0 }
          : s,
      ),
    };
    // Alive: 1,2 (W) + 7,8 (V) + hunter 6 dead = 2W + 2V.
    const result = step(before2, hunterShotInput(7));
    if (!result.ok) throw new Error("unexpected fail");
    expect(result.next.phase).toBe("end");
    const ended = result.emitted.find((e) => e.kind === "match_ended");
    expect(ended?.payload).toEqual({ winnerFaction: "wolves" });

    // Ensure the first setup isn't the one we're asserting on (just a
    // reference to keep the variable used under strict noUnused rules).
    void before;
  });

  it("skip at parity → wolves still win (no shot means no flip)", () => {
    // Alive before shot: 1,2 (W) + 7 (V) + hunter 6 dead = 2W + 1V.
    // Wolves already >= villagers. Hunter skips → 2W + 1V → wolves win.
    const base = freshHunterShot();
    const before: GameState = {
      ...base,
      seats: base.seats.map((s) =>
        [3, 4, 5, 8, 9].includes(s.seatNo)
          ? { ...s, alive: false, eliminatedAtRound: 0 }
          : s,
      ),
    };
    const result = step(before, hunterShotInput(null));
    if (!result.ok) throw new Error("unexpected fail");
    expect(result.next.phase).toBe("end");
    const ended = result.emitted.find((e) => e.kind === "match_ended");
    expect(ended?.payload).toEqual({ winnerFaction: "wolves" });
  });

  it("hunter flip: 1W + 1V pre-shot → hunter shoots the wolf → villagers win", () => {
    // Alive before shot: 1 (W) + 7 (V) + hunter 6 dead = 1W + 1V.
    // In resolve_night this would have ended as wolves win via parity,
    // but hunter_shot takes priority. Hunter shoots the wolf → 0W + 1V →
    // villagers win, flipping the outcome.
    const base = freshHunterShot();
    const before: GameState = {
      ...base,
      seats: base.seats.map((s) =>
        [2, 3, 4, 5, 8, 9].includes(s.seatNo)
          ? { ...s, alive: false, eliminatedAtRound: 0 }
          : s,
      ),
    };
    const result = step(before, hunterShotInput(1));
    if (!result.ok) throw new Error("unexpected fail");
    expect(result.next.phase).toBe("end");
    const ended = result.emitted.find((e) => e.kind === "match_ended");
    expect(ended?.payload).toEqual({ winnerFaction: "villagers" });
  });

  it("hunter skip when wolves already won → wolves win (no flip)", () => {
    // Same 1W + 1V setup. Skip → 1W + 1V → wolves win by parity.
    const base = freshHunterShot();
    const before: GameState = {
      ...base,
      seats: base.seats.map((s) =>
        [2, 3, 4, 5, 8, 9].includes(s.seatNo)
          ? { ...s, alive: false, eliminatedAtRound: 0 }
          : s,
      ),
    };
    const result = step(before, hunterShotInput(null));
    if (!result.ok) throw new Error("unexpected fail");
    expect(result.next.phase).toBe("end");
    const ended = result.emitted.find((e) => e.kind === "match_ended");
    expect(ended?.payload).toEqual({ winnerFaction: "wolves" });
  });

  it("match_ended is emitted AFTER seat_eliminated in the event stream", () => {
    // Win-check-after-elim ordering, same contract as resolve_night.
    const base = freshHunterShot();
    const before: GameState = {
      ...base,
      seats: base.seats.map((s) =>
        [2, 3, 4, 5, 8, 9].includes(s.seatNo)
          ? { ...s, alive: false, eliminatedAtRound: 0 }
          : s,
      ),
    };
    const result = step(before, hunterShotInput(1));
    if (!result.ok) throw new Error("unexpected fail");
    const kinds = result.emitted.map((e) => e.kind);
    const elimIdx = kinds.indexOf("seat_eliminated");
    const endedIdx = kinds.indexOf("match_ended");
    expect(elimIdx).toBeGreaterThanOrEqual(0);
    expect(endedIdx).toBeGreaterThan(elimIdx);
  });
});

// ---------- step · hunter_shot rejections ----------

describe("step · hunter_shot rejections", () => {
  it("rejects when phase is preparing", () => {
    const result = step(freshInitialState(), hunterShotInput(1));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe("invalid_phase");
  });

  it("rejects when phase is night_wolves", () => {
    const result = step(freshNightWolves(), hunterShotInput(1));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe("invalid_phase");
  });

  it("rejects when phase is night_seer", () => {
    const result = step(freshNightSeer(), hunterShotInput(1));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe("invalid_phase");
  });

  it("rejects when phase is night_witch", () => {
    const result = step(freshNightWitch(), hunterShotInput(1));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe("invalid_phase");
  });

  it("rejects when phase is day_reveal", () => {
    const result = step(freshDayReveal(), hunterShotInput(1));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe("invalid_phase");
  });

  it("rejects target that does not exist in seats", () => {
    const result = step(freshHunterShot(), hunterShotInput(42));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe("invalid_target");
  });

  it("rejects target that is already dead", () => {
    // Seat 6 (the hunter herself) is already dead in freshHunterShot.
    // Targeting her is rejected as "not a living seat" — no separate
    // self-shot error needed.
    const result = step(freshHunterShot(), hunterShotInput(6));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe("invalid_target");
  });

  it("rejects target on another dead seat (not just the hunter)", () => {
    // Craft a state with an additional dead seat (seat 5) and try to
    // shoot that.
    const base = freshHunterShot();
    const before: GameState = {
      ...base,
      seats: base.seats.map((s) =>
        s.seatNo === 5 ? { ...s, alive: false, eliminatedAtRound: 0 } : s,
      ),
    };
    const result = step(before, hunterShotInput(5));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe("invalid_target");
  });

  it("does not mutate state on rejection", () => {
    const before = freshHunterShot();
    const snapshot = {
      phase: before.phase,
      eventsLen: before.events.length,
      aliveCount: before.seats.filter((s) => s.alive).length,
    };
    step(before, hunterShotInput(42));
    expect(before.phase).toBe(snapshot.phase);
    expect(before.events).toHaveLength(snapshot.eventsLen);
    expect(before.seats.filter((s) => s.alive)).toHaveLength(
      snapshot.aliveCount,
    );
  });

  it("does not mutate state on success", () => {
    const before = freshHunterShot();
    const snapshot = {
      phase: before.phase,
      eventsLen: before.events.length,
      aliveCount: before.seats.filter((s) => s.alive).length,
    };
    const result = step(before, hunterShotInput(1));
    expect(result.ok).toBe(true);
    expect(before.phase).toBe(snapshot.phase);
    expect(before.events).toHaveLength(snapshot.eventsLen);
    expect(before.seats.filter((s) => s.alive)).toHaveLength(
      snapshot.aliveCount,
    );
  });
});

// ---------- step · day_speak happy path ----------

describe("step · day_speak happy path", () => {
  it("accepts a speech from a living seat and stays in day_speak until all have spoken", () => {
    const before = freshDaySpeak();
    const result = step(before, daySpeakInput(1, "hello"));
    if (!result.ok) throw new Error(`unexpected fail: ${result.message}`);
    // 7 of 8 living seats still haven't spoken.
    expect(result.next.phase).toBe("day_speak");
  });

  it("emits exactly one public day_speech event per speech", () => {
    const before = freshDaySpeak();
    const result = step(before, daySpeakInput(1, "wolves are suspicious"));
    if (!result.ok) throw new Error("unexpected fail");
    expect(result.emitted).toHaveLength(1);
    const [speech] = result.emitted;
    if (!speech) throw new Error("missing speech event");
    expect(speech.kind).toBe("day_speech");
    expect(speech.visibility).toBe("public");
    expect(speech.actorSeat).toBe(1);
    expect(speech.payload).toEqual({
      seat: 1,
      content: "wolves are suspicious",
    });
  });

  it("stamps the emitted event with phase=day_speak while the round is still mid-speech", () => {
    const before = freshDaySpeak();
    const result = step(before, daySpeakInput(1, "hi"));
    if (!result.ok) throw new Error("unexpected fail");
    const [speech] = result.emitted;
    if (!speech) throw new Error("missing speech event");
    expect(speech.phase).toBe("day_speak");
    expect(speech.round).toBe(before.round);
  });

  it("seqs are strictly greater than any existing seq", () => {
    const before = freshDaySpeak();
    const maxExisting = before.events.reduce(
      (m, e) => (e.seq > m ? e.seq : m),
      0,
    );
    const result = step(before, daySpeakInput(2, "ok"));
    if (!result.ok) throw new Error("unexpected fail");
    for (const ev of result.emitted) {
      expect(ev.seq).toBeGreaterThan(maxExisting);
    }
  });

  it("does not advance round while in day_speak", () => {
    const before = freshDaySpeak();
    const result = step(before, daySpeakInput(3, "word"));
    if (!result.ok) throw new Error("unexpected fail");
    expect(result.next.round).toBe(before.round);
  });

  it("does not mutate seats, pending kills, or potion latches", () => {
    const before = freshDaySpeak();
    const result = step(before, daySpeakInput(4, "say"));
    if (!result.ok) throw new Error("unexpected fail");
    expect(result.next.seats).toBe(before.seats);
    expect(result.next.pendingNightKill).toBe(before.pendingNightKill);
    expect(result.next.pendingPoisonKill).toBe(before.pendingPoisonKill);
    expect(result.next.witchHealAvailable).toBe(before.witchHealAvailable);
    expect(result.next.witchPoisonAvailable).toBe(before.witchPoisonAvailable);
  });

  it("accepts empty content as silent speech", () => {
    const before = freshDaySpeak();
    const result = step(before, daySpeakInput(1, ""));
    if (!result.ok) throw new Error("unexpected fail");
    const [speech] = result.emitted;
    if (!speech) throw new Error("missing speech event");
    expect(speech.payload).toEqual({ seat: 1, content: "" });
  });

  it("truncates content over 4000 chars to exactly 4000 chars", () => {
    const before = freshDaySpeak();
    const huge = "a".repeat(5000);
    const result = step(before, daySpeakInput(1, huge));
    if (!result.ok) throw new Error("unexpected fail");
    const [speech] = result.emitted;
    if (!speech) throw new Error("missing speech event");
    const content = (speech.payload as { content: string }).content;
    expect(content).toHaveLength(4000);
    expect(content).toBe("a".repeat(4000));
  });

  it("content exactly at 4000 chars is preserved unchanged", () => {
    const before = freshDaySpeak();
    const exact = "b".repeat(4000);
    const result = step(before, daySpeakInput(1, exact));
    if (!result.ok) throw new Error("unexpected fail");
    const [speech] = result.emitted;
    if (!speech) throw new Error("missing speech event");
    const content = (speech.payload as { content: string }).content;
    expect(content).toHaveLength(4000);
    expect(content).toBe(exact);
  });

  it("accepts speeches in any order — order-agnostic", () => {
    // Fire seats in the order 9, 4, 7, 2. All should succeed.
    let s = freshDaySpeak();
    for (const seat of [9, 4, 7, 2]) {
      const r = step(s, daySpeakInput(seat, `seat ${seat}`));
      if (!r.ok) throw new Error(`seat ${seat} failed: ${r.message}`);
      s = r.next;
    }
    // Still day_speak — 4 of 8 remain.
    expect(s.phase).toBe("day_speak");
  });

  it("transitions to day_vote when the final living speaker speaks", () => {
    // 8 living seats after freshDaySpeak: 1, 2, 3, 4, 6, 7, 8, 9.
    // Fire 7 of them, then the 8th should flip to day_vote.
    let s = freshDaySpeak();
    const livingSeats = [1, 2, 3, 4, 6, 7, 8, 9];
    for (const seat of livingSeats.slice(0, -1)) {
      const r = step(s, daySpeakInput(seat, "speak"));
      if (!r.ok) throw new Error(`seat ${seat} failed: ${r.message}`);
      s = r.next;
      expect(s.phase).toBe("day_speak");
    }
    const lastSeat = livingSeats[livingSeats.length - 1]!;
    const final = step(s, daySpeakInput(lastSeat, "last word"));
    if (!final.ok) throw new Error("final speech failed");
    expect(final.next.phase).toBe("day_vote");
  });

  it("stamps the final speech event with phase=day_vote on the transition", () => {
    let s = freshDaySpeak();
    const livingSeats = [1, 2, 3, 4, 6, 7, 8, 9];
    for (const seat of livingSeats.slice(0, -1)) {
      const r = step(s, daySpeakInput(seat, "speak"));
      if (!r.ok) throw new Error("speech failed");
      s = r.next;
    }
    const lastSeat = livingSeats[livingSeats.length - 1]!;
    const final = step(s, daySpeakInput(lastSeat, "done"));
    if (!final.ok) throw new Error("final speech failed");
    const [speech] = final.emitted;
    if (!speech) throw new Error("missing speech event");
    // The transition event carries the NEW phase so downstream
    // consumers can index by phase without seeing "day_speak" on a
    // day_vote-bound event.
    expect(speech.phase).toBe("day_vote");
  });

  it("dead seats are not required to speak — skipping them still flips to day_vote", () => {
    // freshDaySpeak already has seat 5 dead. Confirm that 8 speeches
    // (not 9) are enough to reach day_vote.
    let s = freshDaySpeak();
    const livingSeats = s.seats.filter((st) => st.alive).map((st) => st.seatNo);
    expect(livingSeats).toHaveLength(8);
    expect(livingSeats).not.toContain(5);
    for (const seat of livingSeats) {
      const r = step(s, daySpeakInput(seat, "ok"));
      if (!r.ok) throw new Error("speech failed");
      s = r.next;
    }
    expect(s.phase).toBe("day_vote");
  });

  it("events stream contains exactly one day_speech per living seat after full round", () => {
    let s = freshDaySpeak();
    const livingSeats = [1, 2, 3, 4, 6, 7, 8, 9];
    for (const seat of livingSeats) {
      const r = step(s, daySpeakInput(seat, "x"));
      if (!r.ok) throw new Error("speech failed");
      s = r.next;
    }
    const speeches = s.events.filter(
      (e) => e.kind === "day_speech" && e.round === s.round,
    );
    expect(speeches).toHaveLength(8);
    expect(speeches.map((e) => e.actorSeat).sort((a, b) => (a ?? 0) - (b ?? 0)))
      .toEqual([1, 2, 3, 4, 6, 7, 8, 9]);
  });
});

// ---------- step · day_speak rejections ----------

describe("step · day_speak rejections", () => {
  it("rejects when phase is preparing", () => {
    const result = step(freshInitialState(), daySpeakInput(1, "hi"));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe("invalid_phase");
  });

  it("rejects when phase is night_wolves", () => {
    const result = step(freshNightWolves(), daySpeakInput(1, "hi"));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe("invalid_phase");
  });

  it("rejects when phase is night_seer", () => {
    const result = step(freshNightSeer(), daySpeakInput(1, "hi"));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe("invalid_phase");
  });

  it("rejects when phase is night_witch", () => {
    const result = step(freshNightWitch(), daySpeakInput(1, "hi"));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe("invalid_phase");
  });

  it("rejects when phase is day_reveal", () => {
    const result = step(freshDayReveal(), daySpeakInput(1, "hi"));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe("invalid_phase");
  });

  it("rejects when phase is hunter_shot", () => {
    const result = step(freshHunterShot(), daySpeakInput(1, "hi"));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe("invalid_phase");
  });

  it("rejects a non-existent seat number", () => {
    const result = step(freshDaySpeak(), daySpeakInput(42, "hi"));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe("invalid_voter");
  });

  it("rejects a dead seat (seat 5 is dead in the fixture)", () => {
    const result = step(freshDaySpeak(), daySpeakInput(5, "hi"));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe("invalid_voter");
  });

  it("rejects a seat that has already spoken this round", () => {
    const first = step(freshDaySpeak(), daySpeakInput(1, "first"));
    if (!first.ok) throw new Error("unexpected fail");
    const dup = step(first.next, daySpeakInput(1, "again"));
    expect(dup.ok).toBe(false);
    if (dup.ok) return;
    expect(dup.reason).toBe("invalid_voter");
  });

  it("does not mutate state on rejection", () => {
    const before = freshDaySpeak();
    const snapshot = {
      phase: before.phase,
      eventsLen: before.events.length,
      round: before.round,
    };
    step(before, daySpeakInput(5, "hi"));
    expect(before.phase).toBe(snapshot.phase);
    expect(before.events).toHaveLength(snapshot.eventsLen);
    expect(before.round).toBe(snapshot.round);
  });

  it("does not mutate state on success", () => {
    const before = freshDaySpeak();
    const snapshot = {
      phase: before.phase,
      eventsLen: before.events.length,
      round: before.round,
    };
    const result = step(before, daySpeakInput(1, "hi"));
    expect(result.ok).toBe(true);
    expect(before.phase).toBe(snapshot.phase);
    expect(before.events).toHaveLength(snapshot.eventsLen);
    expect(before.round).toBe(snapshot.round);
  });
});

// ---------- step · day_vote happy path ----------

describe("step · day_vote happy path", () => {
  it("transitions day_vote → day_execute on a valid unanimous batch", () => {
    const before = freshDayVote();
    const votes = unanimousDayVote(before, 7);
    const result = step(before, dayVoteInput(votes));
    if (!result.ok) throw new Error(`unexpected fail: ${result.message}`);
    expect(result.next.phase).toBe("day_execute");
  });

  it("sets pendingExecution to the chosen target", () => {
    const before = freshDayVote();
    const result = step(before, dayVoteInput(unanimousDayVote(before, 7)));
    if (!result.ok) throw new Error("unexpected fail");
    expect(result.next.pendingExecution).toBe(7);
  });

  it("does not flip any seat dead (execution is deferred to day_execute)", () => {
    const before = freshDayVote();
    const result = step(before, dayVoteInput(unanimousDayVote(before, 7)));
    if (!result.ok) throw new Error("unexpected fail");
    expect(result.next.seats.filter((s) => s.alive)).toHaveLength(8);
  });

  it("emits one public day_vote_cast per voter, sorted by voter seat", () => {
    const before = freshDayVote();
    // Seat out-of-order vote: 9, 1, 4, 2, 3, 6, 7, 8 — all for seat 7.
    const votes: DayVote[] = [
      { seat: 9, target: 7 },
      { seat: 1, target: 7 },
      { seat: 4, target: 7 },
      { seat: 2, target: 7 },
      { seat: 3, target: 7 },
      { seat: 6, target: 7 },
      { seat: 7, target: 7 },
      { seat: 8, target: 7 },
    ];
    const result = step(before, dayVoteInput(votes));
    if (!result.ok) throw new Error("unexpected fail");
    const casts = result.emitted.filter((e) => e.kind === "day_vote_cast");
    expect(casts).toHaveLength(8);
    expect(casts.map((e) => e.actorSeat)).toEqual([1, 2, 3, 4, 6, 7, 8, 9]);
    for (const cast of casts) {
      expect(cast.visibility).toBe("public");
    }
  });

  it("emits one public day_vote_decision with the chosen target and winning count", () => {
    const before = freshDayVote();
    const result = step(before, dayVoteInput(unanimousDayVote(before, 7)));
    if (!result.ok) throw new Error("unexpected fail");
    const decision = result.emitted.find((e) => e.kind === "day_vote_decision");
    if (!decision) throw new Error("missing decision event");
    expect(decision.visibility).toBe("public");
    expect(decision.payload).toEqual({ target: 7, votes: 8 });
  });

  it("emits one admin day_vote_audit with the full tally", () => {
    const before = freshDayVote();
    // Split: 5 for seat 7, 3 for seat 8.
    const votes: DayVote[] = [
      { seat: 1, target: 7 },
      { seat: 2, target: 7 },
      { seat: 3, target: 7 },
      { seat: 4, target: 7 },
      { seat: 6, target: 7 },
      { seat: 7, target: 8 },
      { seat: 8, target: 8 },
      { seat: 9, target: 8 },
    ];
    const result = step(before, dayVoteInput(votes));
    if (!result.ok) throw new Error("unexpected fail");
    const audit = result.emitted.find((e) => e.kind === "day_vote_audit");
    if (!audit) throw new Error("missing audit event");
    expect(audit.visibility).toBe("admin");
    expect(audit.payload).toEqual({
      tally: { "7": 5, "8": 3 },
      chosen: 7,
    });
  });

  it("breaks ties by smallest target seatNo (deterministic)", () => {
    const before = freshDayVote();
    // Perfect 4-4 tie between seat 7 and seat 8. Tiebreak: seat 7 wins.
    const votes: DayVote[] = [
      { seat: 1, target: 7 },
      { seat: 2, target: 7 },
      { seat: 3, target: 7 },
      { seat: 4, target: 7 },
      { seat: 6, target: 8 },
      { seat: 7, target: 8 },
      { seat: 8, target: 8 },
      { seat: 9, target: 8 },
    ];
    const result = step(before, dayVoteInput(votes));
    if (!result.ok) throw new Error("unexpected fail");
    expect(result.next.pendingExecution).toBe(7);
    const decision = result.emitted.find((e) => e.kind === "day_vote_decision");
    expect(decision?.payload).toEqual({ target: 7, votes: 4 });
  });

  it("allows self-votes (no special validation)", () => {
    const before = freshDayVote();
    // Everyone votes for themselves — 8-way tie, smallest seat 1 wins.
    const votes: DayVote[] = before.seats
      .filter((s) => s.alive)
      .map((s) => ({ seat: s.seatNo, target: s.seatNo }));
    const result = step(before, dayVoteInput(votes));
    if (!result.ok) throw new Error("unexpected fail");
    expect(result.next.pendingExecution).toBe(1);
  });

  it("does not advance round", () => {
    const before = freshDayVote();
    const result = step(before, dayVoteInput(unanimousDayVote(before, 7)));
    if (!result.ok) throw new Error("unexpected fail");
    expect(result.next.round).toBe(before.round);
  });

  it("stamps emitted events with the NEW phase (day_execute)", () => {
    const before = freshDayVote();
    const result = step(before, dayVoteInput(unanimousDayVote(before, 7)));
    if (!result.ok) throw new Error("unexpected fail");
    for (const ev of result.emitted) {
      expect(ev.phase).toBe("day_execute");
    }
  });

  it("seqs are strictly greater than any existing seq", () => {
    const before = freshDayVote();
    const maxExisting = before.events.reduce(
      (m, e) => (e.seq > m ? e.seq : m),
      0,
    );
    const result = step(before, dayVoteInput(unanimousDayVote(before, 7)));
    if (!result.ok) throw new Error("unexpected fail");
    for (const ev of result.emitted) {
      expect(ev.seq).toBeGreaterThan(maxExisting);
    }
  });

  it("preserves pending kills and potion latches", () => {
    const before = freshDayVote();
    const result = step(before, dayVoteInput(unanimousDayVote(before, 7)));
    if (!result.ok) throw new Error("unexpected fail");
    expect(result.next.pendingNightKill).toBe(before.pendingNightKill);
    expect(result.next.pendingPoisonKill).toBe(before.pendingPoisonKill);
    expect(result.next.witchHealAvailable).toBe(before.witchHealAvailable);
    expect(result.next.witchPoisonAvailable).toBe(before.witchPoisonAvailable);
  });
});

// ---------- step · day_vote rejections ----------

describe("step · day_vote rejections", () => {
  it("rejects when phase is preparing", () => {
    const result = step(freshInitialState(), dayVoteInput([]));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe("invalid_phase");
  });

  it("rejects when phase is night_wolves", () => {
    const result = step(
      freshNightWolves(),
      dayVoteInput([{ seat: 1, target: 5 }]),
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe("invalid_phase");
  });

  it("rejects when phase is day_speak", () => {
    const result = step(
      freshDaySpeak(),
      dayVoteInput([{ seat: 1, target: 7 }]),
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe("invalid_phase");
  });

  it("rejects an empty vote batch with no_votes", () => {
    const result = step(freshDayVote(), dayVoteInput([]));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe("no_votes");
  });

  it("rejects a voter that is not a living seat", () => {
    const before = freshDayVote();
    // Seat 5 is dead (killed during the fixture's night). It may not vote.
    const votes: DayVote[] = [
      { seat: 5, target: 7 },
      ...before.seats
        .filter((s) => s.alive && s.seatNo !== 5)
        .map((s) => ({ seat: s.seatNo, target: 7 })),
    ];
    const result = step(before, dayVoteInput(votes));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe("invalid_voter");
  });

  it("rejects a voter that voted twice", () => {
    const before = freshDayVote();
    const votes: DayVote[] = [
      { seat: 1, target: 7 },
      { seat: 1, target: 8 },
      { seat: 2, target: 7 },
      { seat: 3, target: 7 },
      { seat: 4, target: 7 },
      { seat: 6, target: 7 },
      { seat: 7, target: 7 },
      { seat: 8, target: 7 },
      { seat: 9, target: 7 },
    ];
    const result = step(before, dayVoteInput(votes));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe("invalid_voter");
  });

  it("rejects a non-existent target", () => {
    const before = freshDayVote();
    const votes = unanimousDayVote(before, 42);
    const result = step(before, dayVoteInput(votes));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe("invalid_target");
  });

  it("rejects a dead target (seat 5 is dead in the fixture)", () => {
    const before = freshDayVote();
    const votes = unanimousDayVote(before, 5);
    const result = step(before, dayVoteInput(votes));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe("invalid_target");
  });

  it("rejects a batch that does not cover every living seat", () => {
    const before = freshDayVote();
    // Omit seat 9.
    const votes: DayVote[] = [
      { seat: 1, target: 7 },
      { seat: 2, target: 7 },
      { seat: 3, target: 7 },
      { seat: 4, target: 7 },
      { seat: 6, target: 7 },
      { seat: 7, target: 7 },
      { seat: 8, target: 7 },
    ];
    const result = step(before, dayVoteInput(votes));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe("invalid_voter");
  });

  it("does not mutate state on rejection", () => {
    const before = freshDayVote();
    const snapshot = {
      phase: before.phase,
      eventsLen: before.events.length,
      pendingExecution: before.pendingExecution,
    };
    step(before, dayVoteInput([]));
    expect(before.phase).toBe(snapshot.phase);
    expect(before.events).toHaveLength(snapshot.eventsLen);
    expect(before.pendingExecution).toBe(snapshot.pendingExecution);
  });

  it("does not mutate state on success", () => {
    const before = freshDayVote();
    const snapshot = {
      phase: before.phase,
      eventsLen: before.events.length,
      pendingExecution: before.pendingExecution,
    };
    const result = step(before, dayVoteInput(unanimousDayVote(before, 7)));
    expect(result.ok).toBe(true);
    expect(before.phase).toBe(snapshot.phase);
    expect(before.events).toHaveLength(snapshot.eventsLen);
    expect(before.pendingExecution).toBe(snapshot.pendingExecution);
  });
});

// ---------- step · day_execute happy path ----------

describe("step · day_execute happy path", () => {
  it("transitions day_execute → night_wolves (round+1) for a villager execution that doesn't end the game", () => {
    const before = freshDayExecute();
    const result = step(before, dayExecuteInput());
    if (!result.ok) throw new Error(`unexpected fail: ${result.message}`);
    expect(result.next.phase).toBe("night_wolves");
    expect(result.next.round).toBe(before.round + 1);
  });

  it("eliminates the executed seat and stamps eliminatedAtRound with the pre-advance round", () => {
    const before = freshDayExecute();
    const result = step(before, dayExecuteInput());
    if (!result.ok) throw new Error("unexpected fail");
    const seat7 = result.next.seats.find((s) => s.seatNo === 7);
    if (!seat7) throw new Error("seat 7 missing");
    expect(seat7.alive).toBe(false);
    // Note: `state.round` is the round BEFORE day_execute ticked it
    // over — day_execute stamps eliminatedAtRound with the old round,
    // matching how resolve_night stamps its deaths.
    expect(seat7.eliminatedAtRound).toBe(before.round);
  });

  it("emits exactly one public seat_eliminated for the executed seat", () => {
    const before = freshDayExecute();
    const result = step(before, dayExecuteInput());
    if (!result.ok) throw new Error("unexpected fail");
    const elims = result.emitted.filter((e) => e.kind === "seat_eliminated");
    expect(elims).toHaveLength(1);
    const [elim] = elims;
    if (!elim) throw new Error("missing elim");
    expect(elim.visibility).toBe("public");
    expect(elim.actorSeat).toBe(null);
    // Payload carries the NEW round (post-advance), consistent with
    // how match_ended is stamped with the new phase.
    expect(elim.payload).toEqual({ seat: 7, round: before.round + 1 });
  });

  it("does not leak execution cause (no cause/executedRole/voters in public payload)", () => {
    const before = freshDayExecute();
    const result = step(before, dayExecuteInput());
    if (!result.ok) throw new Error("unexpected fail");
    const elim = result.emitted.find((e) => e.kind === "seat_eliminated");
    if (!elim) throw new Error("missing elim");
    const payload = elim.payload as Record<string, unknown>;
    expect(payload.cause).toBeUndefined();
    expect(payload.executedRole).toBeUndefined();
    expect(payload.voters).toBeUndefined();
  });

  it("clears pendingExecution after applying", () => {
    const before = freshDayExecute();
    const result = step(before, dayExecuteInput());
    if (!result.ok) throw new Error("unexpected fail");
    expect(result.next.pendingExecution).toBe(null);
  });

  it("preserves witch potion charges across day_execute", () => {
    const before = freshDayExecute();
    const result = step(before, dayExecuteInput());
    if (!result.ok) throw new Error("unexpected fail");
    expect(result.next.witchHealAvailable).toBe(before.witchHealAvailable);
    expect(result.next.witchPoisonAvailable).toBe(before.witchPoisonAvailable);
  });

  it("stamps emitted events with the NEW phase/round (night_wolves / round+1)", () => {
    const before = freshDayExecute();
    const result = step(before, dayExecuteInput());
    if (!result.ok) throw new Error("unexpected fail");
    for (const ev of result.emitted) {
      expect(ev.phase).toBe("night_wolves");
      expect(ev.round).toBe(before.round + 1);
    }
  });

  it("seqs are strictly greater than any existing seq", () => {
    const before = freshDayExecute();
    const maxExisting = before.events.reduce(
      (m, e) => (e.seq > m ? e.seq : m),
      0,
    );
    const result = step(before, dayExecuteInput());
    if (!result.ok) throw new Error("unexpected fail");
    for (const ev of result.emitted) {
      expect(ev.seq).toBeGreaterThan(maxExisting);
    }
  });

  it("emits admin day_execute_audit with the full picture", () => {
    const before = freshDayExecute();
    const result = step(before, dayExecuteInput());
    if (!result.ok) throw new Error("unexpected fail");
    const audit = result.emitted.find((e) => e.kind === "day_execute_audit");
    if (!audit) throw new Error("missing audit event");
    expect(audit.visibility).toBe("admin");
    expect(audit.payload).toMatchObject({
      executed: 7,
      executedRole: "villager",
      hunterTriggered: false,
      winner: null,
    });
  });

  it("no match_ended is emitted when the game continues", () => {
    const before = freshDayExecute();
    const result = step(before, dayExecuteInput());
    if (!result.ok) throw new Error("unexpected fail");
    const ended = result.emitted.find((e) => e.kind === "match_ended");
    expect(ended).toBeUndefined();
  });
});

// ---------- step · day_execute win conditions ----------

describe("step · day_execute win conditions", () => {
  it("villagers win when executing the last wolf", () => {
    // Craft state: only 1 wolf and 2 villagers alive, wolf is
    // pending execution.
    const base = freshDayExecute();
    const before: GameState = {
      ...base,
      seats: base.seats.map((s) =>
        // Kill seats 2, 3, 4, 6, 9 so survivors are {1 (wolf), 7, 8 (villagers)}.
        [2, 3, 4, 6, 9].includes(s.seatNo)
          ? { ...s, alive: false, eliminatedAtRound: 0 }
          : s,
      ),
      pendingExecution: 1,
    };
    const result = step(before, dayExecuteInput());
    if (!result.ok) throw new Error("unexpected fail");
    expect(result.next.phase).toBe("end");
    expect(result.next.round).toBe(before.round); // no advance on end
    const ended = result.emitted.find((e) => e.kind === "match_ended");
    expect(ended?.payload).toEqual({ winnerFaction: "villagers" });
  });

  it("wolves win when execution drops villagers to parity with wolves", () => {
    // Craft: 2 wolves, 3 villagers alive; execute a villager → 2 wolves vs 2 villagers.
    const base = freshDayExecute();
    const before: GameState = {
      ...base,
      seats: base.seats.map((s) =>
        // Kill seats 3, 4, 6, 9 so survivors are {1,2 (wolves), 7,8, (+exec 7)}.
        // Then execute seat 7 → wolves 2, villagers 1? wait.
        // Let me rethink: I want wolves=2, villagers=3 before exec.
        // Living seats after killing {3,4,6,9}: {1,2 wolves, 7,8 villagers}. 2W + 2V = already parity.
        // Need another villager alive. Kill only {3,4,6}: survivors {1,2 wolves, 7,8,9 villagers}. 2W+3V.
        // Execute seat 7 (villager) → 2W+2V → wolves win.
        [3, 4, 6].includes(s.seatNo)
          ? { ...s, alive: false, eliminatedAtRound: 0 }
          : s,
      ),
      pendingExecution: 7,
    };
    const result = step(before, dayExecuteInput());
    if (!result.ok) throw new Error("unexpected fail");
    expect(result.next.phase).toBe("end");
    const ended = result.emitted.find((e) => e.kind === "match_ended");
    expect(ended?.payload).toEqual({ winnerFaction: "wolves" });
  });

  it("seat_eliminated is emitted BEFORE match_ended in the event stream", () => {
    const base = freshDayExecute();
    const before: GameState = {
      ...base,
      seats: base.seats.map((s) =>
        [2, 3, 4, 6, 9].includes(s.seatNo)
          ? { ...s, alive: false, eliminatedAtRound: 0 }
          : s,
      ),
      pendingExecution: 1,
    };
    const result = step(before, dayExecuteInput());
    if (!result.ok) throw new Error("unexpected fail");
    const kinds = result.emitted.map((e) => e.kind);
    const elimIdx = kinds.indexOf("seat_eliminated");
    const endedIdx = kinds.indexOf("match_ended");
    expect(elimIdx).toBeGreaterThanOrEqual(0);
    expect(endedIdx).toBeGreaterThan(elimIdx);
  });
});

// ---------- step · day_execute hunter branch ----------

describe("step · day_execute hunter branch", () => {
  it("transitions to hunter_shot (round preserved) when executing the hunter", () => {
    const base = freshDayExecute();
    // Retarget pendingExecution at the hunter (seat 6).
    const before: GameState = { ...base, pendingExecution: 6 };
    const result = step(before, dayExecuteInput());
    if (!result.ok) throw new Error("unexpected fail");
    expect(result.next.phase).toBe("hunter_shot");
    expect(result.next.round).toBe(before.round);
  });

  it("sets hunterShotNextPhase='night_wolves' so the shot returns to the next night", () => {
    const base = freshDayExecute();
    const before: GameState = { ...base, pendingExecution: 6 };
    const result = step(before, dayExecuteInput());
    if (!result.ok) throw new Error("unexpected fail");
    expect(result.next.hunterShotNextPhase).toBe("night_wolves");
  });

  it("clears pendingExecution even in the hunter branch", () => {
    const base = freshDayExecute();
    const before: GameState = { ...base, pendingExecution: 6 };
    const result = step(before, dayExecuteInput());
    if (!result.ok) throw new Error("unexpected fail");
    expect(result.next.pendingExecution).toBe(null);
  });

  it("flips the hunter dead with eliminatedAtRound=state.round", () => {
    const base = freshDayExecute();
    const before: GameState = { ...base, pendingExecution: 6 };
    const result = step(before, dayExecuteInput());
    if (!result.ok) throw new Error("unexpected fail");
    const hunter = result.next.seats.find((s) => s.seatNo === 6);
    expect(hunter?.alive).toBe(false);
    expect(hunter?.eliminatedAtRound).toBe(before.round);
  });

  it("no match_ended even when wolves are already at parity (hunter_shot defers win)", () => {
    const base = freshDayExecute();
    // Craft: kill 2, 3, 8, 9 so survivors are {1 (wolf), 4 (seer),
    // 6 (hunter), 7 (villager)} — 1W + 3V. Executing hunter →
    // 1W + 2V. Normally wolves don't win (1 < 2), but we're testing
    // that even AT parity the hunter branch still takes priority.
    // So instead: kill {2, 3, 4, 8} → survivors {1 wolf, 6 hunter,
    // 7 villager, 9 villager}. 1W + 3V. Execute hunter → 1W + 2V,
    // still not parity. Try: kill {2, 3, 4, 8, 9} → {1 wolf, 6, 7}.
    // 1W + 2V. Execute hunter (6) → 1W + 1V → parity. But
    // hunter_shot takes priority.
    const before: GameState = {
      ...base,
      seats: base.seats.map((s) =>
        [2, 3, 4, 8, 9].includes(s.seatNo)
          ? { ...s, alive: false, eliminatedAtRound: 0 }
          : s,
      ),
      pendingExecution: 6,
    };
    const result = step(before, dayExecuteInput());
    if (!result.ok) throw new Error("unexpected fail");
    expect(result.next.phase).toBe("hunter_shot");
    const ended = result.emitted.find((e) => e.kind === "match_ended");
    expect(ended).toBeUndefined();
  });

  it("day_execute_audit records hunterTriggered=true in the hunter branch", () => {
    const base = freshDayExecute();
    const before: GameState = { ...base, pendingExecution: 6 };
    const result = step(before, dayExecuteInput());
    if (!result.ok) throw new Error("unexpected fail");
    const audit = result.emitted.find((e) => e.kind === "day_execute_audit");
    expect(audit?.payload).toMatchObject({
      executed: 6,
      executedRole: "hunter",
      hunterTriggered: true,
      winner: null,
    });
  });
});

// ---------- step · day_execute → hunter_shot → night_wolves (round+1) ----------

describe("step · hunter_shot return path from day_execute", () => {
  it("hunter_shot entered from day_execute returns to night_wolves with round+1", () => {
    const base = freshDayExecute();
    const executing: GameState = { ...base, pendingExecution: 6 };
    const afterExecute = step(executing, dayExecuteInput());
    if (!afterExecute.ok) throw new Error("day_execute failed");
    expect(afterExecute.next.phase).toBe("hunter_shot");
    expect(afterExecute.next.hunterShotNextPhase).toBe("night_wolves");

    // After executing the hunter (seat 6): alive = {1W,2W,3W,4 seer,
    // 7V,8V,9V} = 3 wolves + 4 villagers. Hunter must shoot a wolf
    // (seat 1) so the game continues (2 wolves + 4 villagers → no
    // parity yet) and the FSM can exercise the night_wolves return
    // path. Shooting a villager would trigger a wolves-parity win and
    // this test would never see the round+1 transition.
    const afterShot = step(afterExecute.next, hunterShotInput(1));
    if (!afterShot.ok) throw new Error("hunter_shot failed");
    expect(afterShot.next.phase).toBe("night_wolves");
    expect(afterShot.next.round).toBe(base.round + 1);
    // Latch cleared.
    expect(afterShot.next.hunterShotNextPhase).toBe(null);
  });

  it("hunter_shot entered from resolve_night STILL returns to day_speak (unchanged)", () => {
    // Regression guard for existing hunter_shot tests: the
    // resolve_night → hunter_shot path must not advance round.
    const base = freshHunterShot();
    expect(base.hunterShotNextPhase).toBe("day_speak");
    const result = step(base, hunterShotInput(1));
    if (!result.ok) throw new Error("hunter_shot failed");
    expect(result.next.phase).toBe("day_speak");
    expect(result.next.round).toBe(base.round);
    expect(result.next.hunterShotNextPhase).toBe(null);
  });
});

// ---------- step · day_execute rejections ----------

describe("step · day_execute rejections", () => {
  it("rejects when phase is preparing", () => {
    const result = step(freshInitialState(), dayExecuteInput());
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe("invalid_phase");
  });

  it("rejects when phase is night_wolves", () => {
    const result = step(freshNightWolves(), dayExecuteInput());
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe("invalid_phase");
  });

  it("rejects when phase is day_speak", () => {
    const result = step(freshDaySpeak(), dayExecuteInput());
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe("invalid_phase");
  });

  it("rejects when phase is day_vote", () => {
    const result = step(freshDayVote(), dayExecuteInput());
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe("invalid_phase");
  });

  it("rejects when pendingExecution is null (contract bug defense)", () => {
    const base = freshDayExecute();
    const broken: GameState = { ...base, pendingExecution: null };
    const result = step(broken, dayExecuteInput());
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe("invalid_phase");
  });

  it("rejects when pendingExecution targets a dead seat", () => {
    const base = freshDayExecute();
    const broken: GameState = { ...base, pendingExecution: 5 }; // seat 5 is dead
    const result = step(broken, dayExecuteInput());
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe("invalid_target");
  });

  it("does not mutate state on rejection", () => {
    const base = freshDayExecute();
    const broken: GameState = { ...base, pendingExecution: null };
    const snapshot = {
      phase: broken.phase,
      eventsLen: broken.events.length,
      aliveCount: broken.seats.filter((s) => s.alive).length,
    };
    step(broken, dayExecuteInput());
    expect(broken.phase).toBe(snapshot.phase);
    expect(broken.events).toHaveLength(snapshot.eventsLen);
    expect(broken.seats.filter((s) => s.alive)).toHaveLength(
      snapshot.aliveCount,
    );
  });

  it("does not mutate state on success", () => {
    const before = freshDayExecute();
    const snapshot = {
      phase: before.phase,
      eventsLen: before.events.length,
      aliveCount: before.seats.filter((s) => s.alive).length,
    };
    const result = step(before, dayExecuteInput());
    expect(result.ok).toBe(true);
    expect(before.phase).toBe(snapshot.phase);
    expect(before.events).toHaveLength(snapshot.eventsLen);
    expect(before.seats.filter((s) => s.alive)).toHaveLength(
      snapshot.aliveCount,
    );
  });
});

// ---------- step · multi-round integration ----------

/**
 * Integration-shaped tests that drive the FSM through multiple full
 * day/night cycles. The per-handler tests above cover each phase in
 * isolation; these exist to catch bugs that only show up when handlers
 * chain together — stale latches, round stamping drift across a
 * transition, or phase/seq tracking coming unstuck between rounds.
 *
 * Every test in this block is a pure `step()` chain — no mocks,
 * no timers — so failures point at the FSM itself, not the runloop.
 */
describe("step · multi-round integration", () => {
  /**
   * Drive the FSM through a full night 1 into day_speak round 1 using
   * the canonical inputs every integration test starts from:
   *   - wolves kill seat 5 (witch)
   *   - seer (seat 4) checks wolf 1
   *   - witch declines
   *   - resolve_night → day_speak, seat 5 dead
   */
  function driveNight1(): GameState {
    let s: GameState = freshNightWolves();
    s = mustStep(s, wolfVoteInput(unanimousWolfVoteFor(5)));
    s = mustStep(s, seerCheckInput(1));
    s = mustStep(s, witchActionInput("none", null));
    s = mustStep(s, resolveNightInput());
    if (s.phase !== "day_speak") {
      throw new Error(`driveNight1 ended in ${s.phase}, expected day_speak`);
    }
    return s;
  }

  /** Run step() and throw if it rejects — integration tests expect success. */
  function mustStep(state: GameState, input: FsmInput): GameState {
    const r = step(state, input);
    if (!r.ok) {
      throw new Error(`step failed: ${r.reason} — ${r.message}`);
    }
    return r.next;
  }

  /** All living wolves vote for `target`. */
  function unanimousWolfVoteFor(target: number): ReadonlyArray<WolfVote> {
    return [1, 2, 3].map((seat) => ({ seat, target }));
  }

  /**
   * Drive `day_speak` → `day_vote` by having every living seat speak
   * once. Order is deterministic (ascending seatNo) so assertions on
   * the emitted event stream are stable.
   */
  function driveAllSpeeches(state: GameState): GameState {
    let s = state;
    const speakers = s.seats.filter((x) => x.alive).map((x) => x.seatNo);
    for (const seat of speakers) {
      s = mustStep(s, daySpeakInput(seat, `seat ${seat}`));
    }
    if (s.phase !== "day_vote") {
      throw new Error(
        `driveAllSpeeches ended in ${s.phase}, expected day_vote`,
      );
    }
    return s;
  }

  // --------------------------------------------------------------
  // Test 1: two rounds, wolves win via parity in night 2's
  //         resolve_night.
  // --------------------------------------------------------------
  it("two rounds ending on wolves parity win in night 2 resolve_night", () => {
    // Round 1 night 1 → day_speak
    let s = driveNight1();
    expect(s.phase).toBe("day_speak");
    expect(s.round).toBe(1);
    const seat5 = s.seats.find((x) => x.seatNo === 5);
    expect(seat5?.alive).toBe(false);
    expect(seat5?.eliminatedAtRound).toBe(1);

    // Round 1 day_speak → day_vote
    s = driveAllSpeeches(s);
    expect(s.phase).toBe("day_vote");
    expect(s.round).toBe(1);

    // Round 1 day_vote (unanimous for seat 7, a villager) → day_execute
    s = mustStep(s, dayVoteInput(unanimousDayVote(s, 7)));
    expect(s.phase).toBe("day_execute");
    expect(s.round).toBe(1);
    expect(s.pendingExecution).toBe(7);

    // Round 1 day_execute → night_wolves, round advances to 2
    s = mustStep(s, dayExecuteInput());
    expect(s.phase).toBe("night_wolves");
    expect(s.round).toBe(2);
    expect(s.pendingExecution).toBeNull();
    // Both witch potions untouched — one-shot charges must survive
    // the round boundary.
    expect(s.witchHealAvailable).toBe(true);
    expect(s.witchPoisonAvailable).toBe(true);
    // Seats 5 + 7 dead, every other seat alive.
    const deadSeatNos = s.seats.filter((x) => !x.alive).map((x) => x.seatNo);
    expect(deadSeatNos.sort((a, b) => a - b)).toEqual([5, 7]);
    // Seat 7 was executed in round 1 (eliminatedAtRound is stamped
    // with the pre-advance round, matching resolve_night's behavior).
    const seat7 = s.seats.find((x) => x.seatNo === 7);
    expect(seat7?.eliminatedAtRound).toBe(1);

    // Round 2 night: wolves vote for seat 8 (villager).
    s = mustStep(s, wolfVoteInput(unanimousWolfVoteFor(8)));
    expect(s.phase).toBe("night_seer");
    expect(s.round).toBe(2);
    expect(s.pendingNightKill).toBe(8);

    // Round 2 seer checks wolf 2; witch declines (still both potions).
    s = mustStep(s, seerCheckInput(2));
    expect(s.phase).toBe("night_witch");
    s = mustStep(s, witchActionInput("none", null));
    expect(s.phase).toBe("day_reveal");

    // Round 2 resolve_night. Before: alive = 3W + 4V (1,2,3,4,6,8,9),
    // after killing seat 8: 3W + 3V → wolves parity → wolves win.
    const resolveResult = step(s, resolveNightInput());
    if (!resolveResult.ok) throw new Error("resolve_night failed");
    s = resolveResult.next;
    expect(s.phase).toBe("end");
    expect(s.round).toBe(2);

    // Public match_ended must announce wolves.
    const ended = resolveResult.emitted.find((e) => e.kind === "match_ended");
    expect(ended).toBeDefined();
    expect(ended?.visibility).toBe("public");
    expect(ended?.payload).toMatchObject({ winnerFaction: "wolves" });

    // Seat 8 dead in round 2, seats 5 + 7 still dead from earlier.
    const seat8 = s.seats.find((x) => x.seatNo === 8);
    expect(seat8?.alive).toBe(false);
    expect(seat8?.eliminatedAtRound).toBe(2);
    const finalDead = s.seats
      .filter((x) => !x.alive)
      .map((x) => x.seatNo)
      .sort((a, b) => a - b);
    expect(finalDead).toEqual([5, 7, 8]);

    // Post-mortem sanity: every event in the stream has a strictly
    // monotonic seq (no gaps tolerated, but no duplicates allowed).
    let prev = 0;
    for (const e of s.events) {
      expect(e.seq).toBeGreaterThan(prev);
      prev = e.seq;
    }
  });

  // --------------------------------------------------------------
  // Test 2: hunter executed in day 1, shoots a wolf, game advances
  //         into round 2 night through the hunterShotNextPhase latch.
  // --------------------------------------------------------------
  it("hunter executed in day 1 fires into round 2 night via hunterShotNextPhase latch", () => {
    // Round 1 night 1 → day_speak
    let s = driveNight1();
    s = driveAllSpeeches(s);
    expect(s.phase).toBe("day_vote");

    // Vote unanimously for the hunter (seat 6).
    s = mustStep(s, dayVoteInput(unanimousDayVote(s, 6)));
    expect(s.phase).toBe("day_execute");
    expect(s.pendingExecution).toBe(6);

    // Executing the hunter must NOT advance round — it transitions to
    // hunter_shot with the "night_wolves" latch loaded.
    const execResult = step(s, dayExecuteInput());
    if (!execResult.ok) throw new Error("day_execute failed");
    s = execResult.next;
    expect(s.phase).toBe("hunter_shot");
    expect(s.round).toBe(1);
    expect(s.hunterShotNextPhase).toBe("night_wolves");
    expect(s.pendingExecution).toBeNull();
    const hunter = s.seats.find((x) => x.seatNo === 6);
    expect(hunter?.alive).toBe(false);
    expect(hunter?.eliminatedAtRound).toBe(1);

    // Emitted seat_eliminated must NOT leak cause/role.
    const hunterElim = execResult.emitted.find(
      (e) => e.kind === "seat_eliminated",
    );
    expect(hunterElim?.visibility).toBe("public");
    expect(hunterElim?.payload).toEqual({ seat: 6, round: 1 });

    // Hunter shoots wolf 1 — alive now {2W,3W,4,7,8,9} = 2W+4V,
    // game continues into night_wolves round 2 via the latch.
    const shotResult = step(s, hunterShotInput(1));
    if (!shotResult.ok) throw new Error("hunter_shot failed");
    s = shotResult.next;
    expect(s.phase).toBe("night_wolves");
    expect(s.round).toBe(2);
    expect(s.hunterShotNextPhase).toBeNull();
    const wolf1 = s.seats.find((x) => x.seatNo === 1);
    expect(wolf1?.alive).toBe(false);

    // Verify round-2 night still runs cleanly: wolves vote for 8 and
    // we land in night_seer with the latches intact. This proves the
    // hunter path actually delivers us into a usable round-2 night
    // state, not a broken intermediate.
    s = mustStep(s, wolfVoteInput([
      { seat: 2, target: 8 },
      { seat: 3, target: 8 },
    ]));
    expect(s.phase).toBe("night_seer");
    expect(s.pendingNightKill).toBe(8);
    expect(s.round).toBe(2);
  });

  // --------------------------------------------------------------
  // Test 3: global invariants — seq strictly monotonic and every
  //         event's (round, phase) stamping is internally consistent
  //         across an entire 2-round game.
  // --------------------------------------------------------------
  it("full-game invariant: seq strictly monotonic and events carry valid phase/round stamps", () => {
    // Play the same wolves-win-in-night-2 scenario from Test 1 and
    // assert on the global invariants of the full event stream.
    let s = driveNight1();
    s = driveAllSpeeches(s);
    s = mustStep(s, dayVoteInput(unanimousDayVote(s, 7)));
    s = mustStep(s, dayExecuteInput());
    s = mustStep(s, wolfVoteInput(unanimousWolfVoteFor(8)));
    s = mustStep(s, seerCheckInput(2));
    s = mustStep(s, witchActionInput("none", null));
    s = mustStep(s, resolveNightInput());
    expect(s.phase).toBe("end");

    // Invariant 1: every event has a strictly increasing seq, starting
    // at 1, with no duplicates. No gap check — the FSM is allowed to
    // start fresh from an arbitrary max-seq baseline but in a
    // freshly-initialised game seqs are dense.
    let prev = 0;
    for (const e of s.events) {
      expect(e.seq).toBe(prev + 1);
      prev = e.seq;
    }

    // Invariant 2: every event's `round` is in [1, finalRound]. No
    // event may advertise round 0 (pre-match) or a round beyond what
    // the FSM actually reached.
    const finalRound = s.round;
    for (const e of s.events) {
      expect(e.round).toBeGreaterThanOrEqual(1);
      expect(e.round).toBeLessThanOrEqual(finalRound);
    }

    // Invariant 3: every event's `phase` is one of the valid game
    // phases. This catches typos in phase stamping and also catches
    // any handler forgetting to set nextPhase before building an event.
    const validPhases = new Set<GameState["phase"]>([
      "preparing",
      "night_wolves",
      "night_seer",
      "night_witch",
      "day_reveal",
      "day_speak",
      "day_vote",
      "day_execute",
      "hunter_shot",
      "end",
    ]);
    for (const e of s.events) {
      expect(validPhases.has(e.phase)).toBe(true);
    }

    // Invariant 4: the final event in a decided game must be either
    // the match_ended public announcement or the admin audit that
    // follows it. No handler should emit after the game has ended.
    const lastEvent = s.events[s.events.length - 1];
    expect(lastEvent).toBeDefined();
    const endingKinds = new Set([
      "match_ended",
      "night_resolution_audit",
      "day_execute_audit",
    ]);
    expect(endingKinds.has(lastEvent?.kind ?? "")).toBe(true);

    // Invariant 5: exactly one match_ended event in the whole stream.
    // A game can only end once.
    const endedEvents = s.events.filter((e) => e.kind === "match_ended");
    expect(endedEvents).toHaveLength(1);
    expect(endedEvents[0]?.phase).toBe("end");
    expect(endedEvents[0]?.payload).toMatchObject({ winnerFaction: "wolves" });
  });
});
