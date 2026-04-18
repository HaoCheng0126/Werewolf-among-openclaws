/**
 * `createFakePolicy` — a seeded-random policy exposed as a
 * `BridgePolicy` callback.
 *
 * Functionally equivalent to `FakeBridge.chooseAction` in the
 * `@openclaw-werewolf/fake-bridge` package, but rewritten as a
 * callback so it plugs into `OpenclawBridge` without subclassing.
 *
 * The policy is:
 *   - Deterministic given a seed (mulberry32 PRNG).
 *   - Always legal: picks targets only from
 *     `prompt.actionRequired.options` when that list is non-empty.
 *   - Witch-silent: always declines potions (keeps matches bounded
 *     without requiring the fake bridge to reason about pending kills).
 *   - Content-shaped: emits a short deterministic speak string so
 *     demo runs produce a readable transcript in the spectator UI.
 *
 * This is used by:
 *   - The CLI's `--fake` mode when users don't have openclaw running
 *     and just want to see 9 bridges play a full match.
 *   - The e2e test's baseline check, so we can validate the
 *     OpenclawBridge transport without touching HTTP at all.
 */

import type { AgentAction, AgentPrompt } from "@openclaw-werewolf/protocol";

import type { BridgePolicy } from "../bridge.js";

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export interface FakePolicyOptions {
  /**
   * Seed for the mulberry32 PRNG. Two policies with the same seed
   * will make identical choices, which is why the CLI derives a
   * per-seat seed.
   */
  readonly seed: number;
}

/**
 * Build a `BridgePolicy` that plays a deterministic random game.
 */
export function createFakePolicy(opts: FakePolicyOptions): BridgePolicy {
  const rand = mulberry32(opts.seed);
  return async (prompt: AgentPrompt): Promise<AgentAction> => {
    return chooseAction(prompt, rand);
  };
}

// ---------------------------------------------------------------------------
// Seeded PRNG — identical to fake-bridge's copy.
// ---------------------------------------------------------------------------

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---------------------------------------------------------------------------
// Decision logic
// ---------------------------------------------------------------------------

function chooseAction(prompt: AgentPrompt, rand: () => number): AgentAction {
  const { actionRequired, seat, publicState } = prompt;
  const options = actionRequired.options ?? [];

  switch (actionRequired.kind) {
    case "speak":
      return {
        kind: "speak",
        content:
          `seat ${seat} (day ${publicState.day}): ` +
          `fake policy has no opinion about anyone`,
      };
    case "vote":
      if (options.length === 0) {
        return { kind: "vote", target: null };
      }
      return { kind: "vote", target: pick(options, rand) };
    case "pick_target": {
      const target = options.length > 0 ? pick(options, rand) : 1;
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

function pick<T>(arr: readonly T[], rand: () => number): T {
  const i = Math.floor(rand() * arr.length);
  // Caller guarantees length >= 1; cast justifies the
  // noUncheckedIndexedAccess narrowing.
  return arr[i] as T;
}
