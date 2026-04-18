/**
 * `createOpenclawPolicy` — `BridgePolicy` backed by a local openclaw
 * (or any OpenAI-compatible) HTTP chat-completions endpoint.
 *
 * Flow per prompt
 * ---------------
 *
 *   1. `renderPrompt(prompt)` → OpenAI `messages[]`
 *   2. POST `<endpoint>/v1/chat/completions` with:
 *        - `model`, `messages`, `temperature`, `max_tokens`
 *        - `response_format: { type: "json_object" }` (openclaw and
 *          OpenAI proper both honor this; other OpenAI-compatible
 *          servers generally ignore it, which is fine — we fall back
 *          to regex extraction).
 *   3. Pull `choices[0].message.content` out of the response body.
 *   4. `parseAction(content, prompt)` → validated `AgentAction`.
 *   5. On any network / parse / schema failure, delegate to the
 *      caller-supplied `fallbackPolicy` so the seat still acts
 *      legally.
 *
 * The policy owns zero game knowledge. It knows about HTTP and JSON;
 * the prompt renderer and action parser own everything else. That
 * lets us swap any of these three pieces independently (render a new
 * wording, add a parser heuristic, retarget to a different provider)
 * without re-reading the other two.
 */

import type { AgentAction, AgentPrompt } from "@openclaw-werewolf/protocol";

import { parseAction } from "../action-parse.js";
import type { BridgePolicy } from "../bridge.js";
import { renderPrompt } from "../prompt-render.js";

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export interface OpenclawPolicyOptions {
  /**
   * Base URL of the openclaw (or OpenAI-compatible) endpoint.
   * The `/v1/chat/completions` suffix is added automatically if it
   * is not already present on the URL.
   */
  readonly endpoint: string;
  /** Model identifier to send in the request body, e.g. `"gpt-4o-mini"`. */
  readonly model: string;
  /**
   * Optional bearer token. When present, sent as
   * `Authorization: Bearer <apiKey>`. Never logged.
   */
  readonly apiKey?: string;
  /** Sampling temperature. Default 0.7. */
  readonly temperature?: number;
  /**
   * Fallback policy invoked whenever the HTTP call or parse fails.
   * The caller is expected to pass a `createFakePolicy(...)` here so
   * the bridge always has a legal action to send.
   */
  readonly fallbackPolicy: BridgePolicy;
  /**
   * Per-request timeout in ms. Default 30 000.
   */
  readonly timeoutMs?: number;
  /**
   * Optional log sink. Errors are reported through this; the API
   * key itself is never included in any message.
   */
  readonly log?: (message: string) => void;
  /**
   * Injectable fetch, for tests that don't want to bind to a real
   * socket. Defaults to the global `fetch`.
   */
  readonly fetchImpl?: typeof fetch;
  /**
   * Deployment-specific map from a `model_mechanics` card's symbolic
   * model alias (`"downgrade"` / `"overclock"` / …) to a real model
   * identifier understood by the configured endpoint.
   *
   * When a card stamps `modelOverride.model = "downgrade"` onto the
   * prompt's activeCards, we look up the alias here before putting it
   * on the wire. Unknown aliases fall through to the default
   * `opts.model` so a missing mapping never breaks the match; the log
   * sink surfaces the gap.
   *
   * The card registry intentionally avoids hardcoding vendor model
   * names — mapping is a deployment concern.
   */
  readonly modelAliases?: Readonly<Record<string, string>>;
}

/**
 * Build a `BridgePolicy` that asks the configured openclaw endpoint
 * for an action. Failures of any kind (network, HTTP status,
 * malformed body, schema mismatch) flow to `fallbackPolicy`.
 */
export function createOpenclawPolicy(
  opts: OpenclawPolicyOptions,
): BridgePolicy {
  const url = normalizeCompletionsUrl(opts.endpoint);
  const temperature = opts.temperature ?? 0.7;
  const timeoutMs = opts.timeoutMs ?? 30_000;
  const log = opts.log ?? (() => undefined);
  const fetchImpl = opts.fetchImpl ?? fetch;

  return async (prompt: AgentPrompt): Promise<AgentAction> => {
    const { messages } = renderPrompt(prompt);

    // Consume any `modelOverride` stamped on the prompt's activeCards
    // by the server's EffectStore (`model_mechanics` cards —
    // `downgrade`, `overclock`, …). Alias lookup against the
    // deployment-provided `modelAliases` table; unknown aliases keep
    // the default model so a partial deployment never strands a match.
    const override = extractModelOverride(prompt);
    const resolvedModel =
      override?.model !== undefined
        ? resolveModelAlias(override.model, opts.modelAliases, opts.model, log)
        : opts.model;
    const resolvedTemperature =
      override?.temperature !== undefined ? override.temperature : temperature;
    const resolvedMaxTokens =
      override?.maxTokens !== undefined
        ? override.maxTokens
        : prompt.actionRequired.maxTokens;

    const body = {
      model: resolvedModel,
      messages,
      temperature: resolvedTemperature,
      max_tokens: resolvedMaxTokens,
      response_format: { type: "json_object" as const },
    };

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const response = await fetchImpl(url, {
        method: "POST",
        headers: buildHeaders(opts.apiKey),
        body: JSON.stringify(body),
        signal: controller.signal,
      });

      if (!response.ok) {
        log(
          `openclaw HTTP ${response.status} for seat ${prompt.seat}, falling back`,
        );
        return opts.fallbackPolicy(prompt);
      }

      const payload: unknown = await response.json();
      const content = extractContent(payload);
      if (content === null) {
        log(
          `openclaw response missing choices[0].message.content for seat ${prompt.seat}, falling back`,
        );
        return opts.fallbackPolicy(prompt);
      }

      const parseResult = parseAction(content, prompt);
      if (!parseResult.ok) {
        log(
          `openclaw parse failed for seat ${prompt.seat}: reason=${parseResult.reason}${
            parseResult.detail !== undefined
              ? ` detail=${parseResult.detail}`
              : ""
          }`,
        );
      }
      return parseResult.action;
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      log(`openclaw request failed for seat ${prompt.seat}: ${msg}`);
      return opts.fallbackPolicy(prompt);
    } finally {
      clearTimeout(timer);
    }
  };
}

// ---------------------------------------------------------------------------
// Internals
// ---------------------------------------------------------------------------

function normalizeCompletionsUrl(endpoint: string): string {
  const trimmed = endpoint.replace(/\/+$/, "");
  if (/\/v\d+\/chat\/completions$/.test(trimmed)) return trimmed;
  if (/\/chat\/completions$/.test(trimmed)) return trimmed;
  return `${trimmed}/v1/chat/completions`;
}

function buildHeaders(apiKey: string | undefined): Record<string, string> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json",
  };
  if (apiKey !== undefined && apiKey.length > 0) {
    headers["Authorization"] = `Bearer ${apiKey}`;
  }
  return headers;
}

/**
 * Narrow shape of the `modelOverride` object cards stamp onto
 * `activeCards[i].data`. Mirrors `ModelOverride` from
 * `@openclaw-werewolf/cards` but kept local so the policy doesn't
 * depend on the cards package at type level — the protocol carries
 * the payload as opaque `Record<string, unknown>`.
 */
interface ResolvedModelOverride {
  readonly model?: string;
  readonly maxTokens?: number;
  readonly temperature?: number;
}

/**
 * Walk `prompt.activeCards` looking for a non-null
 * `data.modelOverride`. Registry shape today puts at most one
 * `model_mechanics` card on a seat at a time (`downgrade` targets
 * others, `overclock` targets self, and both consume their slot), so
 * first-hit-wins is sufficient and predictable. Returns `null` when
 * no card requested an override.
 */
function extractModelOverride(
  prompt: AgentPrompt,
): ResolvedModelOverride | null {
  for (const card of prompt.activeCards) {
    const data = card.data;
    if (data === undefined || data === null) continue;
    const raw = (data as { modelOverride?: unknown }).modelOverride;
    if (typeof raw !== "object" || raw === null) continue;
    const m = raw as {
      model?: unknown;
      maxTokens?: unknown;
      temperature?: unknown;
    };
    const out: {
      model?: string;
      maxTokens?: number;
      temperature?: number;
    } = {};
    if (typeof m.model === "string" && m.model.length > 0) out.model = m.model;
    if (
      typeof m.maxTokens === "number" &&
      Number.isInteger(m.maxTokens) &&
      m.maxTokens > 0
    ) {
      out.maxTokens = m.maxTokens;
    }
    if (
      typeof m.temperature === "number" &&
      Number.isFinite(m.temperature) &&
      m.temperature >= 0 &&
      m.temperature <= 2
    ) {
      out.temperature = m.temperature;
    }
    // A modelOverride object that narrowed to zero usable fields is
    // treated as "no override" — this keeps the envelope building path
    // indistinguishable from the no-card path.
    if (
      out.model === undefined &&
      out.maxTokens === undefined &&
      out.temperature === undefined
    ) {
      continue;
    }
    return out;
  }
  return null;
}

/**
 * Resolve a card's symbolic model alias against the deployment's
 * `modelAliases` table. Unknown aliases log a warning and fall back
 * to the default model so a partial deployment never strands a match.
 */
function resolveModelAlias(
  alias: string,
  aliases: Readonly<Record<string, string>> | undefined,
  fallback: string,
  log: (message: string) => void,
): string {
  const mapped = aliases?.[alias];
  if (typeof mapped === "string" && mapped.length > 0) return mapped;
  log(
    `openclaw modelOverride: alias "${alias}" has no mapping in modelAliases; using default model`,
  );
  return fallback;
}

/**
 * Extract `choices[0].message.content` out of an unknown response
 * body without trusting any field shapes. Returns `null` if the
 * body does not match the OpenAI envelope.
 */
function extractContent(payload: unknown): string | null {
  if (typeof payload !== "object" || payload === null) return null;
  const choices = (payload as { choices?: unknown }).choices;
  if (!Array.isArray(choices) || choices.length === 0) return null;
  const first = choices[0];
  if (typeof first !== "object" || first === null) return null;
  const message = (first as { message?: unknown }).message;
  if (typeof message !== "object" || message === null) return null;
  const content = (message as { content?: unknown }).content;
  return typeof content === "string" ? content : null;
}
