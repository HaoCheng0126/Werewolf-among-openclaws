/**
 * Public API barrel for `@openclaw-werewolf/openclaw-wolf-bridge`.
 *
 * Consumers import from this file (not from the internal module
 * paths) so we can reshape the internals without breaking anyone.
 * The CLI entrypoint lives in `./cli.ts` and is exposed via the
 * `./cli` subpath in `package.json`.
 */

export { OpenclawBridge } from "./bridge.js";
export type {
  BridgePolicy,
  OpenclawBridgeBinding,
  OpenclawBridgeOptions,
} from "./bridge.js";

export { createFakePolicy } from "./policies/fake.js";
export type { FakePolicyOptions } from "./policies/fake.js";

export { createOpenclawPolicy } from "./policies/openclaw.js";
export type { OpenclawPolicyOptions } from "./policies/openclaw.js";

export { renderPrompt } from "./prompt-render.js";
export type { OpenAIMessage, RenderPromptResult } from "./prompt-render.js";

export {
  applyAutonomyGate,
  extractJsonBlock,
  parseAction,
  synthesizeFallbackAction,
} from "./action-parse.js";
export type {
  AutonomyGateResult,
  ParseActionFallback,
  ParseActionResult,
  ParseActionSuccess,
  ParseFailureReason,
} from "./action-parse.js";
