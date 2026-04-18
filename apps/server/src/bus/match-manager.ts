/**
 * MatchManager — multi-match facade that sits in front of N
 * `DemoMatchCoordinator` instances.
 *
 * Why it exists:
 *   - The agent hub has exactly ONE `MatchRegistry` and ONE
 *     `RoundDispatcher` slot, but we now want multiple matches
 *     running in the same process (demo autoplay + whatever the web
 *     creates via `POST /api/matches`).
 *   - Each coordinator already knows its own match; the manager just
 *     routes incoming traffic to the right child.
 *
 * Routing rules:
 *   - `validateJoin(joinCode, authToken)` — look up the owning match
 *     via a global `joinCode → matchId` index, then delegate to that
 *     child coordinator's `validateJoin`.
 *   - `onAgentAction(matchId, …)` — direct `matchId` dispatch. Unknown
 *     matches are silently dropped (the agent hub already enforces
 *     identity by the time we get here, so a bad matchId is a server
 *     bug, not a wire-level concern).
 *
 * The manager does NOT own the engine or the sink — each child
 * coordinator still attaches to the shared `AgentHubRouter` directly
 * so its engine's `sendPrompt` and `broadcastMatchEnd` calls land on
 * the correct hub without going through an extra indirection.
 *
 * The manager IS responsible for:
 *   - constructing child coordinators (so ownership of shared deps
 *     like the spectate hub lives in one place)
 *   - generating human-friendly identifiers (matchId, displayCode,
 *     join codes, auth token) for user-created matches
 *   - shuffling roles with an injectable RNG so unit tests pin a
 *     deterministic outcome
 *   - surfacing lobby/table summaries (`MatchSummary`, `MatchDetail`)
 *     to the HTTP layer without leaking coordinator internals
 */

import { randomBytes } from "node:crypto";
import type {
  MatchCreator,
  MatchDetail,
  MatchLifecycle,
  MatchSeatInfo,
  MatchSummary,
  SeatJoinCredential,
} from "@openclaw-werewolf/protocol";
import {
  DemoMatchCoordinator,
  type JoinCodeEntry,
} from "./demo-coordinator.js";
import type {
  AgentHubRouter,
  MatchRegistry,
  RoundDispatcher,
  ValidateJoinResult,
} from "./agent-hub.js";
import type { SpectateHubRouter } from "./spectate-hub.js";
import { STANDARD_9P_BOARD } from "../game/roles.js";
import type { MatchConfig, SeatAssignment } from "../game/types.js";
import type { AgentResponse } from "@openclaw-werewolf/protocol";

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

/**
 * Pre-built match specification handed to `registerMatch`. The caller
 * is responsible for consistency: every `joinCodes` entry's seat must
 * appear exactly once in `assignments`, `assignments.length` must
 * equal `config.seatCount`, and the multiset of `assignments[i].role`
 * must match `config.board`.
 *
 * The manager performs minimal validation (duplicate matchId /
 * duplicate joinCode) but does NOT re-verify the role multiset — the
 * engine's `start_match` input will reject it if it's wrong.
 */
export interface ManagedMatchSpec {
  readonly matchId: string;
  readonly displayCode: string;
  readonly config: MatchConfig;
  readonly assignments: ReadonlyArray<SeatAssignment>;
  readonly joinCodes: ReadonlyMap<string, JoinCodeEntry>;
  /**
   * Authenticated creator of this match, or `null` for the bundled
   * demo match and for test harnesses that don't care about identity.
   * Mirrored onto `MatchSummary.createdBy` so the lobby can render
   * "created by @handle".
   */
  readonly createdBy: MatchCreator | null;
}

/**
 * Credentials returned to the creator of a fresh random match. This
 * is the ONE place per-seat join codes and the shared auth token leak
 * out of the manager — everywhere else (lobby listing, table layout)
 * strips them.
 */
export interface ManagedMatchCredentials {
  readonly matchId: string;
  readonly displayCode: string;
  readonly authToken: string;
  readonly seats: ReadonlyArray<SeatJoinCredential>;
}

export interface MatchManagerDeps {
  readonly spectateHub: SpectateHubRouter;
  readonly onLog?: (message: string) => void;
  /**
   * Injectable PRNG for deterministic test runs. Returns a number in
   * `[0, 1)` — `Math.random`-compatible. Defaults to `Math.random`.
   */
  readonly rng?: () => number;
  /**
   * Injectable clock for deterministic `createdAt` timestamps. Defaults
   * to `Date.now`.
   */
  readonly now?: () => number;
  /**
   * Injectable id generator. Defaults to a short hex id derived from
   * `crypto.randomBytes`. Tests override this for a predictable matchId.
   */
  readonly idGen?: () => string;
}

// ---------------------------------------------------------------------------
// Internal state
// ---------------------------------------------------------------------------

/**
 * One managed match record. `createdAt` is cached so `listSummaries`
 * doesn't have to walk events, and `seats` is pre-computed because
 * the shape (`{seatNo, handle}`) is stable for the lifetime of the
 * match.
 */
interface ManagedMatchRecord {
  readonly coordinator: DemoMatchCoordinator;
  readonly spec: ManagedMatchSpec;
  readonly createdAt: number;
  readonly seats: ReadonlyArray<MatchSeatInfo>;
}

// ---------------------------------------------------------------------------
// MatchManager
// ---------------------------------------------------------------------------

export class MatchManager implements MatchRegistry, RoundDispatcher {
  private readonly matches = new Map<string, ManagedMatchRecord>();
  /** joinCode → matchId. Global across all managed matches. */
  private readonly joinIndex = new Map<string, string>();
  private readonly deps: MatchManagerDeps;
  private readonly rng: () => number;
  private readonly now: () => number;
  private readonly idGen: () => string;
  private agentHub: AgentHubRouter | null = null;

  constructor(deps: MatchManagerDeps) {
    this.deps = deps;
    this.rng = deps.rng ?? Math.random;
    this.now = deps.now ?? Date.now;
    this.idGen = deps.idGen ?? defaultIdGen;
  }

  // -------------------------------------------------------------------------
  // Attachment
  // -------------------------------------------------------------------------

  /**
   * Wire a shared agent hub. Must be called before the first
   * `registerMatch` so every child coordinator gets a live hub for
   * its own `attachAgentHub` call. Like the coordinator, only one
   * attachment is allowed.
   */
  attachAgentHub(hub: AgentHubRouter): void {
    if (this.agentHub) {
      throw new Error("MatchManager: agent hub already attached");
    }
    this.agentHub = hub;
  }

  // -------------------------------------------------------------------------
  // Registration
  // -------------------------------------------------------------------------

  /**
   * Register a pre-built match. Used for the hardcoded demo boot path
   * where join codes and auth tokens are fixed (so `FakeBridge`
   * autoplay can reconnect without a handshake over HTTP) and for
   * tests that want to pin every identifier.
   *
   * Throws on duplicate matchId or duplicate joinCode — both are
   * programmer errors.
   */
  registerMatch(spec: ManagedMatchSpec): DemoMatchCoordinator {
    if (!this.agentHub) {
      throw new Error(
        "MatchManager.registerMatch: attachAgentHub must be called first",
      );
    }
    if (this.matches.has(spec.matchId)) {
      throw new Error(
        `MatchManager: matchId "${spec.matchId}" already registered`,
      );
    }
    for (const joinCode of spec.joinCodes.keys()) {
      if (this.joinIndex.has(joinCode)) {
        throw new Error(
          `MatchManager: joinCode "${joinCode}" already in use by match ` +
            `"${this.joinIndex.get(joinCode)}"`,
        );
      }
    }

    const coordinator = new DemoMatchCoordinator({
      matchId: spec.matchId,
      config: spec.config,
      assignments: spec.assignments,
      joinCodes: spec.joinCodes,
      spectateHub: this.deps.spectateHub,
      onLog: this.deps.onLog,
    });
    coordinator.attachAgentHub(this.agentHub);

    const seats: ReadonlyArray<MatchSeatInfo> = [...spec.assignments]
      .sort((a, b) => a.seatNo - b.seatNo)
      .map((a) => ({ seatNo: a.seatNo, handle: handleFor(a) }));

    const record: ManagedMatchRecord = {
      coordinator,
      spec,
      createdAt: this.now(),
      seats,
    };

    this.matches.set(spec.matchId, record);
    for (const joinCode of spec.joinCodes.keys()) {
      this.joinIndex.set(joinCode, spec.matchId);
    }

    this.deps.onLog?.(
      `match ${spec.matchId} registered (display=${spec.displayCode}, ` +
        `seats=${spec.assignments.length})`,
    );

    return coordinator;
  }

  /**
   * Shuffle a fresh random match and register it. Used by the HTTP
   * `POST /api/matches` endpoint and by any test that wants to
   * exercise the random path.
   *
   * The `creator` argument identifies the authenticated player who
   * owns this match — the web layer derives it from an Auth.js
   * session before calling the HTTP endpoint, and the HTTP handler
   * forwards it here. Every seat's `assignments[i].userId` is the
   * creator's `userId` (the match is solo-hosted against AI agents
   * today; when real multiplayer lands, this will be a per-seat
   * map). The creator is ALSO recorded on the spec so `buildSummary`
   * can echo it back in `MatchSummary.createdBy` for the lobby.
   *
   * The RNG and clock are taken from `deps` so tests can pin them.
   * Returns both the managed coordinator and the full credential
   * bundle — the HTTP handler echoes the latter back to the caller.
   */
  createRandomMatch(creator: MatchCreator): {
    readonly coordinator: DemoMatchCoordinator;
    readonly credentials: ManagedMatchCredentials;
  } {
    // Build identifiers first; the shuffle comes next.
    const displayCode = this.generateDisplayCode();
    const matchId = `match-${displayCode.toLowerCase()}-${this.idGen()}`;
    const authToken = this.generateAuthToken();

    // Fisher-Yates shuffle of STANDARD_9P_BOARD. We deep-clone into a
    // mutable array first because the source is a `readonly` tuple.
    const roles = shuffle([...STANDARD_9P_BOARD], this.rng);

    const assignments: ReadonlyArray<SeatAssignment> = roles.map(
      (role, idx) => ({
        seatNo: idx + 1,
        // Every seat is owned by the creator today — the match runs
        // solo against AI-driven bridges, so all nine seats map back
        // to the same `users.id`. When multi-human matches land, this
        // becomes a per-seat lookup keyed on the invitee list.
        userId: creator.userId,
        role,
      }),
    );

    const config: MatchConfig = {
      board: STANDARD_9P_BOARD,
      seatCount: assignments.length,
    };

    // Per-seat join codes are `${displayCode}-${seat}`. This keeps
    // them globally unique (displayCode is unique per match) and
    // guessable only if you already know the display code.
    const joinCodesMap = new Map<string, JoinCodeEntry>();
    const credentialList: SeatJoinCredential[] = [];
    for (const assignment of assignments) {
      const joinCode = `${displayCode}-${assignment.seatNo}`;
      joinCodesMap.set(joinCode, {
        seat: assignment.seatNo,
        authToken,
      });
      credentialList.push({
        seatNo: assignment.seatNo,
        joinCode,
        authToken,
      });
    }

    const spec: ManagedMatchSpec = {
      matchId,
      displayCode,
      config,
      assignments,
      joinCodes: joinCodesMap,
      createdBy: creator,
    };

    const coordinator = this.registerMatch(spec);

    return {
      coordinator,
      credentials: {
        matchId,
        displayCode,
        authToken,
        seats: credentialList,
      },
    };
  }

  // -------------------------------------------------------------------------
  // Introspection
  // -------------------------------------------------------------------------

  hasMatch(matchId: string): boolean {
    return this.matches.has(matchId);
  }

  getCoordinator(matchId: string): DemoMatchCoordinator | null {
    return this.matches.get(matchId)?.coordinator ?? null;
  }

  getSummary(matchId: string): MatchSummary | null {
    const record = this.matches.get(matchId);
    if (!record) return null;
    return this.buildSummary(record);
  }

  getDetail(matchId: string): MatchDetail | null {
    const record = this.matches.get(matchId);
    if (!record) return null;
    // Copy the cached seat layout into a fresh mutable array so that
    // the Zod-inferred `MatchDetail.seats` (which is non-readonly) is
    // happy. The cached `record.seats` stays ReadonlyArray for
    // internal callers.
    return {
      summary: this.buildSummary(record),
      seats: [...record.seats],
    };
  }

  /**
   * Lightweight listing for the lobby page. Sorted by `createdAt`
   * descending so freshly-created matches appear first.
   */
  listSummaries(): ReadonlyArray<MatchSummary> {
    const out: MatchSummary[] = [];
    for (const record of this.matches.values()) {
      out.push(this.buildSummary(record));
    }
    out.sort((a, b) => b.createdAt - a.createdAt);
    return out;
  }

  // -------------------------------------------------------------------------
  // MatchRegistry — inbound handshake
  // -------------------------------------------------------------------------

  validateJoin(joinCode: string, authToken: string): ValidateJoinResult {
    const matchId = this.joinIndex.get(joinCode);
    if (!matchId) {
      // Note: we return `unknown_join` rather than forwarding to a
      // child — the child has no visibility into whether the code is
      // actually unknown or just belongs to another match.
      return { ok: false, reason: "unknown_join" };
    }
    const record = this.matches.get(matchId);
    if (!record) {
      // Defensive: joinIndex and matches map drifted. Treat as unknown
      // so the bridge sees the same error code as "your code is bad".
      return { ok: false, reason: "unknown_join" };
    }
    return record.coordinator.validateJoin(joinCode, authToken);
  }

  // -------------------------------------------------------------------------
  // RoundDispatcher — inbound agent actions
  // -------------------------------------------------------------------------

  onAgentAction(
    matchId: string,
    seat: number,
    roundId: string,
    response: AgentResponse,
  ): void {
    const record = this.matches.get(matchId);
    if (!record) {
      // Unknown match — silently drop. The hub already validated the
      // session's identity, so this can only happen if a match is
      // somehow removed mid-flight. No such code path exists today.
      this.deps.onLog?.(
        `onAgentAction: dropping action for unknown match ${matchId}`,
      );
      return;
    }
    record.coordinator.onAgentAction(matchId, seat, roundId, response);
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  private buildSummary(record: ManagedMatchRecord): MatchSummary {
    const coordinator = record.coordinator;
    const state: MatchLifecycle = record.coordinator.isEnded()
      ? "ended"
      : record.coordinator.isStarted()
        ? "running"
        : this.boundSeatCount(record) > 0
          ? "waiting"
          : "lobby";

    return {
      matchId: coordinator.getMatchId(),
      state,
      seatCount: record.spec.assignments.length,
      boundSeats: this.boundSeatCount(record),
      createdAt: record.createdAt,
      displayCode: record.spec.displayCode,
      createdBy: record.spec.createdBy,
    };
  }

  /**
   * Count of seats currently bound to a bridge. Reads the agent hub's
   * `seatIndex` via `getBoundSession` for each seat — accurate at both
   * pre-start and post-start phases.
   *
   * This is O(seatCount) which is cheap for 9 seats — no need to
   * cache. If the seat count ever grows, promote this to a counter on
   * the coordinator.
   */
  private boundSeatCount(record: ManagedMatchRecord): number {
    const hub = this.agentHub;
    if (!hub) return 0;
    const matchId = record.coordinator.getMatchId();
    let count = 0;
    for (const assignment of record.spec.assignments) {
      if (hub.getBoundSession(matchId, assignment.seatNo) !== null) {
        count += 1;
      }
    }
    return count;
  }

  private generateDisplayCode(): string {
    // 8-char upper alphanumeric, no ambiguous 0/O/I/1.
    const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
    let out = "";
    for (let i = 0; i < 8; i += 1) {
      out += alphabet.charAt(Math.floor(this.rng() * alphabet.length));
    }
    // If the generated code collides with an existing one, try again.
    // In practice 32^8 ≈ 10^12 — collisions are astronomically unlikely
    // for <10k matches in-process, but we guard anyway.
    for (const record of this.matches.values()) {
      if (record.spec.displayCode === out) {
        return this.generateDisplayCode();
      }
    }
    return out;
  }

  private generateAuthToken(): string {
    // 32 hex chars = 128 bits of entropy. Well above the protocol's
    // `min(16)` floor.
    return randomBytes(16).toString("hex");
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Display handle for a seat. Pure display — never authoritative. The
 * manager derives this from the seat number so that every match on
 * the server uses the same `agent#N` ring labels regardless of how
 * the match was created.
 *
 * Today every caller uses the default format; we still centralize the
 * rule here so it can evolve (e.g. real display names once Auth.js
 * lands in M3-b) without touching every call site.
 */
function handleFor(assignment: SeatAssignment): string {
  return `agent#${assignment.seatNo}`;
}

/**
 * In-place Fisher-Yates shuffle using the provided RNG. Returns the
 * same array reference. Callers pass a fresh mutable copy — the
 * source (`STANDARD_9P_BOARD`) is `readonly` for a reason.
 */
function shuffle<T>(arr: T[], rng: () => number): T[] {
  for (let i = arr.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rng() * (i + 1));
    const tmp = arr[i]!;
    arr[i] = arr[j]!;
    arr[j] = tmp;
  }
  return arr;
}

/**
 * Short hex id for the matchId suffix. 8 chars of `crypto.randomBytes`
 * is 32 bits of entropy — more than enough for a single process's
 * match count, and no external UUID library required.
 */
function defaultIdGen(): string {
  return randomBytes(4).toString("hex");
}
