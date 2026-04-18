/**
 * EffectStore — tracks live card effects for one match and surfaces
 * them to the engine through a narrow port.
 *
 * The M4 core path (CardInventory + playCard HTTP) already consumes a
 * card from a seat's hand and emits a sanitized `card_played` event,
 * but the card's effect was never written back into prompt rendering.
 * This module is that write-back: it buffers every applied effect
 * along with its duration and phase mask, expires them on the right
 * signal (`onSeatPrompted` for turn, `onRoundChange` for round, never
 * for match), and exposes the subset the engine needs per decision
 * point:
 *
 *   - `hasSkipSpeak(seat, round)`    — day_speak dispatch skip
 *   - `isReverseQueueActive(round)`  — day_speak order reversal, sticky
 *       for the round; cleared on round flip
 *   - `listActiveCardsFor(seat, phase, round)` — surfaced in
 *       AgentPrompt.activeCards with `modelOverride` / `historyCutoff`
 *       payload encoded in the `data` field of each entry
 *   - `applyPostProcessSpeak(seat, round, content)` — word_limit
 *       truncation applied before the `day_speech` event lands
 *
 * Invariants:
 *   - The store never holds a role_power effect. Coordinator filters
 *     those out before calling `apply()` (they flow through the FSM).
 *   - Memoized hook values (`modelOverride`, `historyCutoff`) are
 *     computed once at `apply()` time from a canonical `CardContext`.
 *     Re-evaluating per-read would be wasted work — card hooks in the
 *     current registry are pure functions of the snapshot given at
 *     play time.
 *   - "Turn" duration expires the moment the target is prompted.
 *     "Round" duration expires on a round flip (detected via
 *     `onRoundChange`). "Match" never expires.
 *   - `reverseQueue` is a round-scoped latch: once set it stays true
 *     for every `isReverseQueueActive(round)` call in that round, so
 *     each `pickNextSpeaker` in day_speak sees the reversed order.
 *     Stale requests from a previous round are auto-cleared on the
 *     round flip.
 */

import type {
  CardCategory,
  CardId,
  Phase,
} from "@openclaw-werewolf/protocol";
import type {
  CardContext,
  HistoryCutoff,
  ModelOverride,
} from "@openclaw-werewolf/cards";
import { getCardDefinition } from "@openclaw-werewolf/cards";

// ---------------------------------------------------------------------------
// Public surface
// ---------------------------------------------------------------------------

/**
 * The render-side view of a live card effect, as it appears on the
 * target's AgentPrompt.activeCards list. Mirrors the protocol's
 * `ActiveCardSchema` shape — `data` is an opaque object that bridge /
 * prompt renderers consume (e.g. `{ modelOverride, historyCutoff }`).
 */
export interface ActiveCardRender {
  readonly id: CardId;
  readonly category: CardCategory;
  readonly data?: Readonly<Record<string, unknown>>;
}

/**
 * Narrow interface the engine uses to consult the effect store. Lives
 * as a type-only contract so the engine never reaches into EffectStore
 * internals and tests can stub it.
 */
export interface CardEffectPort {
  hasSkipSpeak(seat: number, round: number): boolean;
  isReverseQueueActive(round: number): boolean;
  listActiveCardsFor(
    seat: number,
    phase: Phase,
    round: number,
  ): ReadonlyArray<ActiveCardRender>;
  applyPostProcessSpeak(
    seat: number,
    round: number,
    phase: Phase,
    content: string,
  ): string;
  onSeatPrompted(seat: number, round: number, phase: Phase): void;
  onRoundChange(newRound: number): void;
}

/**
 * Arguments to `EffectStore.apply`. All resolved by the coordinator
 * from the validated card-play request + current FSM state.
 */
export interface ApplyEffectArgs {
  readonly cardId: CardId;
  readonly category: CardCategory;
  readonly actorSeat: number;
  readonly targetSeat: number;
  readonly round: number;
  readonly phase: Phase;
  /**
   * Snapshot used to evaluate card hooks at play time. Hooks are pure
   * functions of their inputs, so we memoize `modelOverride()` and
   * `historyCutoff()` right here and never re-run them.
   */
  readonly ctx: CardContext;
}

// ---------------------------------------------------------------------------
// Internals
// ---------------------------------------------------------------------------

/** One live effect in the store. */
interface ActiveEffect {
  readonly cardId: CardId;
  readonly category: CardCategory;
  readonly actorSeat: number;
  readonly targetSeat: number;
  readonly duration: "turn" | "round" | "match";
  readonly phases: ReadonlyArray<Phase>;
  readonly skipSpeak: boolean;
  readonly postProcessSpeak:
    | ((content: string, ctx: CardContext) => string)
    | null;
  readonly postProcessCtx: CardContext | null;
  readonly modelOverride: ModelOverride | null;
  readonly historyCutoff: HistoryCutoff | null;
}

// ---------------------------------------------------------------------------
// EffectStore
// ---------------------------------------------------------------------------

export class EffectStore implements CardEffectPort {
  private effects: ActiveEffect[] = [];
  /** Last round seen via `onRoundChange`. Used to auto-clear stale state. */
  private currentRound = 0;
  /** True when a wind_reverse effect has landed in the current round. */
  private reverseQueueActive = false;
  /** Round in which the reverseQueue latch was placed. */
  private reverseQueueRound = -1;

  /**
   * Register a new effect. The coordinator calls this only AFTER the
   * card has been validated + spliced from the seat's hand. Role_power
   * cards must not reach here — they're engine-owned and playing them
   * via this path would double-fire.
   */
  apply(args: ApplyEffectArgs): void {
    if (args.category === "role_power") {
      // Defensive: registry + coordinator should both refuse, but we
      // still harden the store so a misrouted call can't corrupt
      // engine state through the effect layer.
      return;
    }
    const def = getCardDefinition(args.cardId);
    const effect = def.effect;

    const modelOverride =
      typeof effect.modelOverride === "function"
        ? effect.modelOverride(args.ctx) ?? null
        : null;
    const historyCutoff =
      typeof effect.historyCutoff === "function"
        ? effect.historyCutoff(args.ctx) ?? null
        : null;

    const active: ActiveEffect = {
      cardId: args.cardId,
      category: args.category,
      actorSeat: args.actorSeat,
      targetSeat: args.targetSeat,
      duration: effect.duration,
      phases: effect.canApplyDuring,
      skipSpeak: effect.skipSpeak === true,
      postProcessSpeak:
        typeof effect.postProcessSpeak === "function"
          ? effect.postProcessSpeak
          : null,
      postProcessCtx:
        typeof effect.postProcessSpeak === "function" ? args.ctx : null,
      modelOverride,
      historyCutoff,
    };
    this.effects.push(active);

    if (effect.reverseQueue === true) {
      // reverseQueue is not stored as an ActiveEffect — it's a signal,
      // not a durable modifier on any seat. Represent it with a tiny
      // latch so every pickNextSpeaker call in the round sees the
      // reversed order. Cleared on the round flip.
      this.reverseQueueActive = true;
      this.reverseQueueRound = args.round;
    }
  }

  // -------------------------------------------------------------------------
  // CardEffectPort
  // -------------------------------------------------------------------------

  hasSkipSpeak(seat: number, round: number): boolean {
    for (const e of this.effects) {
      if (!e.skipSpeak) continue;
      if (e.targetSeat !== seat) continue;
      if (!this.isActiveInRound(e, round)) continue;
      if (!e.phases.includes("day_speak")) continue;
      return true;
    }
    return false;
  }

  isReverseQueueActive(round: number): boolean {
    if (!this.reverseQueueActive) return false;
    // Stale latch from a previous round; lazy-clear and report
    // inactive so the engine never applies an ancient reversal.
    if (this.reverseQueueRound !== round) {
      this.reverseQueueActive = false;
      this.reverseQueueRound = -1;
      return false;
    }
    return true;
  }

  listActiveCardsFor(
    seat: number,
    phase: Phase,
    round: number,
  ): ReadonlyArray<ActiveCardRender> {
    const out: ActiveCardRender[] = [];
    for (const e of this.effects) {
      if (e.targetSeat !== seat) continue;
      if (!this.isActiveInRound(e, round)) continue;
      if (!e.phases.includes(phase)) continue;

      const data: Record<string, unknown> = {};
      if (e.modelOverride !== null) data.modelOverride = e.modelOverride;
      if (e.historyCutoff !== null) data.historyCutoff = e.historyCutoff;

      out.push({
        id: e.cardId,
        category: e.category,
        ...(Object.keys(data).length > 0 ? { data } : {}),
      });
    }
    return out;
  }

  applyPostProcessSpeak(
    seat: number,
    round: number,
    phase: Phase,
    content: string,
  ): string {
    let current = content;
    for (const e of this.effects) {
      if (e.postProcessSpeak === null) continue;
      if (e.targetSeat !== seat) continue;
      if (!this.isActiveInRound(e, round)) continue;
      if (!e.phases.includes(phase)) continue;
      const ctx = e.postProcessCtx;
      if (ctx === null) continue;
      current = e.postProcessSpeak(current, ctx);
    }
    return current;
  }

  onSeatPrompted(seat: number, _round: number, _phase: Phase): void {
    // Expire every "turn"-duration effect targeting this seat. Any
    // hook that fired against this prompt has now done its job.
    this.effects = this.effects.filter(
      (e) => !(e.duration === "turn" && e.targetSeat === seat),
    );
  }

  onRoundChange(newRound: number): void {
    if (newRound === this.currentRound) return;
    this.currentRound = newRound;
    // Expire "round"-duration effects.
    this.effects = this.effects.filter((e) => e.duration !== "round");
    // Drop any reverseQueue latch from a prior round — it's explicitly
    // a single-round signal.
    if (this.reverseQueueRound !== newRound) {
      this.reverseQueueActive = false;
      this.reverseQueueRound = -1;
    }
  }

  // -------------------------------------------------------------------------
  // Test introspection (no production call sites)
  // -------------------------------------------------------------------------

  /** Active effect count, for assertions. */
  size(): number {
    return this.effects.length;
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  private isActiveInRound(effect: ActiveEffect, round: number): boolean {
    // "turn" and "round" durations are managed by the expiry hooks —
    // if they're still in `this.effects`, they're still live. The
    // only time-of-read check we need is a round bound for effects
    // applied mid-round: effects that landed in round R apply for R
    // onward (until their duration expires them).
    if (round < 0) return false;
    void effect;
    return true;
  }
}
