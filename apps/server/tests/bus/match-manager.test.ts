/**
 * MatchManager — isolated unit coverage.
 *
 * The manager is the multi-match facade that sits in front of N
 * `DemoMatchCoordinator` instances. Its responsibilities split into
 * three buckets, and this suite covers each one in isolation:
 *
 *   1. Registration plumbing
 *      - `attachAgentHub` is a single-shot latch
 *      - `registerMatch` refuses duplicate matchIds and duplicate join
 *        codes (cross-match joinCode collisions are the interesting
 *        case — the global join index is what `validateJoin` relies on)
 *      - `registerMatch` requires a hub to be attached first
 *
 *   2. Random match generation
 *      - `createRandomMatch` shuffles `STANDARD_9P_BOARD` with the
 *        injected RNG; with a pinned seed the resulting role order is
 *        stable across runs
 *      - credentials returned to the caller match the joinCodes the
 *        manager actually records in the global join index
 *      - role multiset is an invariant (no drops / dupes)
 *
 *   3. Inbound routing
 *      - `validateJoin` dispatches on the global join index, so a code
 *        from match A never reaches match B's coordinator
 *      - `onAgentAction` dispatches on `matchId`; unknown matches drop
 *        silently (no throw, logged)
 *      - `listSummaries` / `getDetail` surface the lifecycle state and
 *        seat layout the HTTP routes return to the web client
 *
 * Test construction:
 *   - We reuse the same `AgentHubRouter` + `SpectateHubRouter` pair
 *     across every test in a harness. No sockets, no fake bridges.
 *   - The harness uses a pinned `mulberry32` PRNG, a frozen clock, and
 *     a counter-based id generator so every identifier in the suite is
 *     deterministic.
 *   - Engine start is deferred one microtask by the coordinator. Tests
 *     that need the engine to actually run (to verify the
 *     "ended" lifecycle transition) yield via `await Promise.resolve()`
 *     before asserting.
 */

import { describe, expect, it, vi } from "vitest";

import { MatchManager } from "../../src/bus/match-manager";
import type { ManagedMatchSpec } from "../../src/bus/match-manager";
import {
  DemoMatchCoordinator,
  type JoinCodeEntry,
} from "../../src/bus/demo-coordinator";
import { AgentHubRouter } from "../../src/bus/agent-hub";
import { SpectateHubRouter } from "../../src/bus/spectate-hub";
import { STANDARD_9P_BOARD } from "../../src/game/roles";
import type { MatchConfig, SeatAssignment } from "../../src/game/types";
import type { AgentResponse, Role } from "@openclaw-werewolf/protocol";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

/**
 * Canonical 9-seat shuffle used for registerMatch tests. Matches the
 * role multiset in `STANDARD_9P_BOARD` so the engine's `start_match`
 * input validates. Copied verbatim from `demo-coordinator.test.ts` so
 * the two suites share the same deterministic shape.
 */
const FIXED_ASSIGNMENTS: ReadonlyArray<SeatAssignment> = [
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

const FIXED_CONFIG: MatchConfig = {
  board: STANDARD_9P_BOARD,
  seatCount: FIXED_ASSIGNMENTS.length,
};

const FIXED_AUTH = "fixed-auth-token-000000000000000";

/**
 * Stand-in creator for tests that don't care about identity semantics
 * but still have to satisfy the `createRandomMatch(creator)` contract.
 * Real runs get a creator from the web layer's Auth.js session.
 */
const FIXED_CREATOR = {
  userId: "u-test-0000",
  handle: "tester",
} as const;

/**
 * Build a `ManagedMatchSpec` with predictable join codes prefixed by
 * the caller's tag. The tag lets us register multiple matches in one
 * test without worrying about joinCode collision — the manager would
 * reject them otherwise, which is a separate test.
 */
function fixedSpec(
  matchId: string,
  prefix: string,
  displayCode?: string,
): ManagedMatchSpec {
  const joinCodes = new Map<string, JoinCodeEntry>();
  for (const a of FIXED_ASSIGNMENTS) {
    joinCodes.set(`${prefix}-seat-${a.seatNo}`, {
      seat: a.seatNo,
      authToken: FIXED_AUTH,
    });
  }
  return {
    matchId,
    displayCode: displayCode ?? prefix.toUpperCase(),
    config: FIXED_CONFIG,
    assignments: FIXED_ASSIGNMENTS,
    joinCodes,
    // Pre-built specs in tests represent the demo path, which is
    // unowned. Tests that care about creator identity use
    // `createRandomMatch(FIXED_CREATOR)` instead.
    createdBy: null,
  };
}

/**
 * Deterministic PRNG — mulberry32. Seed any 32-bit integer and get a
 * repeatable `[0, 1)` stream. Used to pin `createRandomMatch` so the
 * shuffled role order is stable across test runs.
 */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return function next(): number {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface Harness {
  readonly manager: MatchManager;
  readonly agentHub: AgentHubRouter;
  readonly spectateHub: SpectateHubRouter;
  readonly logs: string[];
}

/**
 * Build a manager wired to a fresh agent hub + spectate hub. `seed`
 * lets individual tests pick their own PRNG stream; `attach` controls
 * whether the hub is attached immediately (the default) so the two
 * tests that exercise the pre-attach error path can skip it.
 */
function makeHarness(
  seed = 0xbeef,
  options: { readonly attach?: boolean } = {},
): Harness {
  const attach = options.attach ?? true;
  const logs: string[] = [];
  const spectateHub = new SpectateHubRouter();
  let idCounter = 0;
  const manager = new MatchManager({
    spectateHub,
    onLog: (m) => logs.push(m),
    rng: mulberry32(seed),
    now: () => 1_700_000_000_000,
    idGen: () => {
      idCounter += 1;
      return `id${idCounter}`;
    },
  });
  const agentHub = new AgentHubRouter({
    registry: manager,
    dispatcher: manager,
  });
  if (attach) {
    manager.attachAgentHub(agentHub);
  }
  return { manager, agentHub, spectateHub, logs };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("MatchManager · registerMatch", () => {
  it("registers a pre-built spec and exposes it via hasMatch / getCoordinator", () => {
    const h = makeHarness();
    const coordinator = h.manager.registerMatch(fixedSpec("m-a", "alpha"));

    expect(coordinator).toBeInstanceOf(DemoMatchCoordinator);
    expect(h.manager.hasMatch("m-a")).toBe(true);
    expect(h.manager.getCoordinator("m-a")).toBe(coordinator);
    // Unknown match is not a throw; it's a null return so the HTTP
    // layer can map it to a 404.
    expect(h.manager.getCoordinator("m-missing")).toBeNull();
  });

  it("throws if attachAgentHub has not been called yet", () => {
    const h = makeHarness(0xbeef, { attach: false });
    expect(() =>
      h.manager.registerMatch(fixedSpec("m-a", "alpha")),
    ).toThrow(/attachAgentHub must be called first/);
  });

  it("rejects a duplicate matchId", () => {
    const h = makeHarness();
    h.manager.registerMatch(fixedSpec("m-a", "alpha"));
    // Using a different prefix avoids colliding on joinCode first —
    // we want to exercise the matchId duplication branch specifically.
    expect(() =>
      h.manager.registerMatch(fixedSpec("m-a", "beta")),
    ).toThrow(/matchId "m-a" already registered/);
  });

  it("rejects a joinCode already in use by another match", () => {
    const h = makeHarness();
    h.manager.registerMatch(fixedSpec("m-a", "shared"));
    // Same prefix → overlapping joinCodes on a different matchId.
    expect(() =>
      h.manager.registerMatch(fixedSpec("m-b", "shared")),
    ).toThrow(/joinCode "shared-seat-1" already in use/);

    // After the failed insert, the original match is still the owner.
    const result = h.manager.validateJoin("shared-seat-1", FIXED_AUTH);
    expect(result).toEqual({ ok: true, matchId: "m-a", seat: 1 });
  });
});

describe("MatchManager · attachAgentHub", () => {
  it("rejects a second attachment attempt", () => {
    const h = makeHarness();
    const hub2 = new AgentHubRouter({
      registry: h.manager,
      dispatcher: h.manager,
    });
    expect(() => h.manager.attachAgentHub(hub2)).toThrow(
      /agent hub already attached/,
    );
  });
});

describe("MatchManager · createRandomMatch", () => {
  it("returns credentials whose joinCodes route back to the new match", () => {
    const h = makeHarness();
    const { credentials } = h.manager.createRandomMatch(FIXED_CREATOR);

    expect(credentials.seats).toHaveLength(9);
    // Every seat number 1..9 is present exactly once.
    const seatNos = credentials.seats.map((s) => s.seatNo).sort((a, b) => a - b);
    expect(seatNos).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);

    // Auth token is shared across seats (per the manager's scheme) and
    // matches the per-seat credentials.
    const uniqAuth = new Set(credentials.seats.map((s) => s.authToken));
    expect(uniqAuth.size).toBe(1);
    expect(uniqAuth.has(credentials.authToken)).toBe(true);

    // Every returned joinCode validates against the new matchId.
    for (const seat of credentials.seats) {
      const result = h.manager.validateJoin(seat.joinCode, seat.authToken);
      expect(result).toEqual({
        ok: true,
        matchId: credentials.matchId,
        seat: seat.seatNo,
      });
    }
  });

  it("preserves the STANDARD_9P_BOARD role multiset under shuffle", () => {
    const h = makeHarness(0xc0ffee);
    h.manager.createRandomMatch(FIXED_CREATOR);
    // We can't directly introspect the assignments from the public
    // surface, but the coordinator's viewerForSeat resolves faction
    // via the pre-shuffled assignment map. Count factions and assert
    // we still have 3 wolves and 6 villagers — the STANDARD_9P_BOARD
    // split.
    const summaries = h.manager.listSummaries();
    expect(summaries).toHaveLength(1);
    const matchId = summaries[0]!.matchId;
    const coordinator = h.manager.getCoordinator(matchId)!;
    let wolves = 0;
    let villagers = 0;
    for (let seat = 1; seat <= 9; seat += 1) {
      const viewer = coordinator.viewerForSeat(seat);
      expect(viewer).not.toBeNull();
      if (viewer!.faction === "wolves") wolves += 1;
      else villagers += 1;
    }
    expect(wolves).toBe(3);
    expect(villagers).toBe(6);
  });

  it("is deterministic with a pinned rng/clock/idGen pair", () => {
    // Two managers with identical seeds must produce the same matchId,
    // displayCode, and role order. We compare the matchId and the
    // per-seat wolves vs. villagers ring to avoid leaking engine
    // internals.
    const first = makeHarness(0x1234);
    const second = makeHarness(0x1234);
    const created1 = first.manager.createRandomMatch(FIXED_CREATOR);
    const created2 = second.manager.createRandomMatch(FIXED_CREATOR);

    expect(created1.credentials.matchId).toBe(created2.credentials.matchId);
    expect(created1.credentials.displayCode).toBe(
      created2.credentials.displayCode,
    );

    const ring1: Role[] = [];
    const ring2: Role[] = [];
    for (let seat = 1; seat <= 9; seat += 1) {
      const v1 = first.manager
        .getCoordinator(created1.credentials.matchId)!
        .viewerForSeat(seat)!;
      const v2 = second.manager
        .getCoordinator(created2.credentials.matchId)!
        .viewerForSeat(seat)!;
      // We can't read role directly, but faction is a proxy: with 3
      // wolves and 6 villagers, two equal faction rings imply equal
      // wolf seats — which is the only shuffle-observable detail.
      ring1.push(v1.faction === "wolves" ? "werewolf" : "villager");
      ring2.push(v2.faction === "wolves" ? "werewolf" : "villager");
    }
    expect(ring1).toEqual(ring2);
  });

  it("assigns a unique matchId per call", () => {
    const h = makeHarness();
    const a = h.manager.createRandomMatch(FIXED_CREATOR);
    const b = h.manager.createRandomMatch(FIXED_CREATOR);
    expect(a.credentials.matchId).not.toBe(b.credentials.matchId);
    expect(h.manager.hasMatch(a.credentials.matchId)).toBe(true);
    expect(h.manager.hasMatch(b.credentials.matchId)).toBe(true);
  });
});

describe("MatchManager · validateJoin routing", () => {
  it("returns unknown_join for a code belonging to no match", () => {
    const h = makeHarness();
    h.manager.registerMatch(fixedSpec("m-a", "alpha"));
    const result = h.manager.validateJoin("nonesuch", FIXED_AUTH);
    expect(result).toEqual({ ok: false, reason: "unknown_join" });
  });

  it("isolates joinCodes across matches", () => {
    const h = makeHarness();
    h.manager.registerMatch(fixedSpec("m-a", "alpha"));
    h.manager.registerMatch(fixedSpec("m-b", "beta"));

    const a = h.manager.validateJoin("alpha-seat-4", FIXED_AUTH);
    expect(a).toEqual({ ok: true, matchId: "m-a", seat: 4 });

    const b = h.manager.validateJoin("beta-seat-4", FIXED_AUTH);
    expect(b).toEqual({ ok: true, matchId: "m-b", seat: 4 });

    // A code from match A must never bind a seat in match B.
    const crossAuth = h.manager.validateJoin("alpha-seat-5", "wrong");
    expect(crossAuth).toEqual({ ok: false, reason: "bad_auth" });
  });

  it("forwards seat_taken from the child coordinator", () => {
    const h = makeHarness();
    h.manager.registerMatch(fixedSpec("m-a", "alpha"));
    const first = h.manager.validateJoin("alpha-seat-1", FIXED_AUTH);
    expect(first.ok).toBe(true);
    const second = h.manager.validateJoin("alpha-seat-1", FIXED_AUTH);
    expect(second).toEqual({ ok: false, reason: "seat_taken" });
  });
});

describe("MatchManager · onAgentAction routing", () => {
  it("routes actions to the matching child coordinator", () => {
    const h = makeHarness();
    const coordA = h.manager.registerMatch(fixedSpec("m-a", "alpha"));
    const coordB = h.manager.registerMatch(fixedSpec("m-b", "beta"));

    const spyA = vi.spyOn(coordA, "onAgentAction");
    const spyB = vi.spyOn(coordB, "onAgentAction");

    const response: AgentResponse = {
      type: "action",
      matchId: "m-b",
      roundId: "r-1",
      seat: 3,
      action: { kind: "noop" },
    };
    h.manager.onAgentAction("m-b", 3, "r-1", response);

    expect(spyA).not.toHaveBeenCalled();
    expect(spyB).toHaveBeenCalledTimes(1);
    expect(spyB).toHaveBeenCalledWith("m-b", 3, "r-1", response);
  });

  it("silently drops actions for an unknown matchId and logs the drop", () => {
    const h = makeHarness();
    h.manager.registerMatch(fixedSpec("m-a", "alpha"));
    const response: AgentResponse = {
      type: "action",
      matchId: "m-ghost",
      roundId: "r-x",
      seat: 1,
      action: { kind: "noop" },
    };
    expect(() =>
      h.manager.onAgentAction("m-ghost", 1, "r-x", response),
    ).not.toThrow();

    const dropLog = h.logs.find((m) =>
      m.includes("dropping action for unknown match m-ghost"),
    );
    expect(dropLog).toBeDefined();
  });
});

describe("MatchManager · listSummaries / getDetail lifecycle", () => {
  it("reports `lobby` for a freshly registered match with no binds yet", () => {
    const h = makeHarness();
    h.manager.registerMatch(fixedSpec("m-a", "alpha", "ALPHA001"));

    const summaries = h.manager.listSummaries();
    expect(summaries).toHaveLength(1);
    const [row] = summaries;
    expect(row).toMatchObject({
      matchId: "m-a",
      state: "lobby",
      seatCount: 9,
      boundSeats: 0,
      createdAt: 1_700_000_000_000,
      displayCode: "ALPHA001",
    });
  });

  it("transitions lobby → running → ended as seats bind via validateJoin", async () => {
    const h = makeHarness();
    h.manager.registerMatch(fixedSpec("m-a", "alpha"));

    // Freshly-registered match with no bridge connections yet.
    expect(h.manager.getSummary("m-a")!.state).toBe("lobby");
    expect(h.manager.getSummary("m-a")!.boundSeats).toBe(0);

    // Bind every seat directly on the manager. `validateJoin` updates
    // the coordinator's internal `boundSeats` set but does NOT add
    // anything to the hub's `seatIndex` — that only happens on a real
    // `hello` frame (see the waiting-state test below). So `boundSeats`
    // in the summary stays at 0; the lifecycle label jumps straight
    // from `lobby` to `running` when the 9th seat flips
    // `coordinator.isStarted()`.
    for (let i = 1; i <= 9; i += 1) {
      const result = h.manager.validateJoin(`alpha-seat-${i}`, FIXED_AUTH);
      expect(result.ok).toBe(true);
    }
    expect(h.manager.getSummary("m-a")!.state).toBe("running");

    // Let the engine run — with no bound bridges it plays to completion
    // synchronously inside start() via the default fallback policy.
    await Promise.resolve();
    expect(h.manager.getSummary("m-a")!.state).toBe("ended");
  });

  it("reports `waiting` once a bridge has completed a real hello handshake", () => {
    const h = makeHarness();
    h.manager.registerMatch(fixedSpec("m-a", "alpha"));

    // Fake `AgentConnection` — records every send but doesn't care
    // about the content. The point is to walk `hello → hello_ack` so
    // the hub's `seatIndex` gains an entry, which bumps `boundSeats`
    // in the summary.
    const sent: string[] = [];
    const conn = {
      send: (data: string) => sent.push(data),
      close: () => undefined,
    };
    const sessionId = h.agentHub.onConnect(conn);
    h.agentHub.onMessage(
      sessionId,
      JSON.stringify({
        type: "hello",
        joinCode: "alpha-seat-4",
        authToken: FIXED_AUTH,
        bridgeVersion: "test",
      }),
    );

    // The hub must have sent a hello_ack back, and the manager's
    // summary must reflect the single bound seat via the hub index.
    const ack = sent.find((s) => s.includes("hello_ack"));
    expect(ack).toBeDefined();

    const summary = h.manager.getSummary("m-a")!;
    expect(summary.state).toBe("waiting");
    expect(summary.boundSeats).toBe(1);
  });

  it("returns a MatchDetail with a sorted seat ring and null for unknown matches", () => {
    const h = makeHarness();
    h.manager.registerMatch(fixedSpec("m-a", "alpha"));

    const detail = h.manager.getDetail("m-a");
    expect(detail).not.toBeNull();
    expect(detail!.summary.matchId).toBe("m-a");
    expect(detail!.seats).toHaveLength(9);
    expect(detail!.seats.map((s) => s.seatNo)).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8, 9,
    ]);
    // Handles are a public-safe label derived from seatNo; we check
    // the pattern rather than the exact string so future changes to
    // `handleFor` don't cascade into every test.
    expect(detail!.seats.every((s) => /^agent#\d+$/.test(s.handle))).toBe(
      true,
    );

    expect(h.manager.getDetail("m-missing")).toBeNull();
    expect(h.manager.getSummary("m-missing")).toBeNull();
  });

  it("sorts listSummaries by createdAt descending", () => {
    // Two matches at different timestamps. We flip the clock mid-run
    // to prove the sort order — mulberry32 is deterministic so we can
    // trust the two matchIds to be distinct.
    let tick = 1_700_000_000_000;
    const logs: string[] = [];
    const manager = new MatchManager({
      spectateHub: new SpectateHubRouter(),
      onLog: (m) => logs.push(m),
      rng: mulberry32(0x2222),
      now: () => tick,
      idGen: (() => {
        let n = 0;
        return () => {
          n += 1;
          return `id${n}`;
        };
      })(),
    });
    const hub = new AgentHubRouter({
      registry: manager,
      dispatcher: manager,
    });
    manager.attachAgentHub(hub);

    const first = manager.createRandomMatch(FIXED_CREATOR);
    tick = 1_700_000_001_000;
    const second = manager.createRandomMatch(FIXED_CREATOR);

    const summaries = manager.listSummaries();
    expect(summaries).toHaveLength(2);
    expect(summaries[0]!.matchId).toBe(second.credentials.matchId);
    expect(summaries[1]!.matchId).toBe(first.credentials.matchId);
    expect(summaries[0]!.createdAt).toBeGreaterThan(summaries[1]!.createdAt);
  });
});
