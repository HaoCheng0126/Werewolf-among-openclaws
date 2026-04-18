/**
 * DemoMatchCoordinator — isolated unit coverage.
 *
 * The coordinator is already exercised end-to-end by
 * `tests/e2e/live-server-match.test.ts`, but that test boots a real HTTP
 * server and spawns 9 FakeBridges over WebSocket. This file covers the
 * coordinator's own contract in isolation — no sockets, no fake bridges,
 * no live server — so regressions in the registry/dispatcher/sink glue
 * are caught at the fast unit tier.
 *
 * What we cover:
 *   1. `validateJoin` — happy path + every structured rejection reason
 *   2. `attachAgentHub` — double-attach is a hard error
 *   3. `sendPrompt` — proxies to the hub; returns `seat_not_bound` when
 *      no hub is attached yet (important: engine falls back to a
 *      synthesized policy in that case, so a dropped hub must NOT
 *      silently hang the match)
 *   4. `maybeStartEngine` — deferred one microtask, only fires after
 *      every seat has bound
 *   5. `viewerForSeat` — pre-start uses the pre-shuffled assignments;
 *      returns null for unknown seats; tracks live state post-start
 *   6. `onMatchEnd` → `broadcastMatchEnd` — the coordinator walks its
 *      event tail to extract the winner, then fans out over the hub
 *
 * Test construction notes:
 *   - We use a real `AgentHubRouter` with the coordinator as both
 *     registry and dispatcher. No bridges ever connect, so the hub's
 *     `sendPrompt` always returns `seat_not_bound` and the engine falls
 *     back to its default policy — which means once all 9 seats bind
 *     the engine plays the entire match to completion synchronously
 *     (after the `queueMicrotask` defer). That lets us reach the
 *     `match_started` validateJoin rejection and the `onMatchEnd` hook
 *     without spinning a socket.
 *   - The engine's fallback policy is deterministic given pinned seat
 *     assignments, so `winnerFaction` is stable across test runs.
 */

import { describe, expect, it, beforeEach, vi } from "vitest";

import {
  DemoMatchCoordinator,
  type JoinCodeEntry,
} from "../../src/bus/demo-coordinator";
import { AgentHubRouter } from "../../src/bus/agent-hub";
import { SpectateHubRouter } from "../../src/bus/spectate-hub";
import { STANDARD_9P_BOARD } from "../../src/game/roles";
import type { MatchConfig, SeatAssignment } from "../../src/game/types";
import type { AgentPrompt, AgentResponse } from "@openclaw-werewolf/protocol";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const MATCH_ID = "m-demo";
const AUTH_TOKEN = "demo-bridge-dev-auth-token-00000";

/**
 * Canonical 9-seat shuffle used across these tests. Matches the role
 * multiset in `STANDARD_9P_BOARD` (3 wolves / seer / witch / hunter /
 * 3 villagers) so the engine's `start_match` input validates.
 */
const ASSIGNMENTS: ReadonlyArray<SeatAssignment> = [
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

const CONFIG: MatchConfig = {
  board: STANDARD_9P_BOARD,
  seatCount: ASSIGNMENTS.length,
};

function buildJoinCodes(): ReadonlyMap<string, JoinCodeEntry> {
  const map = new Map<string, JoinCodeEntry>();
  for (const a of ASSIGNMENTS) {
    map.set(`seat-${a.seatNo}`, { seat: a.seatNo, authToken: AUTH_TOKEN });
  }
  return map;
}

interface Harness {
  readonly coordinator: DemoMatchCoordinator;
  readonly agentHub: AgentHubRouter;
  readonly spectateHub: SpectateHubRouter;
}

function makeHarness(): Harness {
  const spectateHub = new SpectateHubRouter();
  const coordinator = new DemoMatchCoordinator({
    matchId: MATCH_ID,
    config: CONFIG,
    assignments: ASSIGNMENTS,
    joinCodes: buildJoinCodes(),
    spectateHub,
  });
  const agentHub = new AgentHubRouter({
    registry: coordinator,
    dispatcher: coordinator,
  });
  coordinator.attachAgentHub(agentHub);
  return { coordinator, agentHub, spectateHub };
}

/**
 * Bind every seat through `validateJoin`. Does NOT flush the start
 * microtask — callers that need the engine to actually start must
 * `await Promise.resolve()` themselves.
 */
function bindEverySeat(coordinator: DemoMatchCoordinator): void {
  for (const a of ASSIGNMENTS) {
    const result = coordinator.validateJoin(`seat-${a.seatNo}`, AUTH_TOKEN);
    expect(result.ok).toBe(true);
  }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("DemoMatchCoordinator · validateJoin", () => {
  let harness: Harness;
  beforeEach(() => {
    harness = makeHarness();
  });

  it("accepts a valid join and returns the authoritative (matchId, seat)", () => {
    const result = harness.coordinator.validateJoin("seat-4", AUTH_TOKEN);
    expect(result).toEqual({ ok: true, matchId: MATCH_ID, seat: 4 });
  });

  it("rejects an unknown join code", () => {
    const result = harness.coordinator.validateJoin("nope", AUTH_TOKEN);
    expect(result).toEqual({ ok: false, reason: "unknown_join" });
  });

  it("rejects a mismatched auth token", () => {
    const result = harness.coordinator.validateJoin("seat-4", "wrong-token");
    expect(result).toEqual({ ok: false, reason: "bad_auth" });
  });

  it("rejects a second bind to the same seat", () => {
    const first = harness.coordinator.validateJoin("seat-4", AUTH_TOKEN);
    expect(first.ok).toBe(true);
    const second = harness.coordinator.validateJoin("seat-4", AUTH_TOKEN);
    expect(second).toEqual({ ok: false, reason: "seat_taken" });
  });

  it("rejects every join once the engine has started", async () => {
    bindEverySeat(harness.coordinator);
    // queueMicrotask defers engine.start() to the next microtask tick,
    // so we yield once before asserting the `started` flag.
    await Promise.resolve();
    expect(harness.coordinator.isStarted()).toBe(true);

    const result = harness.coordinator.validateJoin("seat-4", AUTH_TOKEN);
    expect(result).toEqual({ ok: false, reason: "match_started" });
  });
});

describe("DemoMatchCoordinator · attachAgentHub", () => {
  it("rejects a second attachment attempt", () => {
    const spectateHub = new SpectateHubRouter();
    const coordinator = new DemoMatchCoordinator({
      matchId: MATCH_ID,
      config: CONFIG,
      assignments: ASSIGNMENTS,
      joinCodes: buildJoinCodes(),
      spectateHub,
    });
    const hub1 = new AgentHubRouter({
      registry: coordinator,
      dispatcher: coordinator,
    });
    coordinator.attachAgentHub(hub1);

    const hub2 = new AgentHubRouter({
      registry: coordinator,
      dispatcher: coordinator,
    });
    expect(() => coordinator.attachAgentHub(hub2)).toThrow(
      /agent hub already attached/,
    );
  });
});

describe("DemoMatchCoordinator · sendPrompt proxy", () => {
  function makePrompt(): AgentPrompt {
    return {
      type: "prompt",
      matchId: MATCH_ID,
      roundId: "r-1",
      seat: 1,
      phase: "night_wolves",
      rolePrivate: { role: "werewolf", teammates: [2, 3] },
      publicState: {
        day: 1,
        alive: [1, 2, 3, 4, 5, 6, 7, 8, 9],
        transcripts: [],
        events: [],
      },
      activeCards: [],
      actionRequired: {
        kind: "pick_target",
        options: [1, 2],
        maxTokens: 800,
        deadlineMs: 30_000,
      },
    };
  }

  it("returns seat_not_bound when no agent hub is attached", () => {
    // Skip attachAgentHub on purpose — this is the "hub not yet wired"
    // failure mode. Engines that call sendPrompt before attachment
    // must not silently lose prompts; they must see an explicit
    // fallback signal so the match still progresses.
    const spectateHub = new SpectateHubRouter();
    const coordinator = new DemoMatchCoordinator({
      matchId: MATCH_ID,
      config: CONFIG,
      assignments: ASSIGNMENTS,
      joinCodes: buildJoinCodes(),
      spectateHub,
    });

    const result = coordinator.sendPrompt(MATCH_ID, 1, makePrompt());
    expect(result).toEqual({ ok: false, reason: "seat_not_bound" });
  });

  it("proxies to the attached agent hub", () => {
    const harness = makeHarness();
    const spy = vi
      .spyOn(harness.agentHub, "sendPrompt")
      .mockReturnValue({ ok: true });

    const prompt = makePrompt();
    const result = harness.coordinator.sendPrompt(MATCH_ID, 1, prompt);
    expect(result).toEqual({ ok: true });
    expect(spy).toHaveBeenCalledWith(MATCH_ID, 1, prompt);
  });
});

describe("DemoMatchCoordinator · maybeStartEngine", () => {
  it("does not start the engine until every seat has bound", () => {
    const harness = makeHarness();

    // Bind 8 of 9 seats — the engine must stay in `preparing`.
    for (let i = 0; i < ASSIGNMENTS.length - 1; i += 1) {
      const a = ASSIGNMENTS[i]!;
      harness.coordinator.validateJoin(`seat-${a.seatNo}`, AUTH_TOKEN);
    }
    expect(harness.coordinator.isStarted()).toBe(false);
    expect(harness.coordinator.isEnded()).toBe(false);
  });

  it("defers engine.start() by one microtask after the final bind", async () => {
    const harness = makeHarness();
    bindEverySeat(harness.coordinator);
    // Synchronously after the 9th bind the coordinator has already
    // flagged `started=true` (so duplicate joins are rejected) but
    // the engine.start() call is still queued on the microtask tick.
    // After the microtask runs, the match actually starts.
    expect(harness.coordinator.isStarted()).toBe(true);
    await Promise.resolve();
    // With no real bridges, the engine's synthesized fallback policy
    // runs a full match synchronously inside start(). By the time we
    // observe the state, the match has reached `phase=end`.
    expect(harness.coordinator.isEnded()).toBe(true);
  });
});

describe("DemoMatchCoordinator · viewerForSeat", () => {
  let harness: Harness;
  beforeEach(() => {
    harness = makeHarness();
  });

  it("resolves faction from pre-shuffled assignments before engine start", () => {
    const wolf = harness.coordinator.viewerForSeat(1);
    expect(wolf).toEqual({ seat: 1, alive: true, faction: "wolves" });

    const seer = harness.coordinator.viewerForSeat(4);
    expect(seer).toEqual({ seat: 4, alive: true, faction: "villagers" });

    const villager = harness.coordinator.viewerForSeat(9);
    expect(villager).toEqual({ seat: 9, alive: true, faction: "villagers" });
  });

  it("returns null for a seat outside the assignment set", () => {
    expect(harness.coordinator.viewerForSeat(0)).toBeNull();
    expect(harness.coordinator.viewerForSeat(10)).toBeNull();
  });

  it("tracks alive/faction from live state after the engine has run", async () => {
    bindEverySeat(harness.coordinator);
    await Promise.resolve();
    expect(harness.coordinator.isEnded()).toBe(true);

    // At end-of-match some seats have been eliminated. The viewer
    // lookup should reflect the live seat state, not the
    // pre-shuffled assignments.
    const live = harness.coordinator.viewerForSeat(1);
    expect(live).not.toBeNull();
    expect(typeof live!.alive).toBe("boolean");
    expect(live!.faction).toBe("wolves");
  });
});

describe("DemoMatchCoordinator · onMatchEnd → broadcastMatchEnd", () => {
  it("broadcasts match_end with the winner extracted from the event log", async () => {
    const harness = makeHarness();
    const spy = vi.spyOn(harness.agentHub, "broadcastMatchEnd");

    bindEverySeat(harness.coordinator);
    await Promise.resolve();

    expect(harness.coordinator.isEnded()).toBe(true);
    expect(spy).toHaveBeenCalledTimes(1);
    const [matchId, winner] = spy.mock.calls[0]!;
    expect(matchId).toBe(MATCH_ID);
    expect(winner === "wolves" || winner === "villagers").toBe(true);
  });
});

describe("DemoMatchCoordinator · card play (authorizeSeat, getHand, playCard)", () => {
  function makeHarnessWithCardRng(): Harness {
    const spectateHub = new SpectateHubRouter();
    const coordinator = new DemoMatchCoordinator({
      matchId: MATCH_ID,
      config: CONFIG,
      assignments: ASSIGNMENTS,
      joinCodes: buildJoinCodes(),
      spectateHub,
      cardRng: () => 0, // deterministic hand composition
    });
    const agentHub = new AgentHubRouter({
      registry: coordinator,
      dispatcher: coordinator,
    });
    coordinator.attachAgentHub(agentHub);
    return { coordinator, agentHub, spectateHub };
  }

  it("authorizeSeat returns true for the registered (seat, token)", () => {
    const { coordinator } = makeHarnessWithCardRng();
    expect(coordinator.authorizeSeat(1, AUTH_TOKEN)).toBe(true);
    expect(coordinator.authorizeSeat(9, AUTH_TOKEN)).toBe(true);
  });

  it("authorizeSeat rejects an unknown seat or wrong token", () => {
    const { coordinator } = makeHarnessWithCardRng();
    expect(coordinator.authorizeSeat(42, AUTH_TOKEN)).toBe(false);
    expect(coordinator.authorizeSeat(1, "bogus-token-xxxxxxxxxxxxxxxxx")).toBe(
      false,
    );
  });

  it("getHand returns a non-empty hand for every seat at match start", () => {
    const { coordinator } = makeHarnessWithCardRng();
    for (const a of ASSIGNMENTS) {
      const hand = coordinator.getHand(a.seatNo);
      expect(hand.length).toBeGreaterThan(0);
    }
  });

  it("playCard rejects a request with a bad auth token as 'not_owner'", () => {
    const { coordinator } = makeHarnessWithCardRng();
    const result = coordinator.playCard({
      seat: 1,
      authToken: "wrong-token-xxxxxxxxxxxxxxxxx",
      cardId: "word_limit",
      target: 2,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe("not_owner");
    }
  });

  it("playCard rejects a request before the match has started", () => {
    const { coordinator } = makeHarnessWithCardRng();
    const result = coordinator.playCard({
      seat: 1,
      authToken: AUTH_TOKEN,
      cardId: "word_limit",
      target: 2,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe("match_not_started");
    }
  });

  it("playCard rejects a request after the match has ended", async () => {
    const { coordinator } = makeHarnessWithCardRng();
    bindEverySeat(coordinator);
    await Promise.resolve();
    expect(coordinator.isEnded()).toBe(true);

    const result = coordinator.playCard({
      seat: 1,
      authToken: AUTH_TOKEN,
      cardId: "word_limit",
      target: 2,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe("match_ended");
    }
  });
});

describe("DemoMatchCoordinator · onAgentAction forwarding", () => {
  it("forwards agent actions into the engine even for non-pending rounds", () => {
    const harness = makeHarness();
    // No awaiting set before start — the engine silently drops the
    // action. The point of this test is to prove that the coordinator
    // delegates to the engine's onAgentAction (which has its own
    // "not for us" drop logic) without throwing.
    const response: AgentResponse = {
      type: "action",
      matchId: MATCH_ID,
      roundId: "stale-round",
      seat: 1,
      action: { kind: "noop" },
    };
    expect(() =>
      harness.coordinator.onAgentAction(MATCH_ID, 1, "stale-round", response),
    ).not.toThrow();
  });
});

// ---------------------------------------------------------------------------
// Card autonomy toggle — step (c) plumbing
// ---------------------------------------------------------------------------

describe("DemoMatchCoordinator · setCardAutonomy / getCardAutonomyEntries", () => {
  /**
   * Build a harness without binding any seats. The card inventory is
   * populated at coordinator construction (derived from `assignments`),
   * so per-seat hands are already available before the engine has
   * started — and `setCardAutonomy` explicitly allows pre-start toggles.
   *
   * Returns a seat + (cardInHand, cardNotInHand) pair so the
   * "not_in_hand" branch can be tested against a card the seat does
   * NOT hold. Walks `ASSIGNMENTS` deterministically — seat 1 is a
   * werewolf so always holds `wolf_claw`, and at least one card from
   * the candidate list below will be missing from any 2-card hand.
   */
  function preparedHarness(): {
    readonly harness: Harness;
    readonly seat: number;
    readonly cardInHand: string;
    readonly cardNotInHand: string;
  } {
    const harness = makeHarness();

    let seat = 0;
    let cardInHand = "";
    let cardNotInHand = "";
    for (const a of ASSIGNMENTS) {
      const entries = harness.coordinator.getCardAutonomyEntries(a.seatNo);
      if (entries.length === 0) continue;
      seat = a.seatNo;
      cardInHand = entries[0]!.cardId;
      for (const candidate of [
        "amnesia",
        "downgrade",
        "overclock",
        "mute",
        "word_limit",
        "wind_reverse",
        "wolf_claw",
      ] as const) {
        if (!entries.some((e) => e.cardId === candidate)) {
          cardNotInHand = candidate;
          break;
        }
      }
      if (cardNotInHand !== "") break;
    }
    expect(seat).toBeGreaterThan(0);
    expect(cardInHand).not.toBe("");
    expect(cardNotInHand).not.toBe("");
    return { harness, seat, cardInHand, cardNotInHand };
  }

  it("seeds getCardAutonomyEntries from the registry's defaultAutonomy", () => {
    const { harness, seat } = preparedHarness();
    const entries = harness.coordinator.getCardAutonomyEntries(seat);
    expect(entries.length).toBeGreaterThan(0);
    for (const e of entries) {
      expect(["on", "off"]).toContain(e.mode);
    }
  });

  it("rejects a write with a bad authToken as not_owner", () => {
    const { harness, seat, cardInHand } = preparedHarness();
    const res = harness.coordinator.setCardAutonomy({
      seat,
      authToken: "wrong-auth-token-deadbeefdeadbeef",
      // cast through unknown to bypass the TypeScript `CardId` brand — the
      // runtime contract is what we're asserting.
      cardId: cardInHand as unknown as "amnesia",
      mode: "on",
    });
    expect(res).toEqual({ ok: false, reason: "not_owner" });
  });

  it("rejects a write for a card not in the seat's hand as not_in_hand", () => {
    const { harness, seat, cardNotInHand } = preparedHarness();
    const res = harness.coordinator.setCardAutonomy({
      seat,
      authToken: AUTH_TOKEN,
      cardId: cardNotInHand as unknown as "amnesia",
      mode: "off",
    });
    expect(res).toEqual({ ok: false, reason: "not_in_hand" });
  });

  it("accepts a valid write, echoes the full autonomy map, and persists the override", () => {
    const { harness, seat, cardInHand } = preparedHarness();

    // Capture the current mode so we can flip it.
    const before = harness.coordinator.getCardAutonomyEntries(seat);
    const beforeMode = before.find((e) => e.cardId === cardInHand)?.mode;
    expect(beforeMode).toBeDefined();
    const flipped = beforeMode === "on" ? "off" : "on";

    const res = harness.coordinator.setCardAutonomy({
      seat,
      authToken: AUTH_TOKEN,
      cardId: cardInHand as unknown as "amnesia",
      mode: flipped,
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      const echoed = res.entries.find((e) => e.cardId === cardInHand);
      expect(echoed?.mode).toBe(flipped);
    }

    // Second read must reflect the override, not the defaultAutonomy.
    const after = harness.coordinator.getCardAutonomyEntries(seat);
    const afterMode = after.find((e) => e.cardId === cardInHand)?.mode;
    expect(afterMode).toBe(flipped);
  });

  it("broadcasts a per-seat card_autonomy_changed event on successful write", () => {
    const { harness, seat, cardInHand } = preparedHarness();
    const pushed: Array<{ kind: string; seq: number }> = [];
    // Subscribe as the owner seat so the `seat:<n>` visibility resolves.
    // The SpectateHub talks to a transport interface — tests back it with
    // an inline capture adapter that records every wire payload.
    harness.spectateHub.subscribe(
      {
        send: (data) => {
          const frame = JSON.parse(data) as {
            type: string;
            kind?: string;
            seq?: number;
          };
          if (frame.type === "event" && typeof frame.kind === "string") {
            pushed.push({ kind: frame.kind, seq: frame.seq ?? -1 });
          }
        },
        close: () => {},
      },
      MATCH_ID,
      { seat, alive: true, faction: "wolves" },
    );

    const res = harness.coordinator.setCardAutonomy({
      seat,
      authToken: AUTH_TOKEN,
      cardId: cardInHand as unknown as "amnesia",
      mode: "off",
    });
    expect(res.ok).toBe(true);

    const changed = pushed.filter((e) => e.kind === "card_autonomy_changed");
    expect(changed.length).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// Manual role-power play (decision 3.β)
// ---------------------------------------------------------------------------

/**
 * A minimal fake WebSocket connection that records frames instead of
 * answering them. Used to wedge the engine at its first awaiting set
 * so a manualPlay test has a real awaiting to inject into.
 */
class SilentAgentConnection {
  readonly sent: string[] = [];
  send(data: string): void {
    this.sent.push(data);
  }
  close(): void {}
}

/**
 * Build a harness where all 9 seats have "bound" sessions from the
 * hub's perspective — but the fake connections NEVER reply. So when
 * the engine starts and dispatches night_wolves prompts to the three
 * wolf seats, the engine blocks in the `wolf_vote` awaiting state
 * and control returns to the test.
 */
async function makeWedgedHarness(): Promise<
  Harness & {
    readonly connections: ReadonlyMap<number, SilentAgentConnection>;
  }
> {
  const harness = makeHarness();
  const connections = new Map<number, SilentAgentConnection>();

  // Drive the hub through `onConnect` + `onMessage(hello)` for every
  // seat. This sets the hub's bound state AND triggers the
  // coordinator's `validateJoin` → `maybeStartEngine` path. All seats
  // bind together, then a deferred microtask fires `engine.start()`.
  for (const a of ASSIGNMENTS) {
    const conn = new SilentAgentConnection();
    connections.set(a.seatNo, conn);
    const sid = harness.agentHub.onConnect(conn);
    harness.agentHub.onMessage(
      sid,
      JSON.stringify({
        type: "hello",
        joinCode: `seat-${a.seatNo}`,
        authToken: AUTH_TOKEN,
        bridgeVersion: "test-0.0.1",
      }),
    );
  }

  // Flush the microtask that starts the engine, then the engine
  // dispatches its first awaiting (night_wolves). Our silent
  // connections don't reply, so the engine blocks there.
  await Promise.resolve();

  return { ...harness, connections };
}

describe("DemoMatchCoordinator · manualPlay", () => {
  it("rejects with match_not_started before the engine starts", () => {
    const { coordinator } = makeHarness();
    const res = coordinator.manualPlay({
      seat: 1,
      authToken: AUTH_TOKEN,
      cardId: "wolf_claw",
      action: { kind: "pick_target", target: 7 },
    });
    expect(res).toEqual({ ok: false, reason: "match_not_started" });
  });

  it("rejects with not_owner when the authToken is wrong", async () => {
    const { coordinator } = await makeWedgedHarness();
    const res = coordinator.manualPlay({
      seat: 1,
      authToken: "wrong-auth-token-deadbeefdeadbeef",
      cardId: "wolf_claw",
      action: { kind: "pick_target", target: 7 },
    });
    expect(res).toEqual({ ok: false, reason: "not_owner" });
  });

  it("rejects with unknown_card when cardId and action shape are inconsistent", async () => {
    const { coordinator } = await makeWedgedHarness();
    // Wolf seat trying to play witch_poison during wolf_vote awaiting.
    const res = coordinator.manualPlay({
      seat: 1,
      authToken: AUTH_TOKEN,
      cardId: "witch_poison",
      action: { kind: "pick_target", target: 7 },
    });
    expect(res).toEqual({ ok: false, reason: "unknown_card" });
  });

  it("rejects with not_awaited_seat when a non-awaited seat calls during wolf_vote", async () => {
    const { coordinator } = await makeWedgedHarness();
    // Seat 7 is a villager — not in the night_wolves awaiting set.
    // Calling with a wolf_claw + pick_target would claim wolf_vote.
    const res = coordinator.manualPlay({
      seat: 7,
      authToken: AUTH_TOKEN,
      cardId: "wolf_claw",
      action: { kind: "pick_target", target: 2 },
    });
    expect(res).toEqual({ ok: false, reason: "not_awaited_seat" });
  });

  it("rejects with autonomy_on when wolf_claw autonomy has not been flipped off", async () => {
    const { coordinator } = await makeWedgedHarness();
    // wolf_claw defaults to autonomy=on, so a manual play races.
    const res = coordinator.manualPlay({
      seat: 1,
      authToken: AUTH_TOKEN,
      cardId: "wolf_claw",
      action: { kind: "pick_target", target: 7 },
    });
    expect(res).toEqual({ ok: false, reason: "autonomy_on" });
  });

  it("rejects with bad_target when the target is dead / not a living seat", async () => {
    const { coordinator } = await makeWedgedHarness();
    // Flip autonomy off so we get past that gate, then point at a
    // nonexistent seat.
    coordinator.setCardAutonomy({
      seat: 1,
      authToken: AUTH_TOKEN,
      cardId: "wolf_claw",
      mode: "off",
    });
    const res = coordinator.manualPlay({
      seat: 1,
      authToken: AUTH_TOKEN,
      cardId: "wolf_claw",
      action: { kind: "pick_target", target: 99 },
    });
    expect(res).toEqual({ ok: false, reason: "bad_target" });
  });

  it("succeeds when a wolf manually plays wolf_claw with autonomy=off at wolf_vote", async () => {
    const { coordinator } = await makeWedgedHarness();

    // Flip autonomy off for all three wolves so none race.
    for (const wolfSeat of [1, 2, 3] as const) {
      coordinator.setCardAutonomy({
        seat: wolfSeat,
        authToken: AUTH_TOKEN,
        cardId: "wolf_claw",
        mode: "off",
      });
    }

    // Seat 1 (wolf) manually targets seat 7 (villager).
    const res1 = coordinator.manualPlay({
      seat: 1,
      authToken: AUTH_TOKEN,
      cardId: "wolf_claw",
      action: { kind: "pick_target", target: 7 },
    });
    expect(res1.ok).toBe(true);

    // Now also for seats 2, 3 — the engine flushes only when every
    // wolf has answered. Until then it remains in wolf_vote.
    const res2 = coordinator.manualPlay({
      seat: 2,
      authToken: AUTH_TOKEN,
      cardId: "wolf_claw",
      action: { kind: "pick_target", target: 7 },
    });
    expect(res2.ok).toBe(true);

    const res3 = coordinator.manualPlay({
      seat: 3,
      authToken: AUTH_TOKEN,
      cardId: "wolf_claw",
      action: { kind: "pick_target", target: 7 },
    });
    expect(res3.ok).toBe(true);

    // Engine should have folded all three responses and advanced
    // past night_wolves. Exact next phase depends on seer aliveness
    // and silent-skip rules, but it must no longer be night_wolves.
    expect(coordinator.getState().phase).not.toBe("night_wolves");
  });
});
