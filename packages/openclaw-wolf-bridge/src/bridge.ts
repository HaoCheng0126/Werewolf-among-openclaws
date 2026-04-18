/**
 * `OpenclawBridge` — the transport half of the real bridge CLI.
 *
 * This is the "real" bridge we would run against openclaw (or any
 * OpenAI-compatible endpoint) in production. It's built as a thin
 * WebSocket client + pluggable policy callback so we can swap the
 * decision engine without touching the transport:
 *
 *     const bridge = new OpenclawBridge({
 *       url, joinCode, authToken,
 *       policy: createFakePolicy(seed),
 *       // or: policy: createOpenclawPolicy({ endpoint, model, apiKey })
 *     });
 *     await bridge.connect();
 *     await bridge.waitForMatchEnd();
 *
 * Design decisions
 * ----------------
 *
 * **Why copy the transport instead of subclassing FakeBridge?**
 * `fake-bridge` was written for M2 end-to-end validation and has a
 * hard-coded random policy baked into `chooseAction`. Extracting a
 * policy callback there would destabilize the M2 test surface, so we
 * intentionally duplicate the transport here and let FakeBridge
 * remain a single-purpose M2 fixture. The two files diverge in
 * exactly one place — `handlePrompt` — and the rest is kept as close
 * as practical so reviewers can diff them.
 *
 * **Why async policies?**
 * A random policy is synchronous, but an HTTP policy needs to wait
 * for `fetch`. Making `policy` async uniformly means the fast path
 * still resolves on the microtask queue and the slow path doesn't
 * need a separate code path.
 *
 * **Why handle `policy` errors here rather than inside each policy?**
 * The bridge is the layer that knows how to recover: on any thrown
 * error we synthesize a fallback action via `synthesizeFallbackAction`
 * and keep the socket alive. A crashing policy must not take the
 * entire match down.
 */

import { WebSocket, type RawData } from "ws";
import {
  AgentPromptSchema,
  ServerToBridgeSchema,
  type AgentAction,
  type AgentPrompt,
  type AgentResponse,
  type Faction,
} from "@openclaw-werewolf/protocol";

import { applyAutonomyGate, synthesizeFallbackAction } from "./action-parse.js";

// ---------------------------------------------------------------------------
// Policy contract
// ---------------------------------------------------------------------------

/**
 * A policy turns an `AgentPrompt` into an `AgentAction`. It may be
 * synchronous (random policy) or asynchronous (HTTP-backed policy).
 *
 * The policy is NOT responsible for:
 *   - Constructing the `AgentResponse` envelope — the bridge does that.
 *   - Respecting deadlines — the server ignores late frames and will
 *     fall back on its own; the bridge still delivers them best-effort.
 *   - Validating the prompt — by the time the policy runs the bridge
 *     has already validated it with `AgentPromptSchema`.
 *
 * Policies SHOULD:
 *   - Only select targets from `prompt.actionRequired.options` when
 *     that list is non-empty.
 *   - Return a legal `kind` matching `prompt.actionRequired.kind`.
 *   - Throw on unexpected runtime failures so the bridge can log and
 *     fall back; returning a garbage action silently is worse.
 */
export type BridgePolicy = (prompt: AgentPrompt) => Promise<AgentAction>;

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export interface OpenclawBridgeOptions {
  /** WebSocket URL of the agent hub, e.g. `ws://localhost:4000/ws/agent`. */
  readonly url: string;
  /** Per-seat join code the server pre-registered, e.g. `demo-seat-3`. */
  readonly joinCode: string;
  /** Shared bridge auth token (min 16 chars per `BridgeHelloSchema`). */
  readonly authToken: string;
  /** The decision engine. See `BridgePolicy` for the contract. */
  readonly policy: BridgePolicy;
  /** Bridge version string reported in the hello frame. */
  readonly bridgeVersion?: string;
  /** Optional `openclawVersion` string echoed to the server. */
  readonly openclawVersion?: string;
  /** Optional model identifier echoed to the server. */
  readonly model?: string;
  /** Log sink. Defaults to no-op. */
  readonly log?: (message: string) => void;
  /**
   * Artificial per-prompt response latency in ms on top of whatever
   * the policy itself takes. Defaults to 0. Used by the CLI to slow
   * a match down to a watchable cadence.
   */
  readonly responseDelayMs?: number;
}

export interface OpenclawBridgeBinding {
  readonly matchId: string;
  readonly seat: number;
}

// ---------------------------------------------------------------------------
// Internal state
// ---------------------------------------------------------------------------

type ConnectionState =
  | { readonly kind: "idle" }
  | { readonly kind: "connecting"; readonly ws: WebSocket }
  | {
      readonly kind: "bound";
      readonly ws: WebSocket;
      readonly binding: OpenclawBridgeBinding;
    }
  | { readonly kind: "closed" };

// ---------------------------------------------------------------------------
// OpenclawBridge
// ---------------------------------------------------------------------------

export class OpenclawBridge {
  private readonly opts: OpenclawBridgeOptions;
  private readonly policy: BridgePolicy;
  private readonly log: (message: string) => void;
  private readonly responseDelayMs: number;
  private state: ConnectionState = { kind: "idle" };
  private matchEndResolvers: Array<(faction: Faction | null) => void> = [];
  private promptCount = 0;
  private readonly pendingSendTimers = new Set<NodeJS.Timeout>();
  /**
   * In-flight policy invocations. Tracked so `close()` can await them
   * or at least avoid racing against a promise that resolves after
   * teardown. We don't cancel — policies don't have a cancellation
   * channel — but the send path is guarded on the bound state so a
   * late resolution against a closed socket is harmless.
   */
  private readonly inflightPolicies = new Set<Promise<void>>();

  constructor(opts: OpenclawBridgeOptions) {
    this.opts = opts;
    this.policy = opts.policy;
    this.log = opts.log ?? (() => undefined);
    this.responseDelayMs = Math.max(0, opts.responseDelayMs ?? 0);
  }

  /**
   * Dial the server, send `hello`, and resolve once `hello_ack`
   * lands. After resolution the bridge is `bound` and processes
   * prompts in the background until the server closes the socket or
   * the caller calls `close()`.
   */
  connect(): Promise<OpenclawBridgeBinding> {
    if (this.state.kind !== "idle") {
      return Promise.reject(
        new Error(`OpenclawBridge.connect: already ${this.state.kind}`),
      );
    }

    const ws = new WebSocket(this.opts.url);
    this.state = { kind: "connecting", ws };

    return new Promise<OpenclawBridgeBinding>((resolve, reject) => {
      let settled = false;
      const settle = (fn: () => void): void => {
        if (settled) return;
        settled = true;
        fn();
      };

      ws.on("open", () => {
        const hello = {
          type: "hello" as const,
          joinCode: this.opts.joinCode,
          authToken: this.opts.authToken,
          bridgeVersion: this.opts.bridgeVersion ?? "openclaw-bridge-1",
          ...(this.opts.openclawVersion !== undefined
            ? { openclawVersion: this.opts.openclawVersion }
            : {}),
          ...(this.opts.model !== undefined ? { model: this.opts.model } : {}),
        };
        ws.send(JSON.stringify(hello));
      });

      ws.on("message", (raw: RawData, isBinary: boolean) => {
        const text = decodeFrame(raw, isBinary);
        this.handleFrame(text, (binding) => {
          settle(() => resolve(binding));
        });
      });

      ws.on("error", (err: Error) => {
        settle(() => reject(err));
      });

      ws.on("close", (code: number, reason: Buffer) => {
        const reasonText = reason.toString("utf8") || "";
        this.log(
          `bridge closed code=${code} reason=${reasonText || "<none>"}`,
        );
        for (const resolve of this.matchEndResolvers) {
          resolve(null);
        }
        this.matchEndResolvers = [];
        this.state = { kind: "closed" };
        settle(() =>
          reject(
            new Error(
              `OpenclawBridge closed before hello_ack (code=${code}, reason=${reasonText})`,
            ),
          ),
        );
      });
    });
  }

  /**
   * Resolve when the server reports match end (via the `match_end`
   * frame or clean close). Callers can also use `close()` to unblock.
   */
  waitForMatchEnd(): Promise<Faction | null> {
    if (this.state.kind === "closed") {
      return Promise.resolve(null);
    }
    return new Promise<Faction | null>((resolve) => {
      this.matchEndResolvers.push(resolve);
    });
  }

  /**
   * Graceful close. Idempotent. Cancels pending delayed sends so the
   * socket teardown doesn't race with a late `ws.send`.
   */
  close(): void {
    for (const timer of this.pendingSendTimers) {
      clearTimeout(timer);
    }
    this.pendingSendTimers.clear();

    if (this.state.kind === "closed" || this.state.kind === "idle") {
      this.state = { kind: "closed" };
      for (const resolve of this.matchEndResolvers) {
        resolve(null);
      }
      this.matchEndResolvers = [];
      return;
    }
    try {
      this.state.ws.close(1000, "bridge done");
    } catch {
      // double close — ignore
    }
    this.state = { kind: "closed" };
  }

  /** Number of prompts this bridge has responded to. */
  getPromptCount(): number {
    return this.promptCount;
  }

  /** Current binding after hello_ack. */
  getBinding(): OpenclawBridgeBinding | null {
    return this.state.kind === "bound" ? this.state.binding : null;
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  private handleFrame(
    raw: string,
    onAck: (binding: OpenclawBridgeBinding) => void,
  ): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      this.log(`dropping non-JSON frame: ${raw.slice(0, 80)}`);
      return;
    }
    const envelope = ServerToBridgeSchema.safeParse(parsed);
    if (!envelope.success) {
      this.log(
        `dropping frame that failed schema: ${envelope.error.message.slice(0, 160)}`,
      );
      return;
    }
    const msg = envelope.data;

    switch (msg.type) {
      case "hello_ack": {
        const binding: OpenclawBridgeBinding = {
          matchId: msg.matchId,
          seat: msg.seat,
        };
        if (this.state.kind === "connecting") {
          this.state = { kind: "bound", ws: this.state.ws, binding };
        }
        this.log(
          `bridge bound matchId=${binding.matchId} seat=${binding.seat}`,
        );
        onAck(binding);
        return;
      }
      case "prompt": {
        const promptResult = AgentPromptSchema.safeParse(msg);
        if (!promptResult.success) {
          this.log("dropping prompt that failed AgentPromptSchema");
          return;
        }
        void this.handlePrompt(promptResult.data);
        return;
      }
      case "match_end": {
        this.log(`match_end winnerFaction=${msg.winnerFaction}`);
        for (const resolve of this.matchEndResolvers) {
          resolve(msg.winnerFaction);
        }
        this.matchEndResolvers = [];
        return;
      }
      case "error": {
        this.log(`server error code=${msg.code} message=${msg.message}`);
        return;
      }
      case "ping": {
        if (this.state.kind === "bound") {
          this.state.ws.send(JSON.stringify({ type: "pong" }));
        }
        return;
      }
      case "manual_play_resolved": {
        // A human seat owner resolved the awaiting for this seat via
        // the `/manual-play` HTTP route. Any policy task currently
        // running for this seat will produce a reply the server will
        // reject with `no_pending_prompt` (the hub's `sendNotice`
        // cleared the pending map before this frame arrived). We
        // surface the notice via the log so operators can see the
        // cancellation.
        this.log(
          `manual_play_resolved round=${msg.round} phase=${msg.phase} card=${msg.cardId}`,
        );
        return;
      }
      default: {
        const _exhaustive: never = msg;
        void _exhaustive;
        return;
      }
    }
  }

  private async handlePrompt(prompt: AgentPrompt): Promise<void> {
    if (this.state.kind !== "bound") {
      this.log("dropping prompt — not yet bound");
      return;
    }
    this.promptCount += 1;

    // Wrap the policy invocation in a tracked promise so `close()`
    // (and tests that await "all in-flight traffic to drain") can
    // avoid firing a stale send against a torn-down socket.
    const task = this.runPolicy(prompt);
    this.inflightPolicies.add(task);
    try {
      await task;
    } finally {
      this.inflightPolicies.delete(task);
    }
  }

  private async runPolicy(prompt: AgentPrompt): Promise<void> {
    let action: AgentAction;
    try {
      action = await this.policy(prompt);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      this.log(`policy error for seat ${prompt.seat}: ${msg}`);
      action = synthesizeFallbackAction(prompt);
    }

    // Autonomy gate (decision 1.A): if any `role_power` card on this
    // seat is stamped `autonomy: "off"`, neutralize the action into its
    // safe abstain form BEFORE hitting the wire. This is the front-line
    // enforcement; the engine has its own authoritative check (1.B) so
    // a misbehaving policy that somehow circumvents this path still
    // can't slip a role-power action past the server.
    const gated = applyAutonomyGate(action, prompt);
    if (gated.outcome === "neutralized" && gated.trigger) {
      this.log(
        `autonomy gate: seat ${prompt.seat} card=${gated.trigger.cardId} ` +
          `originalKind=${gated.trigger.originalKind} -> ${gated.action.kind}`,
      );
    }
    action = gated.action;

    // By the time the policy resolves we may no longer be bound —
    // the match may have ended, or close() may have been called.
    if (this.state.kind !== "bound") {
      this.log("dropping action — bridge no longer bound");
      return;
    }

    const response: AgentResponse = {
      type: "action",
      matchId: prompt.matchId,
      roundId: prompt.roundId,
      seat: prompt.seat,
      action,
    };
    const payload = JSON.stringify(response);

    if (this.responseDelayMs === 0) {
      this.state.ws.send(payload);
      return;
    }

    // Deferred send — mirrors fake-bridge's slow path so demos stay
    // watchable. Track the timer so close() can cancel it.
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        this.pendingSendTimers.delete(timer);
        if (this.state.kind === "bound") {
          this.state.ws.send(payload);
        }
        resolve();
      }, this.responseDelayMs);
      this.pendingSendTimers.add(timer);
    });
  }
}

// ---------------------------------------------------------------------------
// Frame decoding helper — identical to fake-bridge's copy.
// ---------------------------------------------------------------------------

function decodeFrame(raw: RawData, isBinary: boolean): string {
  if (isBinary) return "";
  if (typeof raw === "string") return raw;
  if (Buffer.isBuffer(raw)) return raw.toString("utf8");
  if (Array.isArray(raw)) return Buffer.concat(raw).toString("utf8");
  return Buffer.from(raw as ArrayBuffer).toString("utf8");
}
