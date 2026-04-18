/**
 * End-to-end · fake bridge full match.
 *
 * Drives the pure FSM through a complete match using a seeded random
 * policy in place of a real `openclaw` agent. The point isn't to test
 * specific game outcomes (the unit tests already pin those); it's to
 * prove that the FSM composes cleanly under arbitrary-but-valid input
 * sequences. Bugs in phase chaining, stale latches, and round
 * bookkeeping tend to hide until you run the whole pipeline with
 * different orderings and branches.
 *
 * Every test here is pure `step()` on pure state — no WebSocket, no
 * timers, no `Math.random`. Determinism is provided by a mulberry32
 * PRNG seeded per test case so failures reproduce byte-for-byte.
 *
 * The driver only ever produces inputs the FSM will accept, so any
 * `ok: false` from `step()` is a real FSM bug (either a bad rejection
 * or a broken precondition), not a driver mistake. The driver throws
 * with the seed and step index when that happens.
 */

import { describe, expect, it } from "vitest";
import type {
  DayVote,
  FsmInput,
  GameState,
  SeatAssignment,
  WolfVote,
} from "../../src/game/types";
import { STANDARD_9P_BOARD } from "../../src/game/roles";
import { createInitialState, step } from "../../src/game/fsm";

// ---------- constants ----------

/**
 * Hard ceiling on how many `step()` calls one match may consume. A
 * 9-seat standard board needs ~15 steps per full cycle (night inputs +
 * 8 speeches + vote + execute) and can run at most 9 cycles before
 * somebody wins, so 200 is already a 2x safety margin. We set it to
 * 500 to absorb hunter_shot side-trips and random skips without ever
 * letting a buggy driver wedge the test runner.
 */
const MAX_STEPS = 500;

/** Number of distinct seeds driven end-to-end with full assertions. */
const DETAILED_SEED_COUNT = 20;

/**
 * Number of distinct seeds driven end-to-end as a "shotgun" (only
 * terminate-without-throwing is asserted). Large enough to exercise
 * rare branches (dead seer, witch healing herself, hunter shooting
 * into parity) without turning this into a slow test.
 */
const SHOTGUN_SEED_COUNT = 200;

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

// ---------- seeded PRNG ----------

/**
 * mulberry32 — a tiny 32-bit deterministic PRNG. Good enough for test
 * scheduling; we don't need cryptographic strength. The caller offsets
 * the seed before calling so each test-case index produces a distinct
 * stream (mulberry32 degenerates slightly at seed=0).
 */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---------- driver ----------

interface MatchRun {
  readonly finalState: GameState;
  readonly steps: number;
  readonly inputsApplied: ReadonlyArray<FsmInput>;
}

/**
 * Play one full match end-to-end with a random (but seeded) policy.
 * Throws on three failure modes:
 *   1. The FSM rejects an input the driver thought was valid.
 *      (Both sides agree on the validation surface — the FSM's
 *      `StepError` set — so this is a real FSM bug.)
 *   2. The match fails to reach `end` within `MAX_STEPS`.
 *   3. A phase branch has no valid input (driver bug — surfaces as
 *      an explicit throw with the phase name).
 */
function playRandomMatch(seed: number): MatchRun {
  // Offset the seed so test-case indices map 1:1 to distinct streams.
  const rand = mulberry32(seed * 2654435761 + 1);
  const pickFrom = <T>(arr: ReadonlyArray<T>): T => {
    if (arr.length === 0) {
      throw new Error("pickFrom: empty array — driver contract bug");
    }
    const i = Math.floor(rand() * arr.length);
    // Safe: we just bounds-checked.
    return arr[i] as T;
  };
  const maybe = (p: number): boolean => rand() < p;

  let state = createInitialState("e2e_fake_bridge", {
    board: STANDARD_9P_BOARD,
    seatCount: 9,
  });

  // 1. start_match is always the first step and always deterministic.
  const startResult = step(state, {
    kind: "start_match",
    assignments: CANONICAL_ASSIGNMENTS,
  });
  if (!startResult.ok) {
    throw new Error(
      `seed=${seed}: start_match rejected — ${startResult.message}`,
    );
  }
  state = startResult.next;

  const inputsApplied: FsmInput[] = [];

  // 2. Loop until phase=end, bounded by MAX_STEPS.
  for (let stepIdx = 0; stepIdx < MAX_STEPS; stepIdx++) {
    if (state.phase === "end") {
      return { finalState: state, steps: stepIdx + 1, inputsApplied };
    }

    const input = pickInput(state, pickFrom, maybe);
    inputsApplied.push(input);
    const result = step(state, input);
    if (!result.ok) {
      throw new Error(
        `seed=${seed} step ${stepIdx} phase=${state.phase}: ` +
          `FSM rejected ${input.kind} — ${result.reason}: ${result.message}`,
      );
    }
    state = result.next;
  }

  throw new Error(
    `seed=${seed}: match did not reach 'end' within ${MAX_STEPS} steps ` +
      `(final phase=${state.phase}, round=${state.round})`,
  );
}

/**
 * Choose a valid input for the current phase. The key contract: every
 * path here must hand the FSM something it will accept. If the FSM's
 * validation surface changes, this function must change in lockstep —
 * there is no "best effort" behavior; rejections are fatal.
 */
function pickInput(
  state: GameState,
  pickFrom: <T>(arr: ReadonlyArray<T>) => T,
  maybe: (p: number) => boolean,
): FsmInput {
  const living = state.seats.filter((s) => s.alive);
  const livingNos = living.map((s) => s.seatNo);
  const livingWolves = living.filter((s) => s.faction === "wolves");
  const livingNonWolves = living.filter((s) => s.faction !== "wolves");

  switch (state.phase) {
    case "night_wolves": {
      // All living wolves vote unanimously for one random living
      // non-wolf (falling back to any living seat, which would already
      // be an unusual state the FSM still has to tolerate).
      const pool = livingNonWolves.length > 0 ? livingNonWolves : living;
      const target = pickFrom(pool).seatNo;
      const votes: WolfVote[] = livingWolves.map((w) => ({
        seat: w.seatNo,
        target,
      }));
      return { kind: "wolf_vote", votes };
    }

    case "night_seer": {
      const seer = state.seats.find((s) => s.role === "seer");
      // Dead or missing seer: the engine must still send a null check
      // so the phase advances (and so the event stream doesn't leak
      // seer aliveness).
      if (!seer || !seer.alive) {
        return { kind: "seer_check", target: null };
      }
      // Living seer: 20% voluntary skip, 80% pick a random living
      // target (self-check is allowed by the FSM and is useful random
      // coverage).
      if (maybe(0.2)) {
        return { kind: "seer_check", target: null };
      }
      return { kind: "seer_check", target: pickFrom(living).seatNo };
    }

    case "night_witch": {
      const witch = state.seats.find((s) => s.role === "witch");
      const witchAlive = !!witch && witch.alive;

      // Dead witch: only the silent skip form is accepted.
      if (!witchAlive) {
        return { kind: "witch_action", potion: "none", target: null };
      }

      // Alive witch: build the action menu from what's actually
      // available. "none" is always present. "heal" is present when
      // the charge is live AND there's a pending wolf kill to cancel
      // (the FSM rejects a heal with no target). "poison" is present
      // whenever the charge is live.
      type WitchAction =
        | { kind: "none" }
        | { kind: "heal"; target: number }
        | { kind: "poison"; target: number };

      const actions: WitchAction[] = [{ kind: "none" }];
      if (state.witchHealAvailable && state.pendingNightKill !== null) {
        actions.push({ kind: "heal", target: state.pendingNightKill });
      }
      if (state.witchPoisonAvailable) {
        // Prefer poisoning a wolf when possible — this keeps games
        // bounded in length by putting pressure on the wolf faction,
        // and it's the choice a real agent would usually make.
        const poisonPool = livingWolves.length > 0 ? livingWolves : living;
        const poisonTarget = pickFrom(poisonPool).seatNo;
        actions.push({ kind: "poison", target: poisonTarget });
      }

      const chosen = pickFrom(actions);
      if (chosen.kind === "none") {
        return { kind: "witch_action", potion: "none", target: null };
      }
      return {
        kind: "witch_action",
        potion: chosen.kind,
        target: chosen.target,
      };
    }

    case "day_reveal":
      // No-parameter phase pump.
      return { kind: "resolve_night" };

    case "day_speak": {
      // Derive the set of seats that have already spoken this round
      // from the event stream — the same technique the FSM's own
      // handler uses, so we can't drift from its notion of "spoken".
      const spoken = new Set<number>();
      for (const e of state.events) {
        if (e.kind !== "day_speech") continue;
        if (e.round !== state.round) continue;
        const seatField = e.payload["seat"];
        if (typeof seatField === "number") {
          spoken.add(seatField);
        }
      }
      const pending = livingNos
        .filter((n) => !spoken.has(n))
        .sort((a, b) => a - b);
      if (pending.length === 0) {
        // Should never happen: if every living seat has spoken, the
        // FSM should already be in `day_vote`. Surface explicitly.
        throw new Error(
          `day_speak driver: no pending speakers but phase is still ` +
            `day_speak (round=${state.round})`,
        );
      }
      const nextSpeaker = pending[0] as number;
      return {
        kind: "day_speak",
        seat: nextSpeaker,
        content: `seed speech seat ${nextSpeaker}`,
      };
    }

    case "day_vote": {
      // Strict coverage: one vote per living seat, living targets
      // only. We pick each voter's target uniformly at random from
      // the living set.
      const votes: DayVote[] = living.map((s) => ({
        seat: s.seatNo,
        target: pickFrom(living).seatNo,
      }));
      return { kind: "day_vote", votes };
    }

    case "day_execute":
      return { kind: "day_execute" };

    case "hunter_shot": {
      // 10% voluntary skip, 90% fire at a random living seat. Living
      // should never be empty in hunter_shot (the hunter is dead, but
      // at least one wolf must be alive for the game to have reached
      // this phase at all), but we defend against the edge case.
      if (living.length === 0) {
        return { kind: "hunter_shot", target: null };
      }
      if (maybe(0.1)) {
        return { kind: "hunter_shot", target: null };
      }
      return { kind: "hunter_shot", target: pickFrom(living).seatNo };
    }

    case "preparing":
      throw new Error(
        "driver reached 'preparing' mid-match — FSM invariant broken",
      );

    case "end":
      throw new Error(
        "driver called into 'end' — outer loop should have exited",
      );
  }
}

// ---------- tests ----------

describe("e2e · fake bridge · full match", () => {
  it.each(
    Array.from({ length: DETAILED_SEED_COUNT }, (_, i) => [i + 1]),
  )(
    "seed %i: a seeded random policy reaches a decided end state",
    (seed) => {
      const run = playRandomMatch(seed);
      const s = run.finalState;

      // 1. Phase must be `end`.
      expect(s.phase).toBe("end");

      // 2. Exactly one `match_ended` event and it names a valid winner.
      const endedEvents = s.events.filter((e) => e.kind === "match_ended");
      expect(endedEvents).toHaveLength(1);
      const winnerFaction = endedEvents[0]?.payload["winnerFaction"];
      expect(
        winnerFaction === "villagers" || winnerFaction === "wolves",
      ).toBe(true);

      // 3. Seq strictly monotonic (dense +1, no gaps, no duplicates).
      let prev = 0;
      for (const e of s.events) {
        expect(e.seq).toBe(prev + 1);
        prev = e.seq;
      }

      // 4. Round within a sane bound for a 9-seat game. A degenerate
      //    game can't drag past round 9 — each cycle removes at least
      //    one seat, and the board starts with 9.
      expect(s.round).toBeGreaterThanOrEqual(1);
      expect(s.round).toBeLessThanOrEqual(9);

      // 5. Win claim must match the final seat census.
      let aliveWolves = 0;
      let aliveVillagers = 0;
      for (const seat of s.seats) {
        if (!seat.alive) continue;
        if (seat.faction === "wolves") aliveWolves++;
        else aliveVillagers++;
      }
      if (winnerFaction === "villagers") {
        expect(aliveWolves).toBe(0);
      } else {
        // Wolves win on parity or better.
        expect(aliveWolves).toBeGreaterThanOrEqual(aliveVillagers);
        expect(aliveWolves).toBeGreaterThan(0);
      }

      // 6. All cross-phase latches are cleared in `end`.
      expect(s.pendingNightKill).toBeNull();
      expect(s.pendingPoisonKill).toBeNull();
      expect(s.pendingExecution).toBeNull();
      expect(s.hunterShotNextPhase).toBeNull();

      // 7. Step budget was respected.
      expect(run.steps).toBeLessThanOrEqual(MAX_STEPS);
    },
  );

  it(`shotgun: ${SHOTGUN_SEED_COUNT} seeds all terminate without FSM rejection`, () => {
    // Low-assertion fuzz run. The per-seed detailed suite above
    // already pins the invariants; this test exists to exercise a
    // much wider seed range and would fail loudly (with the bad seed
    // in the error message) the moment any combination of branches
    // produces an unexpected rejection.
    for (let seed = 1; seed <= SHOTGUN_SEED_COUNT; seed++) {
      const run = playRandomMatch(seed);
      if (run.finalState.phase !== "end") {
        throw new Error(
          `seed=${seed}: shotgun run did not reach end ` +
            `(phase=${run.finalState.phase})`,
        );
      }
    }
  });

  it("is fully deterministic across runs for the same seed", () => {
    // Same seed, different runs must produce identical final states
    // and identical input sequences. This is the property that lets a
    // failing seed be reproduced byte-for-byte.
    const a = playRandomMatch(42);
    const b = playRandomMatch(42);
    expect(a.finalState.phase).toBe(b.finalState.phase);
    expect(a.finalState.round).toBe(b.finalState.round);
    expect(a.finalState.events.length).toBe(b.finalState.events.length);
    expect(a.steps).toBe(b.steps);
    expect(a.inputsApplied).toEqual(b.inputsApplied);
    // Event-by-event equality: same seqs, same kinds, same visibilities.
    for (let i = 0; i < a.finalState.events.length; i++) {
      const ea = a.finalState.events[i];
      const eb = b.finalState.events[i];
      expect(ea?.seq).toBe(eb?.seq);
      expect(ea?.kind).toBe(eb?.kind);
      expect(ea?.visibility).toBe(eb?.visibility);
      expect(ea?.phase).toBe(eb?.phase);
      expect(ea?.round).toBe(eb?.round);
    }
  });

  it("produces both villager and wolf wins across a range of seeds", () => {
    // Sanity check that the driver's branching actually explores both
    // factions. If one side never wins across 100 seeds, the driver or
    // the FSM is biased and the other tests above would be hiding it.
    const winners = new Set<string>();
    for (let seed = 1; seed <= 100; seed++) {
      const run = playRandomMatch(seed);
      const ended = run.finalState.events.find(
        (e) => e.kind === "match_ended",
      );
      const w = ended?.payload["winnerFaction"];
      if (typeof w === "string") winners.add(w);
      if (winners.size === 2) break;
    }
    expect(winners.has("villagers")).toBe(true);
    expect(winners.has("wolves")).toBe(true);
  });
});
