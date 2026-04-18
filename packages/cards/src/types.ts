/**
 * Card system type surface.
 *
 * The registry itself (`./registry.ts`) is long enough that keeping the
 * type definitions alongside it hurts browsability. This module owns
 * the types; the registry owns the data.
 *
 * Everything here is type-only + pure structural — no runtime imports
 * from the protocol package, no Zod. `CardCategory` / `CardId` / `Phase`
 * / `Role` are re-exported as type aliases so registry authors don't
 * need to remember which symbols live where.
 */

import type {
  CardCategory,
  CardId,
  Phase,
  Role,
} from "@openclaw-werewolf/protocol";

export type { CardCategory, CardId, Phase, Role };

// ---------------------------------------------------------------------------
// Runtime context handed to card effect hooks
// ---------------------------------------------------------------------------

/**
 * Snapshot of the subset of match state that card effects are allowed
 * to read when rendering a prompt. This is DELIBERATELY minimal — if a
 * future card needs additional inputs, extend the snapshot here so the
 * engine's `buildActiveCardsFor()` can pre-compute the value once per
 * prompt build instead of hot-pathing the event log every card.
 *
 * Every field exposed here must be ALREADY public (visible to every
 * seat at the table). Private data (roles, wolf chat, witch potion
 * state, seer check history) is never surfaced to card code — the
 * engine owns that state and filters it out before handing this snap
 * to the registry.
 */
export interface PublicStatsSnapshot {
  /** Cumulative public speech word count per seat, this match. */
  readonly totalWordsBySeat: Readonly<Record<number, number>>;
  /**
   * Votes cast during the most recent completed day-vote phase.
   * Empty array on day 1 before the first vote resolves.
   */
  readonly voteHistoryLastDay: ReadonlyArray<{
    readonly voter: number;
    readonly target: number | null;
  }>;
  /** Seats still alive at the moment the prompt is being built. */
  readonly aliveCount: number;
  /** Current in-game day number (1-indexed). */
  readonly day: number;
}

/**
 * Runtime context handed to every card effect hook. The engine builds
 * one of these per (target seat, card) pair right before calling the
 * registry hooks, so hooks may treat every field as a fresh snapshot.
 */
export interface CardContext {
  readonly matchId: string;
  readonly round: number;
  readonly phase: Phase;
  /** Seat that originally played the card. */
  readonly actorSeat: number;
  /** Seat whose prompt / action is currently being modified. */
  readonly targetSeat: number;
  readonly publicStats: PublicStatsSnapshot;
}

// ---------------------------------------------------------------------------
// Card effect taxonomy
// ---------------------------------------------------------------------------

/**
 * How long a card's effect persists once it lands on its target.
 *
 * `turn` / `round` / `match` are the three quanta the engine knows how
 * to track via `matchCardUses.durationRemaining`. Finer-grained
 * durations (e.g. "2 turns") are intentionally unsupported — they'd
 * force the engine into a tick-based bookkeeping loop this project
 * doesn't need.
 */
export type CardDuration =
  /** Applies to exactly one prompt — the next one the target receives. */
  | "turn"
  /** Applies for the remainder of the current day-round (speak + vote). */
  | "round"
  /** Applies for every prompt the target receives until the match ends. */
  | "match";

/** Who the card may be played on at enforcement time. */
export type CardTargetKind =
  /** Only on yourself (`actorSeat === targetSeat`). */
  | "self"
  /** Only on another living seat (`actorSeat !== targetSeat`). */
  | "other"
  /** Any living seat, including yourself. */
  | "any";

/**
 * Per-card autonomy flag set by the owning player.
 *
 * - `"on"` — the card enters the agent's action space. The LLM can
 *   reason about it and choose to play it as part of its turn. For
 *   role_power cards the engine surfaces the card-play decision in
 *   the reasoning JSON; for non-role_power cards the LLM can request
 *   a card play alongside its normal action.
 * - `"off"` — the card is hidden from the agent. Only the human
 *   sitting behind the seat may play it, via the /me card UI.
 *   CAVEAT: for `role_power` cards with `forceEquip: true`, "off"
 *   falls back to "AI plays the card itself if the human misses the
 *   countdown" — the engine cannot leave a mandatory role action
 *   un-taken (it would stall the FSM), so "off" means "human has
 *   priority, AI covers the tail". For non-role_power cards, "off"
 *   + no human click = the card is simply never played this match
 *   (it's optional, so nothing breaks).
 *
 * The default value is stored per-card in `CardEffect.defaultAutonomy`.
 * Players can override on a per-match basis at pre-match deckbuild
 * time, and toggle mid-match via a dedicated HTTP route.
 */
export type CardAutonomyMode = "on" | "off";

/**
 * Bridge-layer LLM parameter overrides requested by a `model_mechanics`
 * card. All fields are hints; bridge implementations may ignore any
 * field they don't support (e.g. a Haiku-only deployment ignores a
 * "promote to opus" request — the fallback is "use the default model").
 */
export interface ModelOverride {
  /**
   * Free-form model tag. Bridges treat this as an alias lookup against
   * their provider table (e.g. `"downgrade"` → Haiku, `"overclock"` →
   * Opus). The registry never hardcodes an Anthropic model name —
   * that's a deployment concern, not a card concern.
   */
  readonly model?: string;
  /** Per-call output token cap. */
  readonly maxTokens?: number;
  /** Sampling temperature hint, 0.0–2.0. */
  readonly temperature?: number;
}

/**
 * Instruction to the prompt renderer to truncate the target's history
 * window. `maxDaysBack: 1` means "only include transcripts from the
 * current day and the previous day", etc.
 */
export interface HistoryCutoff {
  readonly maxDaysBack: number;
}

// ---------------------------------------------------------------------------
// Card effect hooks
// ---------------------------------------------------------------------------

/**
 * A `CardEffect` is a bag of hooks describing everything a card can do
 * at runtime. Four layers, invoked in this order by the engine /
 * bridge:
 *
 *   1. **Slot-management flags** (`roleLock`, `forceEquip`, `reusable`,
 *      `defaultAutonomy`) — consumed by the deckbuild UI and by
 *      `getForcedCardsForRole()`, never at prompt-render time.
 *   2. **Prompt-layer hooks** (`systemAppend`, `userSection`,
 *      `postProcessSpeak`) — called by `prompt-render.ts` when
 *      building the target's AgentPrompt or trimming its speech. Must
 *      NOT leak private state (roles, witch potion, seer checks…).
 *   3. **FSM-layer flags** (`skipSpeak`, `reverseQueue`) — consulted
 *      by the engine *before* dispatching actions, not at prompt
 *      time. These are the only hooks that mutate visible FSM state,
 *      and they are exclusive to `interference` cards.
 *   4. **Bridge-layer hooks** (`modelOverride`, `historyCutoff`) —
 *      consulted by the bridge envelope before calling the LLM. These
 *      are the only hooks that touch LLM internals, and they are
 *      exclusive to `model_mechanics` cards.
 *
 * Every hook is optional. A card implements exactly the layers it
 * needs (most implement one layer). A card that implements zero hooks
 * is a no-op and should not exist in the registry.
 */
export interface CardEffect {
  readonly duration: CardDuration;
  readonly targetKind: CardTargetKind;
  /**
   * Phases during which this card may be PLAYED. The effect then
   * applies to the target's next prompt(s) according to `duration`.
   *
   * Privacy-critical: night phases MUST NOT appear in this list for
   * non-role_power cards. The broadcast of a card-use event during
   * a night phase would implicitly leak "this seat is awake right now"
   * and therefore their faction. Role_power cards are exempt because
   * the corresponding role-night phase is already public (everyone
   * knows witches act during night_witch).
   */
  readonly canApplyDuring: ReadonlyArray<Phase>;

  // --- Slot management ---

  /**
   * Roles that are allowed to equip this card. `null` = any role may
   * include it in their deck. Role_power cards always set this to a
   * single-element array (`["witch"]`, `["werewolf"]`, …); interference
   * and model_mechanics cards always set this to `null`.
   *
   * Enforced by the deckbuild UI and by the HTTP deck-save route —
   * NOT by the registry itself.
   */
  readonly roleLock: ReadonlyArray<Role> | null;

  /**
   * If true, the engine auto-equips this card into every eligible
   * player's deck at match start, consuming one of their three slots.
   * Combined with `roleLock: ["witch"]`, this gives witches no choice:
   * they get both the poison and the antidote auto-inserted, and they
   * have only one free slot to organically organize.
   *
   * Cards with `forceEquip: true` must also set `roleLock` to a
   * non-null array. Enforced in the registry loader, not here.
   */
  readonly forceEquip: boolean;

  /**
   * If true, using this card does NOT consume it. The card stays in
   * the player's deck and can be re-played every `canApplyDuring`
   * phase. Currently only `wolf_claw` sets this — the wolves kill
   * every night, not once per match.
   *
   * The "at most 1 card per round per seat" rule still applies; a
   * reusable card can't fire twice in one night_wolves phase from the
   * same wolf.
   */
  readonly reusable: boolean;

  /**
   * Default autonomy mode at deck-build time. Players may override on
   * a per-match, per-card basis.
   *
   * Role_power cards default to `"on"` — trusting the LLM to act is
   * the no-config happy path. Interference and model_mechanics cards
   * default to `"off"` — these are "player agency" tools that only
   * make sense when the human at the keyboard chooses to wield them,
   * not when the LLM quietly fires them during reasoning.
   */
  readonly defaultAutonomy: CardAutonomyMode;

  // --- Prompt-layer hooks ---

  /**
   * Returns a string to append verbatim to the target's system
   * message, or `null` for no system-level change. Called at most
   * once per prompt build.
   *
   * The returned string MUST NOT contain the target's role,
   * teammates, seer check history, or any other private state. The
   * engine does NOT sanitise the output — the card is trusted to
   * behave.
   */
  readonly systemAppend?: (ctx: CardContext) => string | null;

  /**
   * Returns a user-message section (heading + body) to insert under
   * the existing "## Active cards on you" block, or `null` to skip.
   * Used by cards that inject public stats into the target's prompt.
   *
   * Same privacy constraint as `systemAppend`: public data only.
   */
  readonly userSection?: (
    ctx: CardContext,
  ) => { readonly heading: string; readonly body: string } | null;

  /**
   * Post-processor for a `speak` action response. Called AFTER the
   * bridge returns the LLM's speech content and BEFORE it lands in
   * the public transcript. Used by `word_limit` to hard-truncate.
   *
   * Use sparingly — if every card post-processes speech, the content
   * in the transcript diverges from what the spectator heard the
   * agent "say".
   */
  readonly postProcessSpeak?: (content: string, ctx: CardContext) => string;

  // --- FSM-layer flags (interference cards only) ---

  /**
   * If true, the target is skipped entirely during `day_speak` for
   * the duration of this effect. The engine advances the speak
   * cursor past the target without requesting a prompt. Consumed by
   * the `mute` card.
   */
  readonly skipSpeak?: boolean;

  /**
   * If true, playing this card reverses the remaining day_speak
   * queue at the moment it lands. Already-spoken seats are
   * unaffected; not-yet-spoken seats switch to descending seat-number
   * order. Consumed by the `wind_reverse` card. Seat identity (seat
   * number and handle) is preserved — only the traversal order
   * changes.
   */
  readonly reverseQueue?: boolean;

  // --- Bridge-layer hooks (model_mechanics cards only) ---

  /**
   * Returns bridge-call parameter overrides for the target's next
   * LLM invocation, or `null` to use defaults. Consumed by
   * `downgrade`, `overclock`, and any future model-parameter card.
   */
  readonly modelOverride?: (ctx: CardContext) => ModelOverride | null;

  /**
   * Returns a history-window cutoff hint for the prompt renderer, or
   * `null` to use the default window. Consumed by `amnesia`.
   */
  readonly historyCutoff?: (ctx: CardContext) => HistoryCutoff | null;
}

// ---------------------------------------------------------------------------
// Card definition
// ---------------------------------------------------------------------------

export interface CardDefinition {
  readonly id: CardId;
  readonly category: CardCategory;
  /** 中文显示名。用在 /me 库存、卡包 UI、spectate banner。 */
  readonly displayName: string;
  /**
   * 玩家可见的作用描述。一到两句话，不得暴露"游戏真相"(角色 /
   * 神职私有状态等)。这是对玩家的合同:买了这张卡，你可以期待它做
   * 的事。
   */
  readonly description: string;
  /** 卡包 UI / tooltip 用的一行短描述。 */
  readonly packHint: string;
  readonly effect: CardEffect;
}
