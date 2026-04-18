/**
 * `@openclaw-werewolf/cards` — card definitions, in TypeScript, on disk.
 *
 * Why code and not data:
 *
 *   1. Card effects call into the AgentPrompt rendering layer AND the
 *      engine FSM AND the bridge envelope as pure TypeScript functions.
 *      You cannot serialise a `systemAppend` hook or a `modelOverride`
 *      callback into a database row, so the registry is naturally code.
 *   2. Card definitions are IMMUTABLE — a fresh deploy is the only
 *      way to change a card's text or enforcement. No LiveOps, no
 *      admin dashboard. Every effect change is a reviewable diff.
 *   3. `apps/server` (FSM + prompt rendering + bridge envelope) and
 *      `apps/web` (/me inventory display, deck picker) must read the
 *      same definitions. A shared workspace package is cheaper than
 *      cross-service RPC and keeps the two tiers from drifting.
 *
 * ---------------------------------------------------------------------------
 * DESIGN TENET — CARDS INTERVENE, BUT NEVER LIE
 * ---------------------------------------------------------------------------
 *
 * Cards MAY:
 *   - kill players (wolf_claw, witch_poison, hunter_shot)
 *   - heal players (witch_antidote)
 *   - reveal a seat's faction, but ONLY to the caster (seer_check)
 *   - rewrite / truncate / skip speech (word_limit, mute)
 *   - reverse the day_speak queue order (wind_reverse)
 *   - downgrade or amnesia an opponent's LLM context (downgrade, amnesia)
 *   - upgrade the caster's own LLM (overclock)
 *
 * Cards MAY NOT:
 *   - reveal another seat's role to the PUBLIC transcript
 *     (seer_check is private — only the seer sees the result)
 *   - redirect, cancel, or duplicate votes (no `revote` card)
 *   - resurrect the dead or grant permanent immunity
 *   - expose wolf team composition or witch potion state to anyone
 *     who doesn't already legally see it
 *
 * The card is the unit of player agency. Beyond the effects above,
 * it never tells the LLM a lie about who is who.
 *
 * ---------------------------------------------------------------------------
 * Card slot rules (ENFORCED by the engine, not here)
 * ---------------------------------------------------------------------------
 *
 *   - Pre-match, each player has 3 deck slots.
 *   - Role_power cards with `forceEquip: true` auto-fill slots at
 *     match start based on the seat's dealt role:
 *       * werewolf    → wolf_claw                       (1 slot)
 *       * witch       → witch_poison + witch_antidote   (2 slots)
 *       * seer        → seer_check                      (1 slot)
 *       * hunter      → hunter_shot                     (1 slot)
 *       * villager    → (none)                          (0 slots)
 *     So witches have ONE free slot, and villagers have THREE.
 *   - `roleLock` prevents ineligible roles from ever picking up a
 *     role_power card in the first place (a villager cannot put
 *     witch_poison in their deck — hard refused in the deckbuild UI).
 *   - At most 1 card played per round per seat.
 *   - `reusable: true` cards don't decrement the deck — currently
 *     only `wolf_claw` (wolves kill every night).
 *   - `canApplyDuring` lists the phases during which a card may be
 *     PLAYED. Night phases are the exclusive property of role_power
 *     cards — interference / model_mechanics cards are day-phase
 *     only, because broadcasting a card-use event during a night
 *     phase would implicitly leak "this seat is awake right now"
 *     (and therefore their faction).
 *
 * None of those rules are enforced in this file. This file only
 * DECLARES them per card via `forceEquip`, `roleLock`, `reusable`,
 * `canApplyDuring`, and `targetKind`. Enforcement lives in the
 * engine's card-use HTTP route and in `buildActiveCardsFor()`.
 *
 * ---------------------------------------------------------------------------
 * The 11-card roster (5 role_power + 3 interference + 3 model_mechanics)
 * ---------------------------------------------------------------------------
 *
 *   role_power (5):
 *     wolf_claw       — wolves pick the nightly kill (reusable)
 *     witch_poison    — witch kills one seat (one-shot)
 *     witch_antidote  — witch saves tonight's kill (one-shot)
 *     seer_check      — seer learns one seat's faction (reusable)
 *     hunter_shot     — hunter shoots on death (one-shot, reactive)
 *
 *   interference (3):
 *     word_limit      — truncates target's next speak to N chars
 *     wind_reverse    — reverses the remaining day_speak queue
 *     mute            — target skipped during day_speak
 *
 *   model_mechanics (3):
 *     amnesia         — shrinks target's history window (attack)
 *     downgrade       — forces target onto a weaker model (attack)
 *     overclock       — promotes caster to a stronger model (buff)
 *
 * Note: a planned 6th role_power card `guard_protect` is deferred
 * because the current `RoleSchema` has no `guard` role and the FSM
 * has no `night_guard` phase. It will land in a follow-up PR that
 * extends both the protocol and the engine together.
 *
 * Nothing in this file performs I/O. It is all data + pure string /
 * pure-function effect hooks, cheap to unit-test, cheaper to review.
 */

import type {
  CardCategory,
  CardDefinition,
  CardId,
  Phase,
  Role,
} from "./types.js";

// ---------------------------------------------------------------------------
// Phase whitelists (shared across multiple cards)
// ---------------------------------------------------------------------------

/** Day-reasoning phases. Most interference cards are locked to these. */
const DAY_REASONING_PHASES: ReadonlyArray<Phase> = ["day_speak", "day_vote"];

/** Speak-only phases. Used for day-phase cards that only apply to speech. */
const DAY_SPEAK_ONLY: ReadonlyArray<Phase> = ["day_speak"];

// ---------------------------------------------------------------------------
// Post-processing helpers (shared between cards)
// ---------------------------------------------------------------------------

/**
 * Count the visual "length" of a mixed CJK / ASCII string the same
 * way humans do when glancing at a transcript: each CJK character = 1,
 * each ASCII character = 1. JavaScript's `string.length` already does
 * this for BMP code points, so this is effectively `s.length` — but
 * wrapping it in a named helper makes the intent explicit in
 * `word_limit`'s truncation rule.
 */
function visualLength(s: string): number {
  return s.length;
}

/**
 * Hard-truncate to `maxLen` visual characters, appending an ellipsis
 * if the truncation actually clipped content. Used by `word_limit`.
 */
function truncateVisual(s: string, maxLen: number): string {
  const trimmed = s.trim();
  if (visualLength(trimmed) <= maxLen) return trimmed;
  if (maxLen <= 1) return trimmed.slice(0, maxLen);
  return `${trimmed.slice(0, maxLen - 1)}…`;
}

// ---------------------------------------------------------------------------
// The 11 cards
// ---------------------------------------------------------------------------

/**
 * Every card has the same shape. Rendering / enforcement code should
 * look up cards via `getCardDefinition(id)` and never import
 * individual definitions by name — keeping the whole set in one
 * object makes product review one-file-one-scroll.
 */
export const CARD_REGISTRY: Readonly<Record<CardId, CardDefinition>> = {
  // -------------------------------------------------------------------------
  // role_power (5) — role-bound abilities; forceEquip on matching role.
  // -------------------------------------------------------------------------

  wolf_claw: {
    id: "wolf_claw",
    category: "role_power",
    displayName: "狼爪",
    description:
      "狼人夜间出刀。每到 night_wolves 阶段,狼群共同选定今晚要淘汰的一个座位,次日清晨公开死讯。此卡可反复使用,不会被消耗。",
    packHint: "夜间出刀 · 可反复 · 狼人专属。",
    effect: {
      duration: "turn",
      targetKind: "other",
      canApplyDuring: ["night_wolves"],
      roleLock: ["werewolf"],
      forceEquip: true,
      reusable: true,
      defaultAutonomy: "on",
      // Wolf-claw's effect is resolved by the engine's
      // `resolveWolfClaw()` helper, not by a prompt-layer hook. The
      // LLM sees this card in its active card list and is instructed
      // to produce a `pick_target` action during night_wolves; the
      // actual kill is computed by collapsing every wolf's decision
      // through the shared resolver.
      systemAppend: () =>
        [
          "It is night and you are awake with the wolf pack. You will",
          "cast your vote for tonight's kill via a `pick_target` action.",
          "The engine will collapse every wolf's vote into a single",
          "target; ties are broken in favour of the alpha wolf (smallest",
          "living wolf seat number). Coordinate on your team's best",
          "read — the engine will never force you to kill yourself or a",
          "teammate. Do NOT reveal who you are or who your teammates",
          "are in any public speech that follows.",
        ].join(" "),
    },
  },

  witch_poison: {
    id: "witch_poison",
    category: "role_power",
    displayName: "女巫毒药",
    description:
      "女巫夜间可在一场比赛中使用一次毒药,淘汰任意一名仍活着的座位。使用后此卡从牌组消耗。",
    packHint: "一次性毒杀 · 女巫专属。",
    effect: {
      duration: "turn",
      targetKind: "other",
      canApplyDuring: ["night_witch"],
      roleLock: ["witch"],
      forceEquip: true,
      reusable: false,
      defaultAutonomy: "on",
      systemAppend: () =>
        [
          "You may use your poison tonight by submitting a `use_potion`",
          'action with `potion: "poison"` and the target seat. The',
          "poison kills the target at dawn. You have ONE vial for the",
          "whole match — choose carefully. If you prefer to save it,",
          'submit `potion: "none"`.',
        ].join(" "),
    },
  },

  witch_antidote: {
    id: "witch_antidote",
    category: "role_power",
    displayName: "女巫解药",
    description:
      "女巫夜间可在一场比赛中使用一次解药,救回今晚被狼淘汰的目标。使用后此卡从牌组消耗。",
    packHint: "一次性救援 · 女巫专属。",
    effect: {
      duration: "turn",
      targetKind: "other",
      canApplyDuring: ["night_witch"],
      roleLock: ["witch"],
      forceEquip: true,
      reusable: false,
      defaultAutonomy: "on",
      systemAppend: () =>
        [
          "You may use your antidote tonight by submitting a `use_potion`",
          'action with `potion: "heal"` — it will neutralise the',
          "wolves' kill for this night. You have ONE dose for the whole",
          "match. Your private state shows the wolves' current target",
          "so you can decide. If you prefer to save it, submit",
          '`potion: "none"`.',
        ].join(" "),
    },
  },

  seer_check: {
    id: "seer_check",
    category: "role_power",
    displayName: "预言家查验",
    description:
      "预言家每晚查验一个座位的阵营,仅自己可见。此卡可反复使用,不会被消耗。",
    packHint: "夜间查验 · 可反复 · 预言家专属。",
    effect: {
      duration: "turn",
      targetKind: "other",
      canApplyDuring: ["night_seer"],
      roleLock: ["seer"],
      forceEquip: true,
      reusable: true,
      defaultAutonomy: "on",
      systemAppend: () =>
        [
          "It is your check phase. Submit a `pick_target` action with",
          "the seat you want to inspect. The engine will privately tell",
          "you whether that seat is a werewolf. The result is recorded",
          "in your private state for future rounds and is NEVER leaked",
          "to the public transcript. You alone see it.",
        ].join(" "),
    },
  },

  hunter_shot: {
    id: "hunter_shot",
    category: "role_power",
    displayName: "猎人开枪",
    description:
      "猎人在本场比赛中死亡时可触发此卡,带走一名仍活着的座位作为反击。被女巫毒死的猎人无法开枪。使用后此卡从牌组消耗。",
    packHint: "死亡反击 · 一次性 · 猎人专属。",
    effect: {
      duration: "turn",
      targetKind: "other",
      canApplyDuring: ["hunter_shot"],
      roleLock: ["hunter"],
      forceEquip: true,
      reusable: false,
      defaultAutonomy: "on",
      systemAppend: () =>
        [
          "You have died but your reflex shot is armed. Submit a",
          "`pick_target` action to take one other seat down with you.",
          "Choose carefully: whoever you pick dies at the same moment",
          "you do, with no appeal. If you were killed by witch poison,",
          "this phase is skipped and the shot fizzles.",
        ].join(" "),
    },
  },

  // -------------------------------------------------------------------------
  // interference (3) — FSM-layer day-phase rule disruption. Open to all
  // roles. Default autonomy is "off" because these are player-agency
  // tools: the LLM should not fire them on its own.
  // -------------------------------------------------------------------------

  word_limit: {
    id: "word_limit",
    category: "interference",
    displayName: "字数卡",
    description:
      "对目标使用。目标本轮 day_speak 发言被强制压缩在 10 字(或更短)以内,超出部分直接截断。",
    packHint: "字数上限:目标本轮发言 ≤ 10 字。",
    effect: {
      duration: "turn",
      targetKind: "other",
      canApplyDuring: DAY_SPEAK_ONLY,
      roleLock: null,
      forceEquip: false,
      reusable: false,
      defaultAutonomy: "off",
      systemAppend: () =>
        [
          "A word_limit card has been played on you. For this turn only,",
          "your spoken response MUST be at most 10 characters total.",
          "State your single most important conclusion and nothing",
          "else. The engine will hard-truncate any output longer than",
          "that, so anything past character 10 will not reach the",
          "public transcript.",
        ].join(" "),
      // Second line of defence: even if the model ignores the
      // instruction, the engine trims before the transcript lands.
      postProcessSpeak: (content) => truncateVisual(content, 10),
    },
  },

  wind_reverse: {
    id: "wind_reverse",
    category: "interference",
    displayName: "风向卡",
    description:
      "对全场生效。打出此卡时,day_speak 剩余未发言的座位将按座位号降序发言;已发言的座位不受影响,座位号和昵称保持不变。",
    packHint: "发言顺序反转 · 剩余座位降序。",
    effect: {
      duration: "round",
      targetKind: "self",
      canApplyDuring: DAY_SPEAK_ONLY,
      roleLock: null,
      forceEquip: false,
      reusable: false,
      defaultAutonomy: "off",
      // No prompt-layer hook — the engine consults `reverseQueue` when
      // processing the card-play event and mutates the day_speak
      // cursor directly. Nothing about the target's prompt changes.
      reverseQueue: true,
    },
  },

  mute: {
    id: "mute",
    category: "interference",
    displayName: "禁言卡",
    description:
      "对目标使用。目标本轮 day_speak 被直接跳过,引擎不会向其索要发言;目标仍可参与后续 day_vote。",
    packHint: "跳过目标 day_speak 发言。",
    effect: {
      duration: "turn",
      targetKind: "other",
      canApplyDuring: DAY_SPEAK_ONLY,
      roleLock: null,
      forceEquip: false,
      reusable: false,
      defaultAutonomy: "off",
      // No prompt-layer hook — the engine consults `skipSpeak` when
      // advancing the day_speak cursor and simply skips the target.
      skipSpeak: true,
    },
  },

  // -------------------------------------------------------------------------
  // model_mechanics (3) — LLM-layer bridge overrides. 2 attack + 1 buff.
  // Open to all roles. Default autonomy is "off" — the LLM should not
  // silently promote itself, downgrade an opponent, or wipe memory;
  // these are explicit human-initiated tools.
  // -------------------------------------------------------------------------

  amnesia: {
    id: "amnesia",
    category: "model_mechanics",
    displayName: "失忆卡",
    description:
      "对目标使用(攻击)。目标本轮的 prompt 历史窗口被裁剪到仅剩最近 1 天的转写,让它在没有早期上下文的情况下决策。",
    packHint: "目标历史窗口 → 仅最近 1 天。",
    effect: {
      duration: "turn",
      targetKind: "other",
      canApplyDuring: DAY_REASONING_PHASES,
      roleLock: null,
      forceEquip: false,
      reusable: false,
      defaultAutonomy: "off",
      // The bridge envelope consults `historyCutoff()` when building
      // the target's next prompt and trims the transcript accordingly.
      historyCutoff: () => ({ maxDaysBack: 1 }),
    },
  },

  downgrade: {
    id: "downgrade",
    category: "model_mechanics",
    displayName: "降智卡",
    description:
      "对目标使用(攻击)。目标本轮被迫用一个更弱的模型生成回复,并且输出 token 预算被收紧。具体模型别名由部署方的桥接配置决定。",
    packHint: "目标本轮 → 弱模型 + 紧预算。",
    effect: {
      duration: "turn",
      targetKind: "other",
      canApplyDuring: DAY_REASONING_PHASES,
      roleLock: null,
      forceEquip: false,
      reusable: false,
      defaultAutonomy: "off",
      // Model alias is intentionally symbolic — deployments map
      // `"downgrade"` to whatever their cheapest/weakest option is
      // (e.g. Haiku). The registry must not hardcode vendor names.
      modelOverride: () => ({
        model: "downgrade",
        maxTokens: 512,
        temperature: 1.0,
      }),
    },
  },

  overclock: {
    id: "overclock",
    category: "model_mechanics",
    displayName: "超频卡",
    description:
      "对自己使用(自增益)。本轮你被提升到一个更强的模型,并且输出 token 预算显著放宽。具体模型别名由部署方的桥接配置决定。",
    packHint: "自己本轮 → 强模型 + 大预算。",
    effect: {
      duration: "turn",
      targetKind: "self",
      canApplyDuring: DAY_REASONING_PHASES,
      roleLock: null,
      forceEquip: false,
      reusable: false,
      defaultAutonomy: "off",
      modelOverride: () => ({
        model: "overclock",
        maxTokens: 4096,
        temperature: 0.6,
      }),
    },
  },
};

// ---------------------------------------------------------------------------
// Lookup helpers
// ---------------------------------------------------------------------------

/**
 * Resolve a card id to its definition.
 *
 * Throws on unknown id — that's a programming error, not a runtime
 * condition, because every entry point that reaches this function has
 * already parsed the id through `CardIdSchema` in the protocol package.
 * If this throws, the wire validation layer has drifted out of sync
 * with the registry — a hard failure is the right signal.
 */
export function getCardDefinition(id: CardId): CardDefinition {
  const def = CARD_REGISTRY[id];
  if (!def) {
    throw new Error(`[cards] unknown card id: ${id}`);
  }
  return def;
}

/**
 * Every card, in the declaration order of `CARD_REGISTRY`. Useful for
 * pack generation, the /me inventory grid, and the pre-match deck
 * picker. Callers that want a stable cross-build order should sort
 * by `id` client-side.
 */
export function listAllCards(): ReadonlyArray<CardDefinition> {
  return Object.values(CARD_REGISTRY);
}

/**
 * Filter cards by category. Used by the pack generator (to build
 * category-themed packs) and by the /me UI (to group the inventory
 * display by category).
 */
export function listCardsByCategory(
  category: CardCategory,
): ReadonlyArray<CardDefinition> {
  return listAllCards().filter((c) => c.category === category);
}

/**
 * Return every card that is `forceEquip: true` AND whose `roleLock`
 * includes the given role. Consumed by the engine at match start to
 * auto-fill each seat's deck with its role's mandatory cards.
 *
 * Examples:
 *   - role: "werewolf" → [wolf_claw]                         (1 slot)
 *   - role: "witch"    → [witch_poison, witch_antidote]      (2 slots)
 *   - role: "seer"     → [seer_check]                        (1 slot)
 *   - role: "hunter"   → [hunter_shot]                       (1 slot)
 *   - role: "villager" → []                                  (0 slots)
 *
 * The order of the returned array is the registry declaration order,
 * so witches consistently get `witch_poison` before `witch_antidote`.
 */
export function getForcedCardsForRole(
  role: Role,
): ReadonlyArray<CardDefinition> {
  return listAllCards().filter(
    (c) =>
      c.effect.forceEquip === true &&
      c.effect.roleLock !== null &&
      c.effect.roleLock.includes(role),
  );
}
