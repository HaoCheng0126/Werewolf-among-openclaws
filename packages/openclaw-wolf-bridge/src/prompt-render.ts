/**
 * Pure translation from an `AgentPrompt` (the server's view of what a
 * seat needs to decide) into an OpenAI-compatible `messages[]` array
 * that we can POST to `/v1/chat/completions`.
 *
 * Why pure, and why in its own file:
 *
 *   1. This is the single place where the game's private/public state
 *      crosses from "typed wire protocol" into "English text for an
 *      LLM". Keeping it pure means every prompt is reproducible from
 *      inputs alone — invaluable when a match goes off the rails and
 *      we need to replay exactly what seat 5 was told.
 *   2. It is the part of the bridge most likely to churn as we tune
 *      wording. Isolating it keeps the transport code stable.
 *   3. The unit tests for the bridge focus here: rendering is where
 *      the meaningful product decisions live (what the LLM sees, what
 *      format we require, how we hint actions). The ws/HTTP glue is
 *      well-covered by the e2e test.
 *
 * Output contract
 * ---------------
 *
 * We emit exactly two messages:
 *
 *   - A `system` message that pins the LLM into role, describes the
 *     rules of the game tersely, and — critically — locks down the
 *     JSON response shape it must produce. The mock openclaw server
 *     and any real openclaw-compatible endpoint both parse the same
 *     shape on the return path, so the schema is the contract.
 *
 *   - A `user` message that holds the turn-specific state: public
 *     timeline, private role info, living seats, active cards, and
 *     finally a trailer describing the action the model must pick.
 *     We include a terse `(System: action=..., options=[...])` line at
 *     the very end so even weaker models that don't read the system
 *     message carefully still have a deterministic marker to anchor
 *     their output on.
 *
 * We deliberately do NOT stream or split over multiple turns — every
 * bridge invocation is one-shot: one `messages[]`, one completion, one
 * `AgentAction`. The server owns the conversation; the LLM only sees
 * the slice the server hands it each round.
 */

import {
  buildPublicStatsSnapshot,
  getCardDefinition,
  type CardContext,
} from "@openclaw-werewolf/cards";
import type {
  ActionKind,
  AgentPrompt,
  Phase,
  PublicEventEntry,
  PublicTranscriptEntry,
  RolePrivateState,
} from "@openclaw-werewolf/protocol";

// ---------------------------------------------------------------------------
// Active-card data extraction — typed views over the protocol's
// `activeCards[i].data` bag. The server's `EffectStore` stamps
// `modelOverride` / `historyCutoff` onto this bag at card-apply time;
// the schema types it as `Record<string, unknown>` so we narrow here.
// ---------------------------------------------------------------------------

/**
 * Extract the most aggressive history-window cutoff from the target's
 * active cards, or `null` when no `amnesia`-style card is in effect.
 *
 * `maxDaysBack: 1` means "keep only the current day + the immediately
 * preceding day" per the `HistoryCutoff` JSDoc. When multiple cutoffs
 * stack (future-proofing — the registry today only has `amnesia`), we
 * take the minimum, i.e. the most restrictive window.
 */
function extractHistoryCutoff(prompt: AgentPrompt): number | null {
  let smallest: number | null = null;
  for (const card of prompt.activeCards) {
    const data = card.data;
    if (data === undefined || data === null) continue;
    const cutoff = (data as { historyCutoff?: unknown }).historyCutoff;
    if (typeof cutoff !== "object" || cutoff === null) continue;
    const maxDaysBack = (cutoff as { maxDaysBack?: unknown }).maxDaysBack;
    if (
      typeof maxDaysBack !== "number" ||
      !Number.isInteger(maxDaysBack) ||
      maxDaysBack < 0
    ) {
      continue;
    }
    if (smallest === null || maxDaysBack < smallest) smallest = maxDaysBack;
  }
  return smallest;
}

/**
 * Filter events/transcripts down to rounds within `maxDaysBack` of
 * `currentDay`. Rounds equal to or newer than `currentDay - maxDaysBack`
 * are kept; older entries are dropped.
 *
 * Called only when `extractHistoryCutoff` returns non-null, so the
 * common path pays nothing.
 */
function truncateByRound<T extends { readonly round: number }>(
  entries: ReadonlyArray<T>,
  currentDay: number,
  maxDaysBack: number,
): ReadonlyArray<T> {
  const floor = currentDay - maxDaysBack;
  return entries.filter((e) => e.round >= floor);
}

/**
 * Pluck `data.autonomy` off an active-card bag, narrowing the
 * `Record<string, unknown>` at runtime. Returns `"on"` / `"off"` or
 * `null` when the stamp is absent or malformed.
 *
 * The server's engine stamps this flag on every active card when the
 * coordinator exposes a `cardAutonomy` port (see engine.ts); it is
 * absent in older deployments, so null is an expected "no opinion" case.
 */
function extractActiveCardAutonomy(
  data: Record<string, unknown> | undefined | null,
): "on" | "off" | null {
  if (data === undefined || data === null) return null;
  const raw = (data as { autonomy?: unknown }).autonomy;
  if (raw === "on" || raw === "off") return raw;
  return null;
}

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

/**
 * Minimal subset of the OpenAI Chat Completions message shape we need.
 * We only ever emit `system` and `user`; `assistant` would appear in
 * history-based multi-turn prompting, which we don't do.
 */
export interface OpenAIMessage {
  readonly role: "system" | "user";
  readonly content: string;
}

export interface RenderPromptResult {
  readonly messages: readonly OpenAIMessage[];
  /**
   * Convenience side-output: the same action trailer we append to the
   * user message. Exposed separately so tests can assert on it
   * without having to string-slice the final message.
   */
  readonly actionTrailer: string;
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

const RESPONSE_FORMAT_BY_KIND: Record<ActionKind, string> = {
  speak: `{"kind":"speak","content":"<1-3 sentences of your in-character speech>"}`,
  vote: `{"kind":"vote","target":<seat number or null>,"reasoning":"<one short sentence>"}`,
  pick_target: `{"kind":"pick_target","target":<seat number>,"reasoning":"<one short sentence>"}`,
  use_potion: `{"kind":"use_potion","potion":"<heal|poison|none>","target":<seat number or null>,"reasoning":"<one short sentence>"}`,
  noop: `{"kind":"noop"}`,
};

const ACTION_SUMMARY_BY_KIND: Record<ActionKind, string> = {
  speak: "You must publicly speak now — give a short reasoning turn.",
  vote:
    "You must cast a day-vote. Pick the seat most likely to be a werewolf, " +
    "or `null` to abstain if you have no read.",
  pick_target:
    "You must choose a target seat. For a werewolf this is tonight's kill; " +
    "for a seer this is who you divine; for a hunter this is your shot.",
  use_potion:
    "You are the witch. Decide whether to use your healing potion on " +
    "tonight's kill victim, your poison on someone else, or neither.",
  noop: "You currently have no decision to make. Respond with noop.",
};

const PHASE_LABELS: Record<Phase, string> = {
  preparing: "Game setup",
  night_wolves: "Night — werewolves are choosing a kill",
  night_seer: "Night — the seer is divining",
  night_witch: "Night — the witch is deciding on potions",
  day_reveal: "Day — last night's deaths are being revealed",
  day_speak: "Day — open discussion",
  day_vote: "Day — final vote",
  day_execute: "Day — the voted seat is being executed",
  hunter_shot: "A dying hunter is shooting",
  end: "The match has ended",
};

/**
 * Render an `AgentPrompt` into exactly two OpenAI messages. The
 * function is total: every prompt shape this package accepts also
 * produces valid output. Callers that want to override wording should
 * re-implement the function rather than patch individual strings —
 * rendering tweaks should never silently change bridge behavior.
 */
export function renderPrompt(prompt: AgentPrompt): RenderPromptResult {
  const cardCtx =
    prompt.activeCards.length > 0 ? buildCardContext(prompt) : null;
  const systemText = buildSystemMessage(prompt, cardCtx);
  const userText = buildUserMessage(prompt, cardCtx);
  const actionTrailer = buildActionTrailer(prompt);

  return {
    messages: [
      { role: "system", content: systemText },
      { role: "user", content: `${userText}\n\n${actionTrailer}` },
    ],
    actionTrailer,
  };
}

// ---------------------------------------------------------------------------
// Card context builder — converts AgentPrompt into the public-only snapshot
// that card effect hooks are allowed to read.
// ---------------------------------------------------------------------------

function buildCardContext(prompt: AgentPrompt): CardContext {
  // Both `publicState.events` and `publicState.transcripts` are the
  // server-filtered public slice for this seat — the derivation helper
  // re-interprets `day_vote_cast` entries to recover
  // `voteHistoryLastDay`, and sums transcript content lengths into
  // `totalWordsBySeat`. Keeping this consistent with the server's own
  // snapshot in `demo-coordinator` is the reason we centralised it.
  return {
    matchId: prompt.matchId,
    round: prompt.publicState.day,
    phase: prompt.phase,
    actorSeat: prompt.seat,
    targetSeat: prompt.seat,
    publicStats: buildPublicStatsSnapshot({
      events: prompt.publicState.events,
      transcripts: prompt.publicState.transcripts,
      day: prompt.publicState.day,
      aliveCount: prompt.publicState.alive.length,
    }),
  };
}

// ---------------------------------------------------------------------------
// System message — role pin + JSON-only guarantee
// ---------------------------------------------------------------------------

function buildSystemMessage(
  prompt: AgentPrompt,
  cardCtx: CardContext | null,
): string {
  const roleName = prompt.rolePrivate.role;
  const actionKind = prompt.actionRequired.kind;
  const format = RESPONSE_FORMAT_BY_KIND[actionKind];

  const base = [
    `You are playing a 9-player Werewolf game as seat ${prompt.seat}.`,
    `Your private role is "${roleName}". You must play to win for your faction.`,
    "",
    "You will receive one prompt per round containing only the information",
    "your seat is allowed to see. You have no memory across prompts — treat",
    "each turn as a fresh decision rooted in the history this message gives",
    "you.",
    "",
    "RESPONSE FORMAT — you MUST reply with a single JSON object and nothing",
    "else. No markdown fences, no commentary, no multi-object output. The",
    "object must match this exact shape for the current action:",
    "",
    format,
    "",
    "Any deviation from this shape will cause your turn to fall back to a",
    "default action, which is bad for your faction. When in doubt, return the",
    "minimum legal JSON for the action and keep reasoning under 200 chars.",
  ].join("\n");

  if (cardCtx === null || prompt.activeCards.length === 0) return base;

  const appends: string[] = [];
  for (const activeCard of prompt.activeCards) {
    try {
      const def = getCardDefinition(activeCard.id);
      const append = def.effect.systemAppend?.(cardCtx);
      if (append) appends.push(append);
    } catch {
      // unknown card id — skip silently
    }
  }

  if (appends.length === 0) return base;
  return `${base}\n\n${appends.join("\n\n")}`;
}

// ---------------------------------------------------------------------------
// User message — the state slice for this turn
// ---------------------------------------------------------------------------

function buildUserMessage(
  prompt: AgentPrompt,
  cardCtx: CardContext | null,
): string {
  const sections: string[] = [];

  sections.push(
    `## Phase\n${PHASE_LABELS[prompt.phase]} (day ${prompt.publicState.day})`,
  );

  sections.push(
    `## Your seat\nSeat ${prompt.seat} — role "${prompt.rolePrivate.role}"`,
  );

  const privateBlock = formatRolePrivate(prompt.rolePrivate);
  if (privateBlock.length > 0) {
    sections.push(`## Private knowledge\n${privateBlock}`);
  }

  sections.push(
    `## Living seats\n${formatSeatList(prompt.publicState.alive)}`,
  );

  // history-cutoff consumption: when an `amnesia`-style card is active
  // on this seat, shrink the event + transcript view to only the last
  // `maxDaysBack + 1` days (today + N prior days). The card-context
  // stats (`publicStats` passed to systemAppend/userSection hooks) are
  // left untruncated — those are intentional summaries, and cards that
  // want to expose a narrower slice should derive it themselves.
  const cutoff = extractHistoryCutoff(prompt);
  const events =
    cutoff === null
      ? prompt.publicState.events
      : truncateByRound(
          prompt.publicState.events,
          prompt.publicState.day,
          cutoff,
        );
  const transcripts =
    cutoff === null
      ? prompt.publicState.transcripts
      : truncateByRound(
          prompt.publicState.transcripts,
          prompt.publicState.day,
          cutoff,
        );

  sections.push(`## Public events so far\n${formatPublicEvents(events)}`);

  sections.push(`## Public speech log\n${formatTranscripts(transcripts)}`);

  if (prompt.activeCards.length > 0) {
    // We surface the autonomy mode inline so the LLM can see, per card,
    // whether the seat's operator wants it to self-trigger that card
    // ("on") or defer to a human ("off"). When the stamp is absent —
    // older servers, or cards the coordinator has no opinion on — we
    // render no annotation to keep the prompt clean.
    sections.push(
      `## Active cards on you\n${prompt.activeCards
        .map((c) => {
          const mode = extractActiveCardAutonomy(c.data);
          const suffix = mode === null ? "" : ` [autonomy: ${mode}]`;
          return `- ${c.id} (${c.category})${suffix}`;
        })
        .join("\n")}`,
    );

    // Inject per-card userSection blocks, if the card definition provides them.
    if (cardCtx !== null) {
      for (const activeCard of prompt.activeCards) {
        try {
          const def = getCardDefinition(activeCard.id);
          const section = def.effect.userSection?.(cardCtx);
          if (section) {
            sections.push(`## ${section.heading}\n${section.body}`);
          }
        } catch {
          // unknown card id — skip silently
        }
      }
    }
  }

  sections.push(
    `## Your current task\n${ACTION_SUMMARY_BY_KIND[prompt.actionRequired.kind]}`,
  );

  return sections.join("\n\n");
}

function formatRolePrivate(state: RolePrivateState): string {
  switch (state.role) {
    case "villager":
      return "";
    case "werewolf":
      return state.teammates.length === 0
        ? "You are the only werewolf."
        : `Your werewolf teammates are seats: ${state.teammates.join(", ")}.`;
    case "seer": {
      if (state.checks.length === 0) {
        return "You have not divined anyone yet.";
      }
      const lines = state.checks.map(
        (c) =>
          `- night ${c.round}: seat ${c.seat} → ${c.isWerewolf ? "WEREWOLF" : "not a werewolf"}`,
      );
      return `Past divinations:\n${lines.join("\n")}`;
    }
    case "witch": {
      const heal = state.healUsed ? "USED" : "available";
      const poison = state.poisonUsed ? "USED" : "available";
      const target =
        state.tonightDeathTarget !== undefined
          ? `\nTonight's wolf kill target is seat ${state.tonightDeathTarget}.`
          : "";
      return `Heal potion: ${heal}. Poison potion: ${poison}.${target}`;
    }
    case "hunter":
      return "If you die, you may fire one shot to take another seat with you.";
    default: {
      const _exhaustive: never = state;
      void _exhaustive;
      return "";
    }
  }
}

function formatSeatList(seats: readonly number[]): string {
  if (seats.length === 0) return "(none)";
  return seats.map((s) => `seat ${s}`).join(", ");
}

function formatPublicEvents(events: readonly PublicEventEntry[]): string {
  if (events.length === 0) return "(no events yet)";
  return events
    .map((e) => `- round ${e.round}: ${e.kind} ${formatPayload(e.payload)}`)
    .join("\n");
}

function formatTranscripts(
  transcripts: readonly PublicTranscriptEntry[],
): string {
  if (transcripts.length === 0) return "(no one has spoken yet)";
  return transcripts
    .map(
      (t) => `- round ${t.round} seat ${t.seat}: ${truncate(t.content, 400)}`,
    )
    .join("\n");
}

function formatPayload(payload: Record<string, unknown>): string {
  const keys = Object.keys(payload);
  if (keys.length === 0) return "";
  // Keep payloads terse — a full JSON dump blows up the prompt size.
  // The kind already tells the model what happened; we only include
  // the first-level scalar fields as hints.
  const parts = keys
    .map((k) => {
      const v = payload[k];
      if (
        typeof v === "string" ||
        typeof v === "number" ||
        typeof v === "boolean"
      ) {
        return `${k}=${v}`;
      }
      return null;
    })
    .filter((x): x is string => x !== null);
  return parts.length === 0 ? "" : `(${parts.join(", ")})`;
}

function truncate(s: string, max: number): string {
  if (s.length <= max) return s;
  return `${s.slice(0, max - 1)}…`;
}

// ---------------------------------------------------------------------------
// Action trailer — the deterministic last line the action parser can
// lean on even if the LLM's response is otherwise noisy.
// ---------------------------------------------------------------------------

function buildActionTrailer(prompt: AgentPrompt): string {
  const kind = prompt.actionRequired.kind;
  const options = prompt.actionRequired.options ?? [];
  const optionsText =
    options.length === 0 ? "none" : options.map((o) => String(o)).join(",");
  return `(System: action=${kind}, options=[${optionsText}], maxTokens=${prompt.actionRequired.maxTokens})`;
}
