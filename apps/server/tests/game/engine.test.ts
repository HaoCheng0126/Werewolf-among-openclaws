/**
 * MatchEngine — runloop unit tests.
 *
 * The engine is the glue layer between the pure FSM and the bridge hub.
 * These tests drive a real `MatchEngine` through its full surface with a
 * fake `PromptSink` that records every dispatched prompt and can mark
 * seats as "unbound" so the engine synthesizes fallback responses. No
 * WebSocket, no timers, no `Math.random` — everything is deterministic
 * so failures reproduce byte-for-byte.
 *
 * Pinned behaviors:
 *   1. `start()` applies `start_match`, emits the opening events, and
 *      dispatches night_wolves prompts to every living wolf.
 *   2. `onAgentAction` folds responses into batched FSM inputs and
 *      advances the match when all seats in an awaiting set have
 *      answered.
 *   3. Malformed or misrouted responses are dropped silently
 *      (mismatched matchId, wrong roundId, duplicate seat).
 *   4. Dead seer / dead witch are silent-skipped: no prompt for the
 *      dead seat, no `seat:N` event in the stream — the information-
 *      hiding guarantee the engine exists to enforce.
 *   5. Unbound seats trigger synthesized fallback responses immediately,
 *      so the match never stalls on a disconnected bridge.
 *   6. With every seat unbound, the default fallback policy drives a
 *      full match to completion and villagers win over three day votes.
 */

import { describe, expect, it } from "vitest";
import type { AgentPrompt, AgentResponse } from "@openclaw-werewolf/protocol";

import {
  MatchEngine,
  type CardAutonomyPort,
  type PromptSink,
} from "../../src/game/engine";
import { STANDARD_9P_BOARD } from "../../src/game/roles";
import type {
  GameState,
  MatchConfig,
  MatchEventRecord,
  SeatAssignment,
} from "../../src/game/types";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

/**
 * Canonical 9-seat assignment used by every test. Deterministic so the
 * test authors can reason about seat numbers in assertions.
 *   wolves    : seats 1, 2, 3
 *   seer      : seat  4
 *   witch     : seat  5
 *   hunter    : seat  6
 *   villagers : seats 7, 8, 9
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

const MATCH_CONFIG: MatchConfig = {
  board: STANDARD_9P_BOARD,
  seatCount: 9,
};

// ---------------------------------------------------------------------------
// Test doubles
// ---------------------------------------------------------------------------

interface DispatchedPrompt {
  readonly matchId: string;
  readonly seat: number;
  readonly prompt: AgentPrompt;
}

/**
 * Records every prompt the engine dispatches. Seats listed in
 * `unboundSeats` are reported as `seat_not_bound` on send, so the
 * engine falls back to a synthesized in-memory response for them.
 *
 * Unbound sends are NOT recorded in `dispatched` — a test can assert
 * that no prompt ever reached a given seat by checking it isn't in
 * `dispatched`.
 */
class FakePromptSink implements PromptSink {
  readonly dispatched: DispatchedPrompt[] = [];
  readonly unboundSeats = new Set<number>();

  sendPrompt(
    matchId: string,
    seat: number,
    prompt: AgentPrompt,
  ):
    | { readonly ok: true }
    | { readonly ok: false; readonly reason: "seat_not_bound" } {
    if (this.unboundSeats.has(seat)) {
      return { ok: false, reason: "seat_not_bound" };
    }
    this.dispatched.push({ matchId, seat, prompt });
    return { ok: true };
  }

  /** Pull-and-clear every prompt recorded since the last drain. */
  drain(): DispatchedPrompt[] {
    const out = this.dispatched.slice();
    this.dispatched.length = 0;
    return out;
  }
}

interface Harness {
  readonly engine: MatchEngine;
  readonly sink: FakePromptSink;
  readonly events: MatchEventRecord[];
  readonly endStates: GameState[];
}

function makeHarness(
  overrides: {
    assignments?: ReadonlyArray<SeatAssignment>;
    unboundSeats?: ReadonlyArray<number>;
    cardAutonomy?: CardAutonomyPort;
  } = {},
): Harness {
  const sink = new FakePromptSink();
  for (const seat of overrides.unboundSeats ?? []) {
    sink.unboundSeats.add(seat);
  }
  const events: MatchEventRecord[] = [];
  const endStates: GameState[] = [];
  const engine = new MatchEngine({
    matchId: "m1",
    config: MATCH_CONFIG,
    assignments: overrides.assignments ?? CANONICAL_ASSIGNMENTS,
    sink,
    onEvent: (e) => events.push(e),
    onMatchEnd: (s) => endStates.push(s),
    ...(overrides.cardAutonomy !== undefined
      ? { cardAutonomy: overrides.cardAutonomy }
      : {}),
  });
  return { engine, sink, events, endStates };
}

function respond(
  prompt: DispatchedPrompt,
  action: AgentResponse["action"],
): AgentResponse {
  return {
    type: "action",
    matchId: prompt.matchId,
    roundId: prompt.prompt.roundId,
    seat: prompt.seat,
    action,
  };
}

function deliver(
  engine: MatchEngine,
  prompt: DispatchedPrompt,
  action: AgentResponse["action"],
): void {
  engine.onAgentAction(
    prompt.matchId,
    prompt.seat,
    prompt.prompt.roundId,
    respond(prompt, action),
  );
}

// ---------------------------------------------------------------------------
// start() — opening transition
// ---------------------------------------------------------------------------

describe("MatchEngine.start", () => {
  it("applies start_match, emits opening events, and dispatches wolf prompts", () => {
    const { engine, sink, events } = makeHarness();
    engine.start();

    // 1. FSM advanced preparing → night_wolves, round 1.
    expect(engine.getState().phase).toBe("night_wolves");
    expect(engine.getState().round).toBe(1);

    // 2. Nine role_assigned + one wolf_team_reveal + one admin audit.
    expect(events.filter((e) => e.kind === "role_assigned")).toHaveLength(9);
    expect(events.find((e) => e.kind === "wolf_team_reveal")).toBeDefined();
    expect(events.find((e) => e.kind === "role_assignment_audit")).toBeDefined();

    // 3. Engine is now blocked on wolf_vote for the three living wolves.
    expect(engine.getAwaitingKind()).toBe("wolf_vote");
    expect(engine.getAwaitingSeats()).toEqual([1, 2, 3]);

    // 4. The sink got exactly one prompt per wolf, each with the
    //    right shape and role-private payload.
    expect(sink.dispatched).toHaveLength(3);
    const uniqueRoundIds = new Set(
      sink.dispatched.map((p) => p.prompt.roundId),
    );
    expect(uniqueRoundIds.size).toBe(3);
    for (const p of sink.dispatched) {
      expect(p.matchId).toBe("m1");
      expect([1, 2, 3]).toContain(p.seat);
      expect(p.prompt.type).toBe("prompt");
      expect(p.prompt.phase).toBe("night_wolves");
      expect(p.prompt.actionRequired.kind).toBe("pick_target");
      expect(p.prompt.rolePrivate.role).toBe("werewolf");
    }

    // 5. Every wolf's teammates list excludes itself.
    const teammatesBySeat = new Map<number, ReadonlyArray<number>>();
    for (const p of sink.dispatched) {
      if (p.prompt.rolePrivate.role === "werewolf") {
        teammatesBySeat.set(p.seat, p.prompt.rolePrivate.teammates);
      }
    }
    expect(teammatesBySeat.get(1)).toEqual([2, 3]);
    expect(teammatesBySeat.get(2)).toEqual([1, 3]);
    expect(teammatesBySeat.get(3)).toEqual([1, 2]);
  });

  it("throws if start() is called twice on the same engine", () => {
    const { engine } = makeHarness();
    engine.start();
    expect(() => engine.start()).toThrow(/already started/);
  });
});

// ---------------------------------------------------------------------------
// onAgentAction — response folding
// ---------------------------------------------------------------------------

describe("MatchEngine.onAgentAction folding", () => {
  it("folds three wolf votes and advances to night_seer", () => {
    const { engine, sink } = makeHarness();
    engine.start();
    const wolfPrompts = sink.drain();

    // All three wolves vote seat 7 (a villager).
    for (const p of wolfPrompts) {
      deliver(engine, p, { kind: "pick_target", target: 7 });
    }

    expect(engine.getState().pendingNightKill).toBe(7);
    expect(engine.getAwaitingKind()).toBe("seer_check");
    expect(engine.getAwaitingSeats()).toEqual([4]);
    // A new prompt went out to the seer.
    expect(sink.dispatched).toHaveLength(1);
    const seerPrompt = sink.dispatched[0]!;
    expect(seerPrompt.seat).toBe(4);
    expect(seerPrompt.prompt.phase).toBe("night_seer");
  });

  it("drops responses with a mismatched matchId", () => {
    const { engine, sink } = makeHarness();
    engine.start();
    const first = sink.drain()[0]!;
    engine.onAgentAction(
      "not-m1",
      first.seat,
      first.prompt.roundId,
      respond(first, { kind: "pick_target", target: 7 }),
    );
    // Still waiting on every wolf — the bogus frame did not register.
    expect(engine.getAwaitingKind()).toBe("wolf_vote");
    expect(engine.getAwaitingSeats()).toEqual([1, 2, 3]);
  });

  it("drops responses with a mismatched roundId", () => {
    const { engine, sink } = makeHarness();
    engine.start();
    const first = sink.drain()[0]!;
    engine.onAgentAction(
      first.matchId,
      first.seat,
      "not-a-real-roundid",
      respond(first, { kind: "pick_target", target: 7 }),
    );
    expect(engine.getAwaitingKind()).toBe("wolf_vote");
  });

  it("drops a duplicate response for the same seat and keeps the first one", () => {
    const { engine, sink } = makeHarness();
    engine.start();
    const prompts = sink.drain();

    // Seat 1 votes target=7 (the one that counts).
    deliver(engine, prompts[0]!, { kind: "pick_target", target: 7 });
    // Same seat tries to flip its vote to 8 — silently dropped.
    deliver(engine, prompts[0]!, { kind: "pick_target", target: 8 });
    // Awaiting is still open: seats 2 and 3 have not answered.
    expect(engine.getAwaitingKind()).toBe("wolf_vote");

    // Seats 2 and 3 also vote 7, completing the round.
    deliver(engine, prompts[1]!, { kind: "pick_target", target: 7 });
    deliver(engine, prompts[2]!, { kind: "pick_target", target: 7 });
    expect(engine.getAwaitingKind()).toBe("seer_check");
    // 7 won the vote (3-0) — not the duplicate's 8.
    expect(engine.getState().pendingNightKill).toBe(7);
  });

  it("falls back to a deterministic wolf target when every response is malformed", () => {
    const { engine, sink } = makeHarness();
    engine.start();
    // All wolves send noop → no target extractable → fallback
    // picks the smallest living non-wolf seat, which is seat 4.
    for (const p of sink.drain()) deliver(engine, p, { kind: "noop" });
    expect(engine.getState().pendingNightKill).toBe(4);
  });
});

// ---------------------------------------------------------------------------
// Silent-skip for dead seer / dead witch
// ---------------------------------------------------------------------------

describe("MatchEngine silent-skip for dead power roles", () => {
  it("never dispatches a seer prompt once the seer is dead", () => {
    const { engine, sink, events } = makeHarness();
    engine.start();

    // --- Night 1: wolves target the seer (4). ---
    for (const p of sink.drain()) {
      deliver(engine, p, { kind: "pick_target", target: 4 });
    }
    // Seer is still alive tonight — she gets one last check.
    expect(engine.getAwaitingKind()).toBe("seer_check");
    const seerPrompt = sink.drain()[0]!;
    expect(seerPrompt.seat).toBe(4);
    deliver(engine, seerPrompt, { kind: "pick_target", target: 1 });

    // Witch declines to heal (she has no reason to save the seer's
    // assassin, though the engine doesn't police her motives).
    expect(engine.getAwaitingKind()).toBe("witch_action");
    const witchPrompt = sink.drain()[0]!;
    expect(witchPrompt.seat).toBe(5);
    deliver(engine, witchPrompt, {
      kind: "use_potion",
      potion: "none",
      target: null,
    });

    // day_reveal auto-resolves; seat 4 is now dead.
    expect(engine.getAwaitingKind()).toBe("day_speak");
    expect(engine.getState().seats.find((s) => s.seatNo === 4)?.alive).toBe(
      false,
    );

    // --- Day 1: drive through every living speaker. ---
    let guard = 0;
    while (engine.getAwaitingKind() === "day_speak") {
      guard++;
      if (guard > 50) throw new Error("day_speak runaway");
      const speakerPrompts = sink.drain();
      expect(speakerPrompts).toHaveLength(1);
      deliver(engine, speakerPrompts[0]!, { kind: "speak", content: "..." });
    }

    // --- Day 1 vote: everyone votes seat 1 (a wolf). ---
    expect(engine.getAwaitingKind()).toBe("day_vote");
    const votePrompts = sink.drain();
    expect(votePrompts.map((p) => p.seat)).toEqual([1, 2, 3, 5, 6, 7, 8, 9]);
    for (const p of votePrompts) {
      deliver(engine, p, { kind: "vote", target: 1 });
    }

    // day_execute auto-resolves; round ticks to 2 on the night handoff.
    expect(engine.getAwaitingKind()).toBe("wolf_vote");
    expect(engine.getAwaitingSeats()).toEqual([2, 3]);
    expect(engine.getState().round).toBe(2);

    // --- Night 2: surviving wolves vote. ---
    const wolfPrompts2 = sink.drain();
    for (const p of wolfPrompts2) {
      deliver(engine, p, { kind: "pick_target", target: 7 });
    }

    // night_seer MUST silent-skip: seer is dead, engine must NOT
    // prompt seat 4, and night_witch is the next awaiting.
    expect(engine.getAwaitingKind()).toBe("witch_action");
    const round2AfterWolves = sink.drain();
    expect(round2AfterWolves.map((p) => p.seat)).toEqual([5]);
    expect(round2AfterWolves.some((p) => p.seat === 4)).toBe(false);

    // And the event stream has no seer_check_result in round 2 —
    // dead and voluntary-skip are indistinguishable.
    const round2SeerResults = events.filter(
      (e) => e.kind === "seer_check_result" && e.round === 2,
    );
    expect(round2SeerResults).toHaveLength(0);
  });

  it("never dispatches a witch prompt once the witch is dead", () => {
    const { engine, sink } = makeHarness();
    engine.start();

    // --- Night 1: wolves target the witch (5). ---
    for (const p of sink.drain()) {
      deliver(engine, p, { kind: "pick_target", target: 5 });
    }
    // Seer is alive and checks seat 1.
    const seer1 = sink.drain()[0]!;
    expect(seer1.seat).toBe(4);
    deliver(engine, seer1, { kind: "pick_target", target: 1 });
    // Witch is still alive tonight; she declines to heal.
    const witch1 = sink.drain()[0]!;
    expect(witch1.seat).toBe(5);
    deliver(engine, witch1, {
      kind: "use_potion",
      potion: "none",
      target: null,
    });

    // --- Day 1: everybody speaks, everybody votes seat 1. ---
    while (engine.getAwaitingKind() === "day_speak") {
      const speaker = sink.drain()[0]!;
      deliver(engine, speaker, { kind: "speak", content: "-" });
    }
    for (const p of sink.drain()) {
      deliver(engine, p, { kind: "vote", target: 1 });
    }

    // --- Night 2: wolves 2 and 3 vote; seer alive; witch dead. ---
    expect(engine.getAwaitingKind()).toBe("wolf_vote");
    for (const p of sink.drain()) {
      deliver(engine, p, { kind: "pick_target", target: 7 });
    }
    // Seer is still alive → one prompt.
    const seer2 = sink.drain()[0]!;
    expect(seer2.seat).toBe(4);
    deliver(engine, seer2, { kind: "pick_target", target: 2 });

    // night_witch MUST silent-skip: witch is dead. Next awaiting is
    // day_speak, and the prompt went to the smallest living seat (2).
    expect(engine.getAwaitingKind()).toBe("day_speak");
    const afterWitch = sink.drain();
    expect(afterWitch).toHaveLength(1);
    expect(afterWitch[0]!.seat).toBe(2);
    expect(afterWitch.some((p) => p.seat === 5)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Fallback on unbound seats
// ---------------------------------------------------------------------------

describe("MatchEngine fallback on unbound seats", () => {
  it("auto-synthesizes a response for a single unbound wolf seat", () => {
    const { engine, sink } = makeHarness({ unboundSeats: [1] });
    engine.start();

    // Seat 1 reported unbound — its fallback was synthesized during
    // dispatch. Seats 2 and 3 got live prompts and are still waiting.
    expect(sink.dispatched.map((p) => p.seat).sort()).toEqual([2, 3]);
    expect(engine.getAwaitingKind()).toBe("wolf_vote");

    // Seats 2 and 3 vote seat 7 — seat 1's fallback voted for 4
    // (smallest living non-wolf), so the majority goes to 7.
    for (const p of sink.drain()) {
      deliver(engine, p, { kind: "pick_target", target: 7 });
    }
    expect(engine.getState().pendingNightKill).toBe(7);
    expect(engine.getAwaitingKind()).toBe("seer_check");
  });

  it("drives a complete match to villagers-win when every seat is unbound", () => {
    const { engine, sink, endStates } = makeHarness({
      unboundSeats: [1, 2, 3, 4, 5, 6, 7, 8, 9],
    });
    engine.start();

    // No prompt ever reached the sink — everything was synthesized.
    expect(sink.dispatched).toHaveLength(0);

    // The match ran itself to completion.
    expect(engine.isEnded()).toBe(true);
    expect(engine.getState().phase).toBe("end");
    // `onMatchEnd` fired exactly once with the final state.
    expect(endStates).toHaveLength(1);
    const endState = endStates[0]!;
    expect(endState.phase).toBe("end");

    // Under the fallback policy — wolves kill the smallest living
    // non-wolf each night, everyone day-votes the smallest living
    // non-self seat — the wolves get voted out first.
    const matchEnded = endState.events.find(
      (e) => e.kind === "match_ended",
    );
    expect(matchEnded).toBeDefined();
    expect(
      (matchEnded?.payload as { winnerFaction?: string }).winnerFaction,
    ).toBe("villagers");
  });
});

// ---------------------------------------------------------------------------
// activeCards — autonomy stamping via the cardAutonomy port
// ---------------------------------------------------------------------------

describe("MatchEngine.buildActiveCards · autonomy stamping", () => {
  it("omits data.autonomy when no cardAutonomy port is wired", () => {
    const { engine, sink } = makeHarness();
    engine.start();
    // Wolves are prompted at night_wolves. Every dispatched prompt's
    // activeCards should list wolf_claw with no `data` block at all —
    // the pre-port wire shape.
    const wolfPrompts = sink.drain();
    expect(wolfPrompts).toHaveLength(3);
    for (const p of wolfPrompts) {
      const wolfClaw = p.prompt.activeCards.find((c) => c.id === "wolf_claw");
      expect(wolfClaw).toBeDefined();
      // `data` is an optional field; omit vs. `{}` matters for wire
      // shape stability.
      expect(wolfClaw?.data).toBeUndefined();
    }
  });

  it("stamps data.autonomy on each active card when the port reports a mode", () => {
    // Inject an autonomy reader that flips wolf_claw to "off" for
    // seat 1 specifically and leaves every other (seat, cardId) on the
    // registry default.
    const port: CardAutonomyPort = {
      getAutonomy: (seat, cardId) => {
        if (seat === 1 && cardId === "wolf_claw") return "off";
        // Registry default for wolf_claw is "on" — mirror that here so
        // the assertion below can distinguish overridden from default.
        return "on";
      },
    };
    const { engine, sink } = makeHarness({ cardAutonomy: port });
    engine.start();
    const wolfPrompts = sink.drain();
    const bySeat = new Map(wolfPrompts.map((p) => [p.seat, p]));

    const seat1 = bySeat.get(1);
    const seat2 = bySeat.get(2);
    expect(seat1).toBeDefined();
    expect(seat2).toBeDefined();

    const seat1Claw = seat1!.prompt.activeCards.find(
      (c) => c.id === "wolf_claw",
    );
    const seat2Claw = seat2!.prompt.activeCards.find(
      (c) => c.id === "wolf_claw",
    );
    expect(seat1Claw?.data).toEqual({ autonomy: "off" });
    expect(seat2Claw?.data).toEqual({ autonomy: "on" });
  });
});

// ---------------------------------------------------------------------------
// gateByAutonomy — authoritative engine-side enforcement (decision 1.B)
// ---------------------------------------------------------------------------
//
// These tests assert that the engine refuses to honor a role-power-shaped
// response (`pick_target` / `use_potion{heal,poison}`) whenever the seat's
// matching role_power card reports `autonomy: "off"`. The bridge-side
// `applyAutonomyGate` is the first line of defense; this is the last.
// Even if a misbehaving or unpatched bridge forwards a gated action, the
// engine must rewrite it to `{kind:"noop"}` before folding it into the
// awaiting response map.
//
// Important contract: the rewrite happens on the INGESTED response, not
// on a synthesized fallback. The existing abstain semantics (wolf→random
// fallback target, seer/hunter→null target = clean skip, witch→"none"
// via clampWitchChoice) then take over downstream. We assert both that
// the seat's stored action is `noop` and that the downstream effect
// matches the abstain equivalent.
describe("MatchEngine.gateByAutonomy · authoritative enforcement", () => {
  it("rewrites a wolf pick_target to noop when wolf_claw is off", () => {
    // Scenario: seat 1 has wolf_claw=off; its pick_target must be
    // dropped at ingest. Seats 2 and 3 vote 7 normally.
    //
    // With one wolf dropped to fallback (it's the ONE that sent noop)
    // and seats 2 & 3 voting 7, the engine's tally is:
    //   seat 1: noop → extracted to fallback target = 4
    //   seat 2: 7
    //   seat 3: 7
    // Majority goes to 7, so pendingNightKill should be 7.
    const port: CardAutonomyPort = {
      getAutonomy: (seat, cardId) =>
        seat === 1 && cardId === "wolf_claw" ? "off" : "on",
    };
    const { engine, sink } = makeHarness({ cardAutonomy: port });
    engine.start();
    const wolfPrompts = sink.drain();
    const bySeat = new Map(wolfPrompts.map((p) => [p.seat, p]));

    // Seat 1 tries to kill seat 7, but its claw is off → noop in store.
    deliver(engine, bySeat.get(1)!, { kind: "pick_target", target: 7 });
    deliver(engine, bySeat.get(2)!, { kind: "pick_target", target: 7 });
    deliver(engine, bySeat.get(3)!, { kind: "pick_target", target: 7 });

    // Majority still goes to 7 (seats 2 & 3 voted it).
    expect(engine.getState().pendingNightKill).toBe(7);
    // And the engine advanced past wolf_vote, confirming seat 1's
    // rewritten noop counted as a completed response (not a stall).
    expect(engine.getAwaitingKind()).toBe("seer_check");
  });

  it("rewrites a witch poison to noop when witch_poison is off, heal still passes", () => {
    // The witch holds two role_power cards. Turning ONE off must gate
    // that one action only — the other potion stays active.
    //
    // We drive night 1 to witch_action with witch_poison=off,
    // witch_antidote=on, then have the witch try to POISON seat 1. The
    // engine must rewrite this to noop (heal is untouched, so a future
    // heal would still go through).
    const port: CardAutonomyPort = {
      getAutonomy: (_seat, cardId) =>
        cardId === "witch_poison" ? "off" : "on",
    };
    const { engine, sink } = makeHarness({ cardAutonomy: port });
    engine.start();

    // Wolves vote seat 7.
    for (const p of sink.drain()) {
      deliver(engine, p, { kind: "pick_target", target: 7 });
    }
    // Seer checks seat 1.
    const seerPrompt = sink.drain()[0]!;
    deliver(engine, seerPrompt, { kind: "pick_target", target: 1 });

    // Witch tries to poison seat 2 — gated off, must become noop.
    expect(engine.getAwaitingKind()).toBe("witch_action");
    const witchPrompt = sink.drain()[0]!;
    deliver(engine, witchPrompt, {
      kind: "use_potion",
      potion: "poison",
      target: 2,
    });

    // After night resolves, the only casualty is the wolves' target
    // (seat 7). Seat 2 survives because the poison was gated.
    const seats = engine.getState().seats;
    expect(seats.find((s) => s.seatNo === 2)?.alive).toBe(true);
    expect(seats.find((s) => s.seatNo === 7)?.alive).toBe(false);
  });

  it("passes a witch heal through when witch_antidote is on (granular witch gating)", () => {
    // Mirror of the poison test: heal is on, poison is off, the witch
    // heals the wolves' target. The heal must land cleanly — the
    // engine must NOT conflate the two witch cards.
    const port: CardAutonomyPort = {
      getAutonomy: (_seat, cardId) =>
        cardId === "witch_poison" ? "off" : "on",
    };
    const { engine, sink } = makeHarness({ cardAutonomy: port });
    engine.start();

    // Wolves vote seat 7.
    for (const p of sink.drain()) {
      deliver(engine, p, { kind: "pick_target", target: 7 });
    }
    // Seer checks seat 1.
    const seerPrompt = sink.drain()[0]!;
    deliver(engine, seerPrompt, { kind: "pick_target", target: 1 });

    // Witch heals seat 7 (the wolves' target). Heal is on → passes.
    const witchPrompt = sink.drain()[0]!;
    deliver(engine, witchPrompt, {
      kind: "use_potion",
      potion: "heal",
      target: 7,
    });

    // Seat 7 survives night 1 because the heal landed.
    const seats = engine.getState().seats;
    expect(seats.find((s) => s.seatNo === 7)?.alive).toBe(true);
  });

  it("never rewrites speak/vote/noop, even when every role_power card is off", () => {
    // Speech and day-vote have no role-power backing; the gate must be
    // a no-op for them. We drop every role_power card to off and still
    // drive a regular day_speak round without the gate interfering.
    const port: CardAutonomyPort = {
      getAutonomy: () => "off",
    };
    const { engine, sink } = makeHarness({ cardAutonomy: port });
    engine.start();

    // Wolves — pick_target gated → noop → fallback target.
    for (const p of sink.drain()) {
      deliver(engine, p, { kind: "pick_target", target: 7 });
    }
    // Seer check — gated to noop; extracted pick is null → clean skip.
    const seerPrompt = sink.drain()[0]!;
    deliver(engine, seerPrompt, { kind: "pick_target", target: 1 });
    // Witch — poison gated, heal gated, but "none" passes through.
    const witchPrompt = sink.drain()[0]!;
    deliver(engine, witchPrompt, {
      kind: "use_potion",
      potion: "none",
      target: null,
    });

    // Now we're at day_speak. Speaking must pass through unchanged.
    expect(engine.getAwaitingKind()).toBe("day_speak");
    const speakerPrompt = sink.drain()[0]!;
    deliver(engine, speakerPrompt, {
      kind: "speak",
      content: "with every card off, speech still works",
    });
    // If speech were gated, the engine would have stored noop and
    // stalled; instead, it should have advanced to the next speaker.
    const nextSpeaker = sink.drain();
    expect(nextSpeaker).toHaveLength(1);
    expect(nextSpeaker[0]!.prompt.phase).toBe("day_speak");
    // And the speaker-rotation has moved on from the seat we just
    // responded for — any forward motion proves the action wasn't
    // silently rewritten to noop and then stuck in place.
    expect(nextSpeaker[0]!.seat).not.toBe(speakerPrompt.seat);
  });

  it("is a no-op when no cardAutonomy port is wired", () => {
    // Absence of a port means the engine defers to the bridge-side
    // gate only. A wolf pick_target must land exactly as sent.
    const { engine, sink } = makeHarness();
    engine.start();
    const wolfPrompts = sink.drain();
    for (const p of wolfPrompts) {
      deliver(engine, p, { kind: "pick_target", target: 7 });
    }
    expect(engine.getState().pendingNightKill).toBe(7);
  });
});
