/**
 * Resilient LLM-output → `AgentAction` parser.
 *
 * The wire protocol requires an `AgentAction` that is both (a) a valid
 * discriminated-union member and (b) consistent with the server's
 * `actionRequired` for that turn. A raw LLM response is none of those
 * things by default — models may wrap JSON in prose, add markdown
 * fences, produce the wrong `kind`, pick targets outside the legal
 * options list, or skip required fields entirely.
 *
 * This file turns "whatever the model said" into "something the
 * server will accept" through three stages:
 *
 *   1. **Extraction** — peel JSON out of whatever the model returned.
 *      We try strict parse first, then regex-based brace matching to
 *      recover from markdown fences, chat-style prose, or trailing
 *      commentary.
 *
 *   2. **Validation** — run the extracted object through Zod's
 *      `AgentActionSchema`. This gives us a typed action we can reason
 *      about. A schema miss is an instant fallback.
 *
 *   3. **Constraint check** — verify the action is legal for the
 *      current prompt: the `kind` must match `actionRequired.kind`,
 *      and any `target` field must be drawn from the allowed options
 *      list when the server provided one. Anything that fails is
 *      discarded and we fall back.
 *
 * When everything fails we return a deterministic legal default — the
 * same shape the fake bridge uses. A fallback is always strictly
 * better than crashing the bridge mid-match.
 */

import {
  AgentActionSchema,
  type ActionKind,
  type ActiveCard,
  type AgentAction,
  type AgentPrompt,
} from "@openclaw-werewolf/protocol";

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export type ParseFailureReason =
  | "empty-response"
  | "no-json-found"
  | "invalid-json"
  | "schema-mismatch"
  | "kind-mismatch"
  | "illegal-target";

export interface ParseActionSuccess {
  readonly ok: true;
  readonly action: AgentAction;
}

export interface ParseActionFallback {
  readonly ok: false;
  readonly action: AgentAction;
  readonly reason: ParseFailureReason;
  readonly detail?: string;
}

export type ParseActionResult = ParseActionSuccess | ParseActionFallback;

/**
 * Parse a raw LLM response body into an `AgentAction` valid for the
 * given `AgentPrompt`. Never throws — on any failure returns a
 * fallback action with a structured reason so the caller can log it.
 *
 * The caller passes the same `AgentPrompt` used to build the LLM
 * request so we can cross-check `kind` and `target` against the
 * server's requirements.
 *
 * @param raw  Raw text of the LLM response (`choices[0].message.content`).
 * @param prompt The prompt that produced this response.
 * @param rand Optional RNG for deterministic fallback target picking;
 *             defaults to `Math.random`. Tests inject a seeded RNG.
 */
export function parseAction(
  raw: string,
  prompt: AgentPrompt,
  rand: () => number = Math.random,
): ParseActionResult {
  if (raw.trim().length === 0) {
    return fallback(prompt, "empty-response", rand);
  }

  const jsonText = extractJsonBlock(raw);
  if (jsonText === null) {
    return fallback(prompt, "no-json-found", rand, raw.slice(0, 120));
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : "unknown";
    return fallback(prompt, "invalid-json", rand, msg);
  }

  const schemaResult = AgentActionSchema.safeParse(parsed);
  if (!schemaResult.success) {
    return fallback(
      prompt,
      "schema-mismatch",
      rand,
      schemaResult.error.message.slice(0, 200),
    );
  }

  const action = schemaResult.data;

  // The server sends exactly one `kind` in `actionRequired`. Any other
  // kind from the model is illegal — even a "valid" `noop` is wrong if
  // the server asked for a vote. Map model-side mismatches into the
  // fallback path so the engine only sees shapes it can consume.
  if (action.kind !== prompt.actionRequired.kind) {
    return fallback(
      prompt,
      "kind-mismatch",
      rand,
      `wanted=${prompt.actionRequired.kind} got=${action.kind}`,
    );
  }

  const options = prompt.actionRequired.options ?? [];

  // Target-legality check. Only applies to actions that carry a
  // `target` AND only when the server provided an options list. An
  // empty options list means "no constraint" (e.g. speak/noop).
  if (hasTarget(action) && options.length > 0 && action.target !== null) {
    if (!options.includes(action.target)) {
      return fallback(
        prompt,
        "illegal-target",
        rand,
        `target=${action.target} not in options=[${options.join(",")}]`,
      );
    }
  }

  return { ok: true, action };
}

// ---------------------------------------------------------------------------
// JSON extraction
// ---------------------------------------------------------------------------

/**
 * Try hard to find a JSON object inside an arbitrary text blob.
 *
 * Order of attempts:
 *   1. The trimmed input as-is.
 *   2. The content between the first ```json / ``` fence pair.
 *   3. A brace-balanced slice starting at the first `{`.
 *
 * Returns `null` if no candidate was found. The caller still has to
 * `JSON.parse` the result — we never parse twice.
 */
export function extractJsonBlock(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;

  // Fast path: the whole response is already JSON.
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    return trimmed;
  }

  // Fenced path: ```json ... ``` or ``` ... ```
  const fencedRegex = /```(?:json)?\s*\n?([\s\S]*?)\n?\s*```/;
  const fenced = fencedRegex.exec(trimmed);
  if (fenced && typeof fenced[1] === "string") {
    const inner = fenced[1].trim();
    if (inner.startsWith("{")) {
      const balanced = extractBalancedObject(inner);
      if (balanced !== null) return balanced;
    }
  }

  // Last resort: find the first `{` and scan forward for a balanced
  // object. This handles prose like `Sure! Here is my choice: {…}`.
  const firstBrace = trimmed.indexOf("{");
  if (firstBrace === -1) return null;
  return extractBalancedObject(trimmed.slice(firstBrace));
}

/**
 * Walk a string that starts with `{` and return the substring up to
 * and including the matching closing brace, respecting string
 * literals (so braces inside quoted strings don't confuse the count).
 *
 * Returns `null` if the braces are unbalanced.
 */
function extractBalancedObject(text: string): string | null {
  if (text[0] !== "{") return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === "{") {
      depth += 1;
      continue;
    }
    if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        return text.slice(0, i + 1);
      }
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Fallback synthesis
// ---------------------------------------------------------------------------

/**
 * Construct the minimum-legal `AgentAction` for the prompt when the
 * model response was unusable. Identical in spirit to `FakeBridge`'s
 * random policy — we re-pick targets from the server's options list so
 * the result never gets bounced by the engine.
 */
export function synthesizeFallbackAction(
  prompt: AgentPrompt,
  rand: () => number = Math.random,
): AgentAction {
  const { actionRequired, seat, publicState } = prompt;
  const options = actionRequired.options ?? [];
  switch (actionRequired.kind) {
    case "speak":
      return {
        kind: "speak",
        content: `seat ${seat} (day ${publicState.day}): I have no strong read yet.`,
      };
    case "vote":
      if (options.length === 0) {
        return { kind: "vote", target: null };
      }
      return { kind: "vote", target: pickFrom(options, rand) };
    case "pick_target": {
      const target = options.length > 0 ? pickFrom(options, rand) : seat;
      return { kind: "pick_target", target };
    }
    case "use_potion":
      return { kind: "use_potion", potion: "none", target: null };
    case "noop":
      return { kind: "noop" };
    default: {
      const _exhaustive: never = actionRequired.kind;
      void _exhaustive;
      return { kind: "noop" };
    }
  }
}

function fallback(
  prompt: AgentPrompt,
  reason: ParseFailureReason,
  rand: () => number,
  detail?: string,
): ParseActionFallback {
  return {
    ok: false,
    action: synthesizeFallbackAction(prompt, rand),
    reason,
    ...(detail !== undefined ? { detail } : {}),
  };
}

function pickFrom(arr: readonly number[], rand: () => number): number {
  // Caller must ensure arr.length > 0.
  const idx = Math.floor(rand() * arr.length);
  // `noUncheckedIndexedAccess` — the clamp above guarantees safety,
  // but the compiler still flags the raw access. Cast deliberately.
  return arr[idx] as number;
}

// ---------------------------------------------------------------------------
// Type utilities
// ---------------------------------------------------------------------------

/**
 * Refinement helper: does the given action have a `target` field
 * suitable for the legality check? Abstracted because adding a new
 * target-carrying action kind should fail-safe at the type level.
 */
function hasTarget(
  action: AgentAction,
): action is Extract<
  AgentAction,
  { kind: "vote" | "pick_target" | "use_potion" }
> {
  const kind: ActionKind = action.kind;
  return kind === "vote" || kind === "pick_target" || kind === "use_potion";
}

// ---------------------------------------------------------------------------
// Autonomy gate — decision 1.A
// ---------------------------------------------------------------------------

/**
 * Result of running an action through the autonomy gate.
 *
 * `passthrough` means the action was unchanged. `neutralized` means we
 * rewrote a role-power action into its abstain-equivalent because a
 * matching `role_power` card on this seat had `data.autonomy === "off"`.
 *
 * The bridge logs the neutralization (with the triggering card ID and
 * original kind) so a human operator toggling autonomy has an audit
 * trail, and so it's visible when automated tests assert that the gate
 * fired.
 */
export interface AutonomyGateResult {
  readonly action: AgentAction;
  readonly outcome: "passthrough" | "neutralized";
  readonly trigger?: {
    readonly cardId: string;
    readonly originalKind: ActionKind;
  };
}

/**
 * If any `role_power` active card on this seat has `data.autonomy ===
 * "off"`, rewrite role-power actions into their safe abstain form:
 *
 *   - `use_potion` → `{potion: "none", target: null}` — the witch passes.
 *     This is a legal action the engine treats as "no potion used".
 *
 *   - `pick_target` → `{kind: "noop"}`. For `seer_check` and
 *     `hunter_shot`, the engine's `extractPickTarget` already maps noop
 *     to `target: null`, which is the clean skip path. For `wolf_vote`
 *     the engine currently falls back to a random living non-wolf; the
 *     engine-side enforcement in decision 1.B closes that gap. We still
 *     emit noop here so the abstain intent is legible on the wire.
 *
 *   - Other kinds (`speak`, `vote`, `noop`) are passthrough — they
 *     aren't role-power actions. `speak` under word_limit and `vote`
 *     under mute are interference-category effects; the autonomy flag
 *     there is purely informational for now (see the card rendering
 *     note in `prompt-render.ts`).
 *
 * Interference / model_mechanics cards' `autonomy=off` stamps are
 * intentionally NOT enforced here. Those categories don't generate
 * actions of their own — they shape other actions — and retrofitting
 * "off" into a blocking constraint would require per-card behavioural
 * hooks the registry doesn't yet expose. The UI in `hand-panel.tsx`
 * makes this scope explicit to the operator.
 */
export function applyAutonomyGate(
  action: AgentAction,
  prompt: AgentPrompt,
): AutonomyGateResult {
  const triggeringCard = findRolePowerAutonomyOff(prompt.activeCards);
  if (triggeringCard === null) {
    return { action, outcome: "passthrough" };
  }

  // Non-role-power action kinds are not gated by role_power autonomy.
  // speak/vote/noop travel through unchanged so we don't accidentally
  // mute a seat's public speech because their private wolf_claw is off.
  if (action.kind !== "pick_target" && action.kind !== "use_potion") {
    return { action, outcome: "passthrough" };
  }

  const neutralized: AgentAction =
    action.kind === "use_potion"
      ? { kind: "use_potion", potion: "none", target: null }
      : { kind: "noop" };

  return {
    action: neutralized,
    outcome: "neutralized",
    trigger: { cardId: triggeringCard.id, originalKind: action.kind },
  };
}

/**
 * First active `role_power` card on the seat whose `data.autonomy` is
 * the string literal `"off"`. Returns `null` when no such card exists.
 *
 * We scan every card rather than stopping at the first role-power one,
 * because in principle a seat could carry more than one role-power
 * card (e.g. hunter + seer double-role experiments). The first hit is
 * enough to trigger the gate; the `trigger.cardId` in the result
 * surfaces which card flipped the decision for the audit log.
 */
function findRolePowerAutonomyOff(
  activeCards: readonly ActiveCard[],
): ActiveCard | null {
  for (const card of activeCards) {
    if (card.category !== "role_power") continue;
    const data = card.data;
    if (data === undefined || data === null) continue;
    const raw = (data as { autonomy?: unknown }).autonomy;
    if (raw === "off") return card;
  }
  return null;
}
