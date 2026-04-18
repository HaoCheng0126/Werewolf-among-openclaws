/**
 * MatchEngine — the glue layer between the pure game FSM and the
 * bridge-facing agent hub. This is the piece that turns a pile of
 * `step(state, input)` calls into an actual match being played by
 * nine concurrent agents over WebSocket.
 *
 * Responsibilities:
 *   1. Own the `GameState` for one match. Every transition flows
 *      through `step()`, and `applyInput` is the only place that
 *      rewrites `this.state`.
 *   2. Drive the FSM forward autonomously through phases that take
 *      no agent input (`day_reveal` → `resolve_night`, `day_execute`).
 *   3. For phases that DO need agent input, build a per-seat
 *      `AgentPrompt`, dispatch it via a `PromptSink` (the agent hub),
 *      and wait for the matching response.
 *   4. Implement `RoundDispatcher.onAgentAction` so the agent hub can
 *      route validated responses back into this engine.
 *   5. Fold collected responses into a single batched `FsmInput`
 *      (`wolf_vote` / `day_vote`) or a single-seat input (`seer_check`,
 *      `witch_action`, `day_speak`, `hunter_shot`) and step the FSM.
 *   6. Apply silent-skip semantics for dead seer / dead witch: these
 *      roles produce no `seat:N` events when they can't act, which the
 *      FSM handles as long as we pass `target: null` / `potion: "none"`
 *      without ever prompting the corresponding bridge. That's the
 *      information-hiding guarantee — dead vs skip must be
 *      indistinguishable from the event stream.
 *   7. Tolerate malformed or missing agent responses by falling back
 *      to safe, deterministic defaults (documented per-phase below).
 *      The engine never times out the match because one bridge drops.
 *
 * Design rules:
 *   - Pure-driven. No `Math.random`, no `Date.now`. `idGen` and
 *     `budgets` are injectable so tests can pin determinism.
 *   - One phase at a time. `driveUntilBlocked` loops as long as we can
 *     step without waiting on anyone; the moment a prompt is
 *     dispatched, the loop breaks and control returns to the event
 *     loop. The next step happens when `onAgentAction` flushes the
 *     collected responses.
 *   - Engine never throws from `onAgentAction`. FSM contract failures
 *     during `applyInput` throw — they indicate an engine bug, not a
 *     bridge-level problem.
 *
 * Reentrancy note: `sink.sendPrompt` is expected to be async in
 * production (the response arrives on a later tick). Tests that drive
 * synchronous fake sinks must not respond inside `sendPrompt` itself;
 * they should record the prompt and inject the response after
 * dispatch returns. Synchronous reentrancy during a multi-seat
 * dispatch would leave later seats un-prompted.
 */

import type {
  ActionKind as ProtocolActionKind,
  AgentPrompt,
  AgentResponse,
  CardAutonomyMode,
  CardId,
  Phase,
  PublicEventEntry,
  PublicTranscriptEntry,
  RolePrivateState,
} from "@openclaw-werewolf/protocol";

import {
  resolveWolfClaw,
  type WolfClawDecision,
} from "@openclaw-werewolf/cards";

import type { CardEffectPort } from "./effect-store.js";
import { createInitialState, step } from "./fsm.js";
import { canSee } from "./visibility.js";
import type {
  DayVote,
  FsmInput,
  GameState,
  MatchConfig,
  MatchEventRecord,
  SeatAssignment,
  Viewer,
  WitchPotion,
  WolfVote,
} from "./types.js";

// ---------- public: dependencies ----------

/**
 * Abstract handle for dispatching a prompt to the bridge bound to a
 * given (matchId, seat). The agent hub implements this; tests back it
 * with a fake that records every prompt.
 *
 * `seat_not_bound` means there is currently no live bridge for this
 * seat. The engine treats that as an immediate synthesized fallback —
 * it never pauses the match waiting for a disconnected agent.
 */
export interface PromptSink {
  sendPrompt(
    matchId: string,
    seat: number,
    prompt: AgentPrompt,
  ):
    | { readonly ok: true }
    | { readonly ok: false; readonly reason: "seat_not_bound" };
}

export interface PhaseBudget {
  readonly maxTokens: number;
  readonly deadlineMs: number;
}

export interface PhaseBudgets {
  readonly nightWolves: PhaseBudget;
  readonly nightSeer: PhaseBudget;
  readonly nightWitch: PhaseBudget;
  readonly daySpeak: PhaseBudget;
  readonly dayVote: PhaseBudget;
  readonly hunterShot: PhaseBudget;
}

/**
 * Sensible defaults tuned for the standard 9-player board. Override
 * per-match (e.g. for faster testing) by passing `budgets` into
 * `MatchEngineDeps`.
 */
export const DEFAULT_BUDGETS: PhaseBudgets = {
  nightWolves: { maxTokens: 800, deadlineMs: 30_000 },
  nightSeer: { maxTokens: 600, deadlineMs: 20_000 },
  nightWitch: { maxTokens: 800, deadlineMs: 25_000 },
  daySpeak: { maxTokens: 1200, deadlineMs: 30_000 },
  dayVote: { maxTokens: 600, deadlineMs: 20_000 },
  hunterShot: { maxTokens: 600, deadlineMs: 15_000 },
};

export interface MatchEngineDeps {
  readonly matchId: string;
  readonly config: MatchConfig;
  /**
   * Pre-shuffled seat assignments. The engine does NOT shuffle —
   * whoever calls `new MatchEngine(...)` is responsible for running
   * the assignment RNG so that the engine stays deterministic once
   * constructed.
   */
  readonly assignments: ReadonlyArray<SeatAssignment>;
  readonly sink: PromptSink;
  readonly budgets?: PhaseBudgets;
  /**
   * Round-id generator. The default is a simple monotonic counter
   * (`r1`, `r2`, …). Production may wire `crypto.randomUUID` here;
   * tests should use the counter so assertions are stable.
   */
  readonly idGen?: () => string;
  /**
   * Observer hook called once per emitted event (in order). Used by
   * the spectate hub to push filtered events to WS subscribers.
   */
  readonly onEvent?: (event: MatchEventRecord) => void;
  /**
   * Called exactly once when the match transitions to `phase="end"`.
   */
  readonly onMatchEnd?: (state: GameState) => void;
  /**
   * Optional port onto the card effect store. When present, the engine
   * consults it at six decision points to honour live interference /
   * model_mechanics cards (skipSpeak, reverseQueue, postProcessSpeak,
   * modelOverride/historyCutoff surfaced via activeCards). When absent,
   * the engine runs exactly as before — every hook is a pass-through.
   */
  readonly cardEffects?: CardEffectPort;
  /**
   * Optional per-seat / per-card autonomy reader. When present, the
   * engine stamps each card it surfaces in `activeCards` with a
   * `data.autonomy` flag so the bridge/LLM can see whether that card is
   * currently expected to fire autonomously (`"on"`) or whether the
   * human player will manually trigger it (`"off"`). When absent, the
   * engine falls through to the card registry's `defaultAutonomy` so
   * existing prompt shapes are unchanged.
   */
  readonly cardAutonomy?: CardAutonomyPort;
}

/**
 * Narrow port the engine uses to read the current autonomy mode for
 * (seat, cardId). The DemoCoordinator implements this with a hash of
 * per-seat overrides layered on the registry defaults; tests may stub
 * it with an inline function.
 */
export interface CardAutonomyPort {
  getAutonomy(seat: number, cardId: CardId): CardAutonomyMode;
}

// ---------- internal: awaiting state ----------

type AwaitingKind =
  | "wolf_vote"
  | "seer_check"
  | "witch_action"
  | "day_speak"
  | "day_vote"
  | "hunter_shot";

/**
 * Set of seats whose responses we are currently waiting on. For
 * batched phases (`wolf_vote`, `day_vote`) this holds every living
 * wolf / every living seat; for single-seat phases it holds one seat.
 * `flushAwaiting` fires when `responseBySeat.size === seats.length`.
 */
interface Awaiting {
  readonly kind: AwaitingKind;
  readonly phase: Phase;
  readonly seats: ReadonlyArray<number>;
  readonly roundIdBySeat: Map<number, string>;
  readonly responseBySeat: Map<number, AgentResponse>;
}

// ---------- class ----------

export class MatchEngine {
  private readonly deps: MatchEngineDeps;
  private readonly budgets: PhaseBudgets;
  private readonly idGen: () => string;

  private state: GameState;
  private awaiting: Awaiting | null = null;
  private ended = false;

  constructor(deps: MatchEngineDeps) {
    this.deps = deps;
    this.budgets = deps.budgets ?? DEFAULT_BUDGETS;
    this.idGen = deps.idGen ?? makeIdGen();
    this.state = createInitialState(deps.matchId, deps.config);
  }

  /**
   * Kick the engine off: applies `start_match` with the pre-shuffled
   * assignments, then drives the FSM until it blocks on an agent
   * response. Safe to call exactly once per engine instance.
   */
  start(): void {
    if (this.state.phase !== "preparing") {
      throw new Error(
        `MatchEngine.start: already started (phase=${this.state.phase})`,
      );
    }
    this.applyInput({
      kind: "start_match",
      assignments: this.deps.assignments,
    });
    this.driveUntilBlocked();
  }

  /**
   * `RoundDispatcher` entry point. Called by `AgentHubRouter` when a
   * bound bridge returns a validated `AgentResponse`. Matches the
   * response against the pending `awaiting` set; if this completes the
   * set, flushes it into the FSM and keeps the engine moving.
   *
   * Silent-dropped cases (not errors, just "not for us right now"):
   *   - match id mismatch                   → drop
   *   - no current awaiting                 → drop
   *   - seat not in this awaiting           → drop
   *   - roundId does not match expectation  → drop
   *   - duplicate response for a seat       → drop
   *
   * None of these throw — the hub has already validated the wire
   * envelope; any mismatch here is a recoverable "wrong round" case.
   */
  onAgentAction(
    matchId: string,
    seat: number,
    roundId: string,
    response: AgentResponse,
  ): void {
    if (matchId !== this.deps.matchId) return;
    const awaiting = this.awaiting;
    if (!awaiting) return;
    const expectedRoundId = awaiting.roundIdBySeat.get(seat);
    if (!expectedRoundId || expectedRoundId !== roundId) return;
    if (awaiting.responseBySeat.has(seat)) return;
    // Authoritative autonomy enforcement (decision 1.B). Even if the
    // bridge-side gate in `applyAutonomyGate` was bypassed, the engine
    // must refuse to apply a role-power action from a seat whose
    // matching role-power card is stamped `autonomy: "off"`. We
    // transparently rewrite the response into a `noop` so the existing
    // fallback path (extractPickTarget → null, clampWitchChoice →
    // "none") produces the abstain-equivalent shape. The original kind
    // and card are logged so a misbehaving policy is observable.
    const gated = this.gateByAutonomy(awaiting.kind, seat, response);
    awaiting.responseBySeat.set(seat, gated);
    if (awaiting.responseBySeat.size === awaiting.seats.length) {
      this.flushAwaiting();
    }
  }

  /**
   * If the action carries a role-power-shape (`pick_target` /
   * `use_potion`) and the seat's card for this awaiting is
   * `autonomy: "off"`, rewrite the response's action to `{kind:"noop"}`.
   *
   * Returns the original response untouched when:
   *   - no `cardAutonomy` port is wired (older deployments)
   *   - the card's mode is `"on"` (the common path)
   *   - the awaiting kind has no matching role-power card
   *   - the action kind is not role-power-shaped (speak/vote/noop pass)
   *
   * For `witch_action` the check is per-potion: healing is gated on
   * `witch_antidote`, poisoning on `witch_poison`. `potion: "none"`
   * always passes through.
   */
  private gateByAutonomy(
    kind: AwaitingKind,
    seat: number,
    response: AgentResponse,
  ): AgentResponse {
    const port = this.deps.cardAutonomy;
    if (!port) return response;

    const action = response.action;
    // Short-circuit for non-role-power actions.
    if (action.kind !== "pick_target" && action.kind !== "use_potion") {
      return response;
    }

    const gatingCard = autonomyGatingCardFor(kind, action);
    if (gatingCard === null) return response;
    if (port.getAutonomy(seat, gatingCard) !== "off") return response;

    return {
      ...response,
      action: { kind: "noop" },
    };
  }

  // ---- introspection (primarily for tests and ops dashboards) ----

  getState(): GameState {
    return this.state;
  }

  isEnded(): boolean {
    return this.ended;
  }

  getAwaitingSeats(): ReadonlyArray<number> {
    return this.awaiting ? [...this.awaiting.seats] : [];
  }

  getAwaitingKind(): AwaitingKind | null {
    return this.awaiting?.kind ?? null;
  }

  /**
   * Look up the `roundId` the engine is currently expecting from `seat`.
   * Returns `null` when the engine is not awaiting this seat (no
   * outstanding prompt, or awaiting a different seat set).
   *
   * This is the one piece of awaiting-state callers outside the engine
   * need when they want to inject an action through `onAgentAction` on
   * behalf of a human (see `DemoMatchCoordinator.manualPlay`). Without
   * it the injection would silently drop at the `expectedRoundId`
   * check in `onAgentAction`.
   */
  getAwaitingRoundId(seat: number): string | null {
    return this.awaiting?.roundIdBySeat.get(seat) ?? null;
  }

  // -------------------------------------------------------------------------
  // Driver
  // -------------------------------------------------------------------------

  /**
   * Central loop: auto-advance where we can, dispatch prompts where we
   * must. Runs until the match ends OR an interactive phase has
   * outstanding prompts. Bounded by a guard counter so a buggy FSM or
   * engine cannot wedge the event loop.
   */
  private driveUntilBlocked(): void {
    let guard = 0;
    while (!this.ended && !this.awaiting) {
      guard += 1;
      if (guard > 500) {
        throw new Error(
          "MatchEngine.driveUntilBlocked: exceeded auto-advance guard",
        );
      }

      const phase = this.state.phase;

      if (phase === "end") {
        this.ended = true;
        this.deps.onMatchEnd?.(this.state);
        return;
      }

      if (phase === "day_reveal") {
        this.applyInput({ kind: "resolve_night" });
        continue;
      }

      if (phase === "day_execute") {
        this.applyInput({ kind: "day_execute" });
        continue;
      }

      if (phase === "night_wolves") {
        const livingWolves = this.livingWolfSeats();
        // The FSM would have ended the match at the previous
        // resolve_night if zero wolves remained; this branch is
        // defensive for corrupted state.
        if (livingWolves.length === 0) {
          throw new Error(
            "MatchEngine: night_wolves entered with zero living wolves",
          );
        }
        this.dispatchAwaiting("wolf_vote", phase, livingWolves);
        return;
      }

      if (phase === "night_seer") {
        const seerSeat = this.state.seats.find((s) => s.role === "seer");
        if (!seerSeat || !seerSeat.alive) {
          // Silent skip — do NOT prompt the seer's bridge, do NOT emit
          // a seat:N event. This is the information-hiding rule: dead
          // and skip must be indistinguishable from the stream.
          this.applyInput({ kind: "seer_check", target: null });
          continue;
        }
        this.dispatchAwaiting("seer_check", phase, [seerSeat.seatNo]);
        return;
      }

      if (phase === "night_witch") {
        const witchSeat = this.state.seats.find((s) => s.role === "witch");
        if (!witchSeat || !witchSeat.alive) {
          this.applyInput({
            kind: "witch_action",
            potion: "none",
            target: null,
          });
          continue;
        }
        this.dispatchAwaiting("witch_action", phase, [witchSeat.seatNo]);
        return;
      }

      if (phase === "day_speak") {
        const nextSpeaker = this.pickNextSpeaker();
        if (nextSpeaker === null) {
          // The last speech of the round triggers the FSM's flip to
          // day_vote itself, so we should never see day_speak with
          // everyone having already spoken.
          throw new Error(
            "MatchEngine: day_speak with no remaining speakers",
          );
        }
        // skipSpeak (mute card): swallow this seat's turn with a silent
        // empty-content day_speak input. No prompt is dispatched, no
        // bridge is touched. The FSM records a day_speech event with
        // empty content, which is a valid terminal shape — spectators
        // see the seat's slot pass without speaking.
        if (
          this.deps.cardEffects?.hasSkipSpeak(nextSpeaker, this.state.round) ===
          true
        ) {
          this.applyInput({
            kind: "day_speak",
            seat: nextSpeaker,
            content: "",
          });
          continue;
        }
        this.dispatchAwaiting("day_speak", phase, [nextSpeaker]);
        return;
      }

      if (phase === "day_vote") {
        const living = this.livingSeats();
        this.dispatchAwaiting("day_vote", phase, living);
        return;
      }

      if (phase === "hunter_shot") {
        const hunterSeat = this.state.seats.find((s) => s.role === "hunter");
        if (!hunterSeat) {
          // Defensive: the FSM only enters hunter_shot via resolve_night
          // / day_execute detecting a dead hunter. A missing hunter here
          // is a contract bug — skip silently.
          this.applyInput({ kind: "hunter_shot", target: null });
          continue;
        }
        // Note: the hunter is DEAD in state at this point, but her
        // bridge is still bound (disconnect isn't tied to death), so we
        // prompt the dead seat's bridge for a dying shot.
        this.dispatchAwaiting("hunter_shot", phase, [hunterSeat.seatNo]);
        return;
      }

      if (phase === "preparing") {
        // Can only happen if driveUntilBlocked runs before `start()`.
        throw new Error("MatchEngine: driveUntilBlocked called before start()");
      }

      // Exhaustive check. TS will complain here if a new Phase is
      // added to the protocol without a handler above.
      const _exhaustive: never = phase;
      void _exhaustive;
      throw new Error(
        `MatchEngine: driveUntilBlocked saw unhandled phase ${phase as string}`,
      );
    }
  }

  /**
   * Install a new `awaiting` set and dispatch one prompt per seat via
   * the sink. Any seat the sink reports as `seat_not_bound` gets an
   * immediate synthesized fallback response (see `fallbackResponseFor`),
   * which may trigger a flush before this method returns if every seat
   * was unbound.
   */
  private dispatchAwaiting(
    kind: AwaitingKind,
    phase: Phase,
    seats: ReadonlyArray<number>,
  ): void {
    const roundIdBySeat = new Map<number, string>();
    const responseBySeat = new Map<number, AgentResponse>();
    // Pre-populate roundIds before any send. This keeps the awaiting
    // set internally consistent even under reentrant test sinks.
    for (const seat of seats) {
      roundIdBySeat.set(seat, this.idGen());
    }

    const awaiting: Awaiting = {
      kind,
      phase,
      seats,
      roundIdBySeat,
      responseBySeat,
    };
    this.awaiting = awaiting;

    const unbound: number[] = [];
    for (const seat of seats) {
      const roundId = roundIdBySeat.get(seat);
      if (roundId === undefined) continue;
      const prompt = this.buildPrompt(seat, phase, kind, roundId);
      const result = this.deps.sink.sendPrompt(
        this.deps.matchId,
        seat,
        prompt,
      );
      if (!result.ok) {
        unbound.push(seat);
      }
      // Notify the effect store that this seat has been prompted —
      // "turn"-duration effects on this seat must expire now, so a
      // second prompt to the same seat in the same round (e.g. hunter
      // dying mid-round) does not see an already-consumed card effect.
      this.deps.cardEffects?.onSeatPrompted(seat, this.state.round, phase);
    }

    // Synthesize responses for any seat the sink could not reach.
    for (const seat of unbound) {
      const roundId = roundIdBySeat.get(seat);
      if (roundId === undefined) continue;
      if (responseBySeat.has(seat)) continue;
      const fallback = this.fallbackResponseFor(kind, seat, roundId);
      responseBySeat.set(seat, fallback);
    }

    if (
      this.awaiting === awaiting &&
      responseBySeat.size === seats.length
    ) {
      // All seats were unbound (or all fallbacks filled the set before
      // any real response arrived). Flush now; driveUntilBlocked keeps
      // the engine moving.
      this.flushAwaiting();
    }
  }

  /**
   * Take the currently collected responses, fold them into a single
   * `FsmInput`, apply it, and resume driving. Also clears `awaiting`
   * before applying so that `onAgentAction` calls landing during the
   * apply don't double-fire.
   */
  private flushAwaiting(): void {
    const awaiting = this.awaiting;
    if (!awaiting) return;
    this.awaiting = null;

    const input = this.buildInputFromResponses(awaiting);
    this.applyInput(input);
    this.driveUntilBlocked();
  }

  /**
   * Apply a single FSM input. Rejects surface as engine bugs (the
   * engine should never produce an input the FSM refuses), so we
   * throw — callers can catch at the adapter layer.
   */
  private applyInput(input: FsmInput): void {
    const previousRound = this.state.round;
    const result = step(this.state, input);
    if (!result.ok) {
      throw new Error(
        `MatchEngine.applyInput: FSM rejected ${input.kind} — ${result.reason}: ${result.message}`,
      );
    }
    this.state = result.next;
    if (this.deps.onEvent) {
      for (const event of result.emitted) {
        this.deps.onEvent(event);
      }
    }
    // Notify the effect store of a round flip so it can expire
    // "round"-duration effects and any stale reverseQueue latch. Called
    // AFTER state is committed so the store sees the new round number.
    if (this.state.round !== previousRound) {
      this.deps.cardEffects?.onRoundChange(this.state.round);
    }
  }

  // -------------------------------------------------------------------------
  // Prompt construction
  // -------------------------------------------------------------------------

  private buildPrompt(
    seat: number,
    phase: Phase,
    kind: AwaitingKind,
    roundId: string,
  ): AgentPrompt {
    const viewer = this.viewerFor(seat);
    const budget = this.budgetFor(kind);
    return {
      type: "prompt",
      matchId: this.deps.matchId,
      roundId,
      seat,
      phase,
      rolePrivate: this.buildRolePrivate(seat),
      publicState: this.buildPublicState(viewer),
      activeCards: this.buildActiveCards(seat, phase),
      actionRequired: {
        kind: this.actionKindFor(kind),
        options: this.actionOptionsFor(kind, seat),
        maxTokens: budget.maxTokens,
        deadlineMs: budget.deadlineMs,
      },
    };
  }

  private buildRolePrivate(seat: number): RolePrivateState {
    const seatState = this.state.seats.find((s) => s.seatNo === seat);
    if (!seatState) return { role: "villager" };

    switch (seatState.role) {
      case "villager":
        return { role: "villager" };
      case "werewolf": {
        const teammates = this.state.seats
          .filter((s) => s.role === "werewolf" && s.seatNo !== seat)
          .map((s) => s.seatNo);
        return { role: "werewolf", teammates };
      }
      case "seer": {
        // Scan the event stream for seer_check_result rows visible to
        // this seer. Each one is tagged `seat:<seer>` by the FSM, so we
        // simply filter by that visibility plus the kind.
        const ownVisibility = `seat:${seat}`;
        const checks: Array<{
          round: number;
          seat: number;
          isWerewolf: boolean;
        }> = [];
        for (const e of this.state.events) {
          if (e.kind !== "seer_check_result") continue;
          if (e.visibility !== ownVisibility) continue;
          const payload = e.payload as {
            target?: unknown;
            isWerewolf?: unknown;
          };
          if (
            typeof payload.target === "number" &&
            typeof payload.isWerewolf === "boolean"
          ) {
            checks.push({
              round: e.round,
              seat: payload.target,
              isWerewolf: payload.isWerewolf,
            });
          }
        }
        return { role: "seer", checks };
      }
      case "witch": {
        const base = {
          role: "witch" as const,
          healUsed: !this.state.witchHealAvailable,
          poisonUsed: !this.state.witchPoisonAvailable,
        };
        // Only tell the witch about tonight's wolf pick while we are
        // actually asking her to act. Leaking this in earlier phases
        // would hand her information the standard rules don't allow.
        if (
          this.state.phase === "night_witch" &&
          this.state.pendingNightKill !== null
        ) {
          return { ...base, tonightDeathTarget: this.state.pendingNightKill };
        }
        return base;
      }
      case "hunter":
        return { role: "hunter" };
    }
  }

  private buildPublicState(viewer: Viewer): AgentPrompt["publicState"] {
    const alive: number[] = [];
    for (const s of this.state.seats) {
      if (s.alive) alive.push(s.seatNo);
    }

    const transcripts: PublicTranscriptEntry[] = [];
    const events: PublicEventEntry[] = [];
    for (const e of this.state.events) {
      if (!canSee(e, viewer)) continue;
      events.push({
        round: e.round,
        kind: e.kind,
        payload: e.payload as Record<string, unknown>,
      });
      if (e.kind === "day_speech") {
        const payload = e.payload as { seat?: unknown; content?: unknown };
        if (
          typeof payload.seat === "number" &&
          typeof payload.content === "string"
        ) {
          transcripts.push({
            round: e.round,
            seat: payload.seat,
            content: payload.content,
          });
        }
      }
    }

    return {
      alive,
      day: this.state.round,
      transcripts,
      events,
    };
  }

  private viewerFor(seat: number): Viewer {
    const seatState = this.state.seats.find((s) => s.seatNo === seat);
    if (!seatState) {
      return { seat, alive: false, faction: "villagers" };
    }
    return {
      seat,
      alive: seatState.alive,
      faction: seatState.faction,
    };
  }

  private actionKindFor(kind: AwaitingKind): ProtocolActionKind {
    switch (kind) {
      case "wolf_vote":
        return "pick_target";
      case "seer_check":
        return "pick_target";
      case "witch_action":
        return "use_potion";
      case "day_speak":
        return "speak";
      case "day_vote":
        return "vote";
      case "hunter_shot":
        return "pick_target";
    }
  }

  /**
   * Suggested targets for the agent. `null` means "no constraint"
   * (open-ended phases like speech and witch potion). The FSM accepts
   * any valid target regardless — options are guidance, not an ACL.
   */
  private actionOptionsFor(
    kind: AwaitingKind,
    seat: number,
  ): number[] | null {
    switch (kind) {
      case "wolf_vote":
        // Living non-wolves. Wolves can technically self-vote at the
        // FSM level, but we steer them toward villagers for sanity.
        return this.state.seats
          .filter((s) => s.alive && s.faction !== "wolves")
          .map((s) => s.seatNo);
      case "seer_check":
        return this.state.seats
          .filter((s) => s.alive && s.seatNo !== seat)
          .map((s) => s.seatNo);
      case "witch_action":
        return null;
      case "day_speak":
        return null;
      case "day_vote":
        return this.state.seats.filter((s) => s.alive).map((s) => s.seatNo);
      case "hunter_shot":
        return this.state.seats
          .filter((s) => s.alive)
          .map((s) => s.seatNo);
    }
  }

  private budgetFor(kind: AwaitingKind): PhaseBudget {
    switch (kind) {
      case "wolf_vote":
        return this.budgets.nightWolves;
      case "seer_check":
        return this.budgets.nightSeer;
      case "witch_action":
        return this.budgets.nightWitch;
      case "day_speak":
        return this.budgets.daySpeak;
      case "day_vote":
        return this.budgets.dayVote;
      case "hunter_shot":
        return this.budgets.hunterShot;
    }
  }

  // -------------------------------------------------------------------------
  // Response folding
  // -------------------------------------------------------------------------

  private buildInputFromResponses(awaiting: Awaiting): FsmInput {
    switch (awaiting.kind) {
      case "wolf_vote": {
        // Collect per-wolf decisions, then resolve via the canonical
        // multi-wolf resolver (human-priority → majority → alpha tiebreak).
        // All decisions here are "ai" — the "human" source only applies
        // once a direct human-click HTTP endpoint exists for wolf cards.
        const decisions: WolfClawDecision[] = [];
        const aliveWolfSeats = [...awaiting.seats];
        for (const seat of awaiting.seats) {
          const response = awaiting.responseBySeat.get(seat);
          const extracted = response
            ? this.extractPickTarget(response)
            : null;
          const targetSeat =
            extracted !== null && this.isLivingSeat(extracted)
              ? extracted
              : this.fallbackWolfTarget(seat);
          decisions.push({
            wolfSeat: seat,
            targetSeat,
            source: "ai",
            decidedAt: 0, // audit-only field; resolver never uses it for tiebreaking
          });
        }
        const resolution = resolveWolfClaw({ decisions, aliveWolfSeats });
        // Collapse all votes to finalTarget so the FSM's own tally always
        // agrees with the resolver's deterministic alpha-wolf outcome.
        const votes: WolfVote[] = aliveWolfSeats.map((seat) => ({
          seat,
          target: resolution.finalTarget,
        }));
        return { kind: "wolf_vote", votes };
      }
      case "seer_check": {
        const seat = awaiting.seats[0];
        if (seat === undefined) {
          return { kind: "seer_check", target: null };
        }
        const response = awaiting.responseBySeat.get(seat);
        const extracted = response
          ? this.extractPickTarget(response)
          : null;
        // Null for skip / bad response / dead seer — all indistinguishable.
        const target =
          extracted !== null && this.isLivingSeat(extracted)
            ? extracted
            : null;
        return { kind: "seer_check", target };
      }
      case "witch_action": {
        const seat = awaiting.seats[0];
        if (seat === undefined) {
          return { kind: "witch_action", potion: "none", target: null };
        }
        const response = awaiting.responseBySeat.get(seat);
        const choice = response
          ? this.clampWitchChoice(response)
          : { potion: "none" as const, target: null };
        return {
          kind: "witch_action",
          potion: choice.potion,
          target: choice.target,
        };
      }
      case "day_speak": {
        const seat = awaiting.seats[0];
        if (seat === undefined) {
          throw new Error("MatchEngine: day_speak awaiting without a seat");
        }
        const response = awaiting.responseBySeat.get(seat);
        const raw = response ? this.extractSpeechContent(response) : "";
        // word_limit lands on the speech here, before the FSM records
        // a `day_speech` event. This ensures the public transcript
        // matches what the card contract promised, regardless of
        // whether the LLM honoured the systemAppend instruction.
        const content =
          this.deps.cardEffects?.applyPostProcessSpeak(
            seat,
            this.state.round,
            awaiting.phase,
            raw,
          ) ?? raw;
        return { kind: "day_speak", seat, content };
      }
      case "day_vote": {
        const votes: DayVote[] = [];
        for (const seat of awaiting.seats) {
          const response = awaiting.responseBySeat.get(seat);
          const extracted = response
            ? this.extractVoteTarget(response)
            : null;
          const target =
            extracted !== null && this.isLivingSeat(extracted)
              ? extracted
              : this.fallbackDayTarget(seat);
          votes.push({ seat, target });
        }
        return { kind: "day_vote", votes };
      }
      case "hunter_shot": {
        const seat = awaiting.seats[0];
        if (seat === undefined) {
          return { kind: "hunter_shot", target: null };
        }
        const response = awaiting.responseBySeat.get(seat);
        const extracted = response
          ? this.extractPickTarget(response)
          : null;
        const target =
          extracted !== null && this.isLivingSeat(extracted)
            ? extracted
            : null;
        return { kind: "hunter_shot", target };
      }
    }
  }

  private extractPickTarget(response: AgentResponse): number | null {
    const action = response.action;
    if (action.kind === "pick_target") return action.target;
    if (action.kind === "vote") return action.target;
    return null;
  }

  private extractVoteTarget(response: AgentResponse): number | null {
    const action = response.action;
    if (action.kind === "vote") return action.target;
    if (action.kind === "pick_target") return action.target;
    return null;
  }

  private extractSpeechContent(response: AgentResponse): string {
    if (response.action.kind === "speak") return response.action.content;
    return "";
  }

  /**
   * Sanitize a witch response against the current state. This is where
   * we enforce "heal must match pendingNightKill" and "you cannot use a
   * potion you already spent" before handing control to the FSM. The
   * FSM would also reject these, but catching them here lets us fall
   * back to `none` silently instead of crashing the engine.
   */
  private clampWitchChoice(response: AgentResponse): {
    potion: WitchPotion;
    target: number | null;
  } {
    if (response.action.kind !== "use_potion") {
      return { potion: "none", target: null };
    }
    const witchSeat = this.state.seats.find((s) => s.role === "witch");
    if (!witchSeat || !witchSeat.alive) {
      return { potion: "none", target: null };
    }

    const raw = response.action;
    if (raw.potion === "none") {
      return { potion: "none", target: null };
    }

    if (raw.potion === "heal") {
      if (!this.state.witchHealAvailable) {
        return { potion: "none", target: null };
      }
      if (this.state.pendingNightKill === null) {
        return { potion: "none", target: null };
      }
      // Force the heal target to pendingNightKill even if the agent
      // named the wrong seat — healing anyone else is meaningless.
      return { potion: "heal", target: this.state.pendingNightKill };
    }

    if (raw.potion === "poison") {
      if (!this.state.witchPoisonAvailable) {
        return { potion: "none", target: null };
      }
      if (raw.target === null) {
        return { potion: "none", target: null };
      }
      if (!this.isLivingSeat(raw.target)) {
        return { potion: "none", target: null };
      }
      return { potion: "poison", target: raw.target };
    }

    return { potion: "none", target: null };
  }

  // -------------------------------------------------------------------------
  // Fallbacks for unbound seats
  // -------------------------------------------------------------------------

  /**
   * Build a synthesized `AgentResponse` for a seat whose bridge is not
   * currently bound. These responses never reach the wire — they're
   * folded into the FSM input directly — so they don't need to pass
   * `AgentResponseSchema`; we construct them in-memory.
   */
  private fallbackResponseFor(
    kind: AwaitingKind,
    seat: number,
    roundId: string,
  ): AgentResponse {
    const base = {
      type: "action" as const,
      matchId: this.deps.matchId,
      roundId,
      seat,
    };
    switch (kind) {
      case "wolf_vote":
        return {
          ...base,
          action: {
            kind: "pick_target",
            target: this.fallbackWolfTarget(seat),
          },
        };
      case "seer_check":
        // noop => extractPickTarget returns null => FSM receives
        // `target: null` which is the silent-skip shape. The dead
        // seer path is identical.
        return { ...base, action: { kind: "noop" } };
      case "witch_action":
        return {
          ...base,
          action: { kind: "use_potion", potion: "none", target: null },
        };
      case "day_speak":
        return { ...base, action: { kind: "speak", content: "…" } };
      case "day_vote":
        return {
          ...base,
          action: { kind: "vote", target: this.fallbackDayTarget(seat) },
        };
      case "hunter_shot":
        // noop => extracted null => FSM receives `target: null` which
        // is a valid voluntary skip for hunter_shot.
        return { ...base, action: { kind: "noop" } };
    }
  }

  /**
   * Deterministic safe default for an unbound / malformed wolf vote.
   * Prefers the smallest living non-wolf seat so wolves don't knife
   * each other by default. Falls back to any other living seat, and
   * finally to the voter itself (which the FSM accepts, though it's
   * gameplay-weird).
   */
  private fallbackWolfTarget(voterSeat: number): number {
    for (const s of this.state.seats) {
      if (s.alive && s.faction !== "wolves") return s.seatNo;
    }
    for (const s of this.state.seats) {
      if (s.alive && s.seatNo !== voterSeat) return s.seatNo;
    }
    return voterSeat;
  }

  /**
   * Deterministic safe default for an unbound / malformed day vote.
   * Smallest living non-self seat; self-vote as last resort.
   */
  private fallbackDayTarget(voterSeat: number): number {
    for (const s of this.state.seats) {
      if (s.alive && s.seatNo !== voterSeat) return s.seatNo;
    }
    return voterSeat;
  }

  // -------------------------------------------------------------------------
  // Card helpers
  // -------------------------------------------------------------------------

  /**
   * Build the `activeCards` array for the AgentPrompt sent to `seat`.
   *
   * Role_power cards are automatically active for the seat during their
   * respective phase — they always occupy one deck slot (forceEquip) and
   * the LLM must see them to produce the correct action kind. Spent one-shot
   * potions are excluded so the witch never sees a card she can't use.
   *
   * Interference and model_mechanics cards (word_limit, mute, amnesia, …)
   * require a full card-use tracking table (matchCardUses) that is not yet
   * wired into GameState. They will appear here once that follow-up lands.
   */
  private buildActiveCards(seat: number, phase: Phase): AgentPrompt["activeCards"] {
    const seatState = this.state.seats.find((s) => s.seatNo === seat);
    if (!seatState) return [];

    // Helper: look up autonomy for a card, falling back to a sentinel
    // when no reader is wired. The sentinel `null` signals "no stamp" —
    // without a reader we keep `data` absent to preserve the pre-port
    // wire shape (existing snapshot tests care).
    const autonomyFor = (cardId: CardId): CardAutonomyMode | null => {
      const port = this.deps.cardAutonomy;
      if (!port) return null;
      return port.getAutonomy(seat, cardId);
    };

    /** Merge `{ autonomy }` into an existing `data` object, if present. */
    const withAutonomy = (
      cardId: CardId,
      base: Record<string, unknown> | undefined,
    ): Record<string, unknown> | undefined => {
      const mode = autonomyFor(cardId);
      if (mode === null) return base;
      return { ...(base ?? {}), autonomy: mode };
    };

    type ActiveCard = AgentPrompt["activeCards"][number];
    const cards: AgentPrompt["activeCards"] = [];
    const pushCard = (
      id: CardId,
      category: ActiveCard["category"],
      base?: Record<string, unknown>,
    ) => {
      const data = withAutonomy(id, base);
      cards.push({
        id,
        category,
        ...(data !== undefined ? { data } : {}),
      });
    };

    switch (seatState.role) {
      case "werewolf":
        if (phase === "night_wolves") {
          pushCard("wolf_claw", "role_power");
        }
        break;
      case "witch":
        if (phase === "night_witch") {
          // Surface only the potions the witch can still use.
          if (this.state.witchHealAvailable) {
            pushCard("witch_antidote", "role_power");
          }
          if (this.state.witchPoisonAvailable) {
            pushCard("witch_poison", "role_power");
          }
        }
        break;
      case "seer":
        if (phase === "night_seer") {
          pushCard("seer_check", "role_power");
        }
        break;
      case "hunter":
        if (phase === "hunter_shot") {
          pushCard("hunter_shot", "role_power");
        }
        break;
      case "villager":
        break;
    }

    // Merge in any live non-role_power effects targeting this seat for
    // this phase. `data` carries modelOverride / historyCutoff payload
    // so bridges that honour those hooks can read them from the prompt
    // itself — no separate side-channel required.
    if (this.deps.cardEffects) {
      const extra = this.deps.cardEffects.listActiveCardsFor(
        seat,
        phase,
        this.state.round,
      );
      for (const card of extra) {
        pushCard(card.id, card.category, card.data);
      }
    }

    return cards;
  }

  // -------------------------------------------------------------------------
  // State helpers
  // -------------------------------------------------------------------------

  private livingSeats(): number[] {
    const out: number[] = [];
    for (const s of this.state.seats) if (s.alive) out.push(s.seatNo);
    return out;
  }

  private livingWolfSeats(): number[] {
    const out: number[] = [];
    for (const s of this.state.seats) {
      if (s.alive && s.faction === "wolves") out.push(s.seatNo);
    }
    return out;
  }

  private isLivingSeat(seatNo: number): boolean {
    const seat = this.state.seats.find((s) => s.seatNo === seatNo);
    return !!seat && seat.alive;
  }

  /**
   * Smallest living seat that has NOT yet spoken this round. Returns
   * null when every living seat has already spoken — but the FSM would
   * have flipped to `day_vote` on that speech, so we should never land
   * here in practice.
   */
  private pickNextSpeaker(): number | null {
    const spoken = new Set<number>();
    for (const e of this.state.events) {
      if (
        e.kind === "day_speech" &&
        e.round === this.state.round &&
        e.actorSeat !== null
      ) {
        spoken.add(e.actorSeat);
      }
    }
    let living = [...this.state.seats]
      .filter((s) => s.alive)
      .sort((a, b) => a.seatNo - b.seatNo);
    // wind_reverse card: flip the remaining queue to descending. The
    // port latch is sticky for the round (duration="round") and is
    // cleared on round flip, so every pickNextSpeaker call in this
    // round sees the reversed order — not just the first one.
    if (
      this.deps.cardEffects?.isReverseQueueActive(this.state.round) === true
    ) {
      // Mutate the iteration order only for the seats that have NOT
      // yet spoken. Already-spoken seats are unaffected by contract.
      const remaining = living.filter((s) => !spoken.has(s.seatNo));
      const alreadySpoken = living.filter((s) => spoken.has(s.seatNo));
      remaining.reverse();
      living = [...alreadySpoken, ...remaining];
    }
    for (const s of living) {
      if (!spoken.has(s.seatNo)) return s.seatNo;
    }
    return null;
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Default round-id generator. Produces a short, monotonic, base36
 * string (`r1`, `r2`, …) — not cryptographically unique, but stable
 * across test runs and easy to read in logs. Production callers that
 * care about uniqueness across matches should inject `crypto.randomUUID`
 * instead.
 */
function makeIdGen(): () => string {
  let seq = 0;
  return () => {
    seq += 1;
    return `r${seq.toString(36)}`;
  };
}

// `MatchConfig` is re-exported for callers that want to construct a
// MatchEngine without depending directly on `./types.js`.
export type { MatchConfig };

/**
 * Map an `(AwaitingKind, AgentAction)` pair to the specific role-power
 * card whose autonomy flag governs the action, or `null` when the
 * awaiting kind has no role-power card to gate on.
 *
 * This is where the witch's two-card pair is resolved: a `heal` potion
 * is gated on `witch_antidote`, a `poison` potion on `witch_poison`,
 * and an explicit `"none"` is ungated (always allowed regardless of
 * either card's autonomy). The wolf/seer/hunter cases are 1:1 to their
 * respective phases.
 */
function autonomyGatingCardFor(
  kind: AwaitingKind,
  action: AgentResponse["action"],
): CardId | null {
  switch (kind) {
    case "wolf_vote":
      return action.kind === "pick_target" ? "wolf_claw" : null;
    case "seer_check":
      return action.kind === "pick_target" ? "seer_check" : null;
    case "hunter_shot":
      return action.kind === "pick_target" ? "hunter_shot" : null;
    case "witch_action": {
      if (action.kind !== "use_potion") return null;
      if (action.potion === "heal") return "witch_antidote";
      if (action.potion === "poison") return "witch_poison";
      return null;
    }
    case "day_speak":
    case "day_vote":
      return null;
  }
}
