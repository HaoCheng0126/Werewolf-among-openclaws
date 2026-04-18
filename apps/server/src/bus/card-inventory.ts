/**
 * CardInventory — per-seat card hand tracking and card-play validation.
 *
 * M4 scope: this module owns the "hand of cards" for each seat in a
 * match and validates human-initiated play attempts coming in via the
 * HTTP `/api/matches/:id/play-card` route. Role_power cards with
 * `defaultAutonomy: "on"` are consumed by the engine through its own
 * FSM path (wolf_claw inside `resolveWolfClaw`, witch potions inside
 * `use_potion`, seer_check inside `pick_target`, hunter_shot inside the
 * `hunter_shot` phase). Those never flow through this inventory —
 * `playCard()` hard-refuses them. This keeps two game-logic sources of
 * truth cleanly separated:
 *
 *   - Engine-owned (role_power, LLM-played):
 *       wolf_claw, witch_poison, witch_antidote, seer_check, hunter_shot
 *
 *   - Inventory-owned (interference + model_mechanics, human-played):
 *       word_limit, wind_reverse, mute, amnesia, downgrade, overclock
 *
 * The inventory does NOT yet write card effects back into the engine's
 * prompt rendering. That wiring (skipSpeak / reverseQueue /
 * modelOverride / historyCutoff) is a follow-up incision — for now,
 * playing a card succeeds, consumes it from the hand, and lets the
 * coordinator broadcast a sanitized spectator event so the UI has
 * something to watch. The effect plumbing is the next milestone.
 *
 * Privacy rules enforced here:
 *   - Hands are per-seat private. `getHand()` is only called by the
 *     HTTP route AFTER it validates the caller's bridge auth token.
 *   - Night-phase plays are refused for non-role_power cards because
 *     every card in the inventory's domain lists only day phases in
 *     its `canApplyDuring`. A card-use event at night would leak
 *     "this seat is awake" and therefore their faction.
 */

import type {
  CardCategory,
  CardId,
  Phase,
} from "@openclaw-werewolf/protocol";
import {
  getCardDefinition,
  getForcedCardsForRole,
  listAllCards,
} from "@openclaw-werewolf/cards";
import type { SeatAssignment } from "../game/types.js";

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export type PlayRejectReason =
  | "unknown_card"
  | "not_in_hand"
  | "bad_target"
  | "wrong_phase"
  | "seat_dead";

export type PlayCardResult =
  | {
      readonly ok: true;
      readonly cardId: CardId;
      readonly category: CardCategory;
      readonly remainingHand: ReadonlyArray<CardId>;
    }
  | {
      readonly ok: false;
      readonly reason: PlayRejectReason;
      readonly message?: string;
    };

export interface PlayCardContext {
  readonly phase: Phase;
  readonly aliveSeats: ReadonlySet<number>;
}

// ---------------------------------------------------------------------------
// CardInventory
// ---------------------------------------------------------------------------

/**
 * Hand construction rule:
 *   - Every seat starts with the `forceEquip` cards for its role
 *     (e.g. witches get both potions, wolves get wolf_claw, villagers
 *     get nothing).
 *   - The inventory then tops the hand up to exactly `HAND_SIZE` slots
 *     with deterministically-chosen non-role_power cards (interference
 *     + model_mechanics) drawn via the injectable RNG.
 *   - Reusable cards (only `wolf_claw` today) stay in the hand when
 *     played; one-shot cards leave.
 */
const HAND_SIZE = 3;

export class CardInventory {
  private readonly hands = new Map<number, CardId[]>();
  private readonly rng: () => number;

  constructor(
    assignments: ReadonlyArray<SeatAssignment>,
    rng: () => number = Math.random,
  ) {
    this.rng = rng;
    const nonRolePool: ReadonlyArray<CardId> = listAllCards()
      .filter((c) => c.category !== "role_power")
      .map((c) => c.id);

    for (const a of assignments) {
      const forced = getForcedCardsForRole(a.role).map((c) => c.id);
      const hand: CardId[] = [...forced];
      // Top up with random non-role_power cards until HAND_SIZE.
      // Sampling WITHOUT replacement so the hand never shows the same
      // card twice.
      const remainingPool = nonRolePool.filter((id) => !hand.includes(id));
      const topUpCount = Math.max(0, HAND_SIZE - hand.length);
      for (let i = 0; i < topUpCount && remainingPool.length > 0; i += 1) {
        const idx = Math.floor(this.rng() * remainingPool.length);
        hand.push(remainingPool[idx]!);
        remainingPool.splice(idx, 1);
      }
      this.hands.set(a.seatNo, hand);
    }
  }

  /**
   * Return a defensive copy of the seat's current hand. Callers must
   * have already authenticated the request.
   */
  getHand(seat: number): ReadonlyArray<CardId> {
    const hand = this.hands.get(seat);
    return hand ? [...hand] : [];
  }

  /**
   * Validate and apply a human-initiated card play. Does NOT emit any
   * event — the caller (coordinator) decides whether and how to
   * broadcast. Returns `{ok: true}` with the post-play hand on success,
   * or a rejection reason on failure.
   *
   * Contract:
   *   - Role_power cards are refused with `unknown_card` to keep the
   *     FSM as the sole source of truth for role-driven game actions.
   *   - The card must currently be in the seat's hand.
   *   - The current `ctx.phase` must appear in the card's
   *     `canApplyDuring`.
   *   - Target semantics:
   *       "self"  → target must be null or equal to actor seat
   *       "other" → target must be a non-actor alive seat
   *       "any"   → target must be an alive seat (actor included)
   *   - Reusable cards are kept in the hand; one-shot cards are
   *     spliced out on success.
   */
  playCard(
    actorSeat: number,
    cardId: CardId,
    target: number | null,
    ctx: PlayCardContext,
  ): PlayCardResult {
    const def = getCardDefinition(cardId);

    // M4 routing: role_power cards flow through the engine's FSM, not
    // the inventory. Exposing them here would let a human double-cast
    // a witch potion via both paths.
    if (def.category === "role_power") {
      return {
        ok: false,
        reason: "unknown_card",
        message: "role_power cards are played by the engine, not the UI",
      };
    }

    const hand = this.hands.get(actorSeat);
    if (!hand) {
      return {
        ok: false,
        reason: "seat_dead",
        message: `seat ${actorSeat} has no inventory`,
      };
    }
    if (!ctx.aliveSeats.has(actorSeat)) {
      return { ok: false, reason: "seat_dead" };
    }

    const handIdx = hand.indexOf(cardId);
    if (handIdx < 0) {
      return { ok: false, reason: "not_in_hand" };
    }

    if (!def.effect.canApplyDuring.includes(ctx.phase)) {
      return {
        ok: false,
        reason: "wrong_phase",
        message: `${cardId} cannot be played during ${ctx.phase}`,
      };
    }

    const targetCheck = this.validateTarget(
      def.effect.targetKind,
      actorSeat,
      target,
      ctx.aliveSeats,
    );
    if (!targetCheck.ok) {
      return { ok: false, reason: "bad_target", message: targetCheck.message };
    }

    // Commit: splice the card out of the hand unless reusable.
    if (!def.effect.reusable) {
      hand.splice(handIdx, 1);
    }

    return {
      ok: true,
      cardId,
      category: def.category,
      remainingHand: [...hand],
    };
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  private validateTarget(
    kind: "self" | "other" | "any",
    actorSeat: number,
    target: number | null,
    aliveSeats: ReadonlySet<number>,
  ): { ok: true } | { ok: false; message: string } {
    switch (kind) {
      case "self": {
        if (target !== null && target !== actorSeat) {
          return {
            ok: false,
            message: "self-targeted card requires target=null or target=actor",
          };
        }
        return { ok: true };
      }
      case "other": {
        if (target === null) {
          return { ok: false, message: "target required" };
        }
        if (target === actorSeat) {
          return { ok: false, message: "cannot target self" };
        }
        if (!aliveSeats.has(target)) {
          return { ok: false, message: `seat ${target} is not alive` };
        }
        return { ok: true };
      }
      case "any": {
        if (target === null) {
          return { ok: false, message: "target required" };
        }
        if (!aliveSeats.has(target)) {
          return { ok: false, message: `seat ${target} is not alive` };
        }
        return { ok: true };
      }
      default: {
        const _exhaustive: never = kind;
        void _exhaustive;
        return { ok: false, message: "invalid target kind" };
      }
    }
  }
}
