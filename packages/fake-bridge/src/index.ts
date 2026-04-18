/**
 * FakeBridge — a minimal WebSocket client that stands in for a real
 * `openclaw-wolf-bridge` during M2 end-to-end validation.
 *
 * Unlike the in-process e2e driver under
 * `apps/server/tests/e2e/fake-bridge-full-match.test.ts`, which pokes
 * the pure FSM directly with full state visibility, this bridge:
 *
 *   1. Speaks the real wire protocol (`@openclaw-werewolf/protocol`).
 *   2. Only sees the role-private slice each `AgentPrompt` carries —
 *      exactly what a real openclaw-backed bridge would see.
 *   3. Runs a tiny seeded-random policy so the match still terminates
 *      in a bounded number of rounds without any LLM calls.
 *
 * The policy is deliberately "silly but legal": pick a random target
 * from the `actionRequired.options` list, send fixed text for speak,
 * always decline the witch's potions. The FSM tests already pin game
 * correctness; this bridge exists to prove the transport layer works.
 *
 * Transport notes:
 *   - One instance = one WebSocket = one seat.
 *   - `connect()` resolves once `hello_ack` arrives, rejects on error /
 *     unexpected close before ack.
 *   - `waitForMatchEnd()` resolves when the server sends a `match_end`
 *     frame OR the socket closes cleanly (the M2 server does not yet
 *     emit `match_end`; the spectate-hub `match_ended` event is the
 *     authoritative signal, observed separately).
 *   - `close()` is idempotent and safe to call in either state.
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

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export interface FakeBridgeOptions {
  /** WebSocket URL of the agent hub, e.g. `ws://localhost:4000/ws/agent`. */
  readonly url: string;
  /** Per-seat join code the server pre-registered, e.g. `demo-seat-3`. */
  readonly joinCode: string;
  /** Shared bridge auth token (min 16 chars per `BridgeHelloSchema`). */
  readonly authToken: string;
  /**
   * Deterministic seed for the random policy. Two bridges with the
   * same seed would make identical choices — in practice callers pass
   * a per-seat seed so bridges are independent.
   */
  readonly seed: number;
  /** Bridge version string. Defaults to `fake-1`. */
  readonly bridgeVersion?: string;
  /** Optional log sink. Defaults to no-op — tests don't want stderr spam. */
  readonly log?: (message: string) => void;
  /**
   * Artificial per-prompt response latency in ms. Defaults to 0 so
   * tests finish at full speed. The demo autoplay path in the server
   * passes a non-zero value (e.g. 400ms) to slow the match down to a
   * human-watchable pace in the browser — otherwise a 9-seat match
   * would play out in ~200ms and spectators would only ever see the
   * final snapshot replayed from the ring buffer.
   *
   * The delay is added on top of the bridge's own policy latency
   * (which is effectively zero for the random policy). It is NOT
   * applied to hello/hello_ack — only to outgoing action frames.
   */
  readonly responseDelayMs?: number;
}

export interface FakeBridgeBinding {
  readonly matchId: string;
  readonly seat: number;
}

// ---------------------------------------------------------------------------
// Seeded PRNG (mulberry32)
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
// FakeBridge class
// ---------------------------------------------------------------------------

type ConnectionState =
  | { readonly kind: "idle" }
  | { readonly kind: "connecting"; readonly ws: WebSocket }
  | {
      readonly kind: "bound";
      readonly ws: WebSocket;
      readonly binding: FakeBridgeBinding;
    }
  | { readonly kind: "closed" };

export class FakeBridge {
  private readonly opts: FakeBridgeOptions;
  private readonly rand: () => number;
  private readonly log: (message: string) => void;
  private readonly responseDelayMs: number;
  private state: ConnectionState = { kind: "idle" };
  private matchEndResolvers: Array<(faction: Faction | null) => void> = [];
  private promptCount = 0;
  /**
   * Outstanding setTimeout handles for delayed prompt responses. We
   * track them so `close()` can cancel pending timers — otherwise a
   * delayed send could race with the ws teardown and throw.
   */
  private readonly pendingSendTimers = new Set<NodeJS.Timeout>();

  constructor(opts: FakeBridgeOptions) {
    this.opts = opts;
    this.rand = mulberry32(opts.seed);
    this.log = opts.log ?? (() => undefined);
    this.responseDelayMs = Math.max(0, opts.responseDelayMs ?? 0);
  }

  /**
   * Dial the server, send `hello`, and resolve once `hello_ack` lands.
   * Rejects on error frames, unexpected close before ack, or socket
   * errors. After resolution, the bridge is `bound` and will respond
   * to prompts in the background.
   */
  connect(): Promise<FakeBridgeBinding> {
    if (this.state.kind !== "idle") {
      return Promise.reject(
        new Error(`FakeBridge.connect: already ${this.state.kind}`),
      );
    }

    const ws = new WebSocket(this.opts.url);
    this.state = { kind: "connecting", ws };

    return new Promise<FakeBridgeBinding>((resolve, reject) => {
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
          bridgeVersion: this.opts.bridgeVersion ?? "fake-1",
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
        // Drain any remaining waiters — if the match ended cleanly
        // the engine may have closed us after `match_end`, or the
        // server may have reached steady state and never emitted one.
        for (const resolve of this.matchEndResolvers) {
          resolve(null);
        }
        this.matchEndResolvers = [];
        this.state = { kind: "closed" };
        settle(() =>
          reject(
            new Error(
              `FakeBridge closed before hello_ack (code=${code}, reason=${reasonText})`,
            ),
          ),
        );
      });
    });
  }

  /**
   * Resolve when the server reports match end (via the `match_end`
   * frame or clean socket close). Callers can also use `close()` to
   * unblock a waiter when the surrounding test has independent proof
   * of completion (e.g. via the spectator event stream).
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
   * Graceful close. Idempotent — calling twice is a no-op. Resolves
   * any outstanding `waitForMatchEnd` promises with `null`.
   */
  close(): void {
    // Cancel any deferred sends before we tear the socket down, so
    // the scheduled handlers don't fire against a closed ws.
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
      this.state.ws.close(1000, "test done");
    } catch {
      // double close — ignore
    }
    this.state = { kind: "closed" };
  }

  /** Number of prompt frames this bridge has responded to. */
  getPromptCount(): number {
    return this.promptCount;
  }

  /** Current binding once hello_ack has landed. */
  getBinding(): FakeBridgeBinding | null {
    return this.state.kind === "bound" ? this.state.binding : null;
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  private handleFrame(
    raw: string,
    onAck: (binding: FakeBridgeBinding) => void,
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
        const binding: FakeBridgeBinding = {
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
        // Re-validate to get the tightened AgentPrompt type shape —
        // the discriminated union above guarantees structure but a
        // dedicated parse also catches any future schema drift.
        const promptResult = AgentPromptSchema.safeParse(msg);
        if (!promptResult.success) {
          this.log("dropping prompt that failed AgentPromptSchema");
          return;
        }
        this.handlePrompt(promptResult.data);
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
        // the `/manual-play` HTTP route. The outstanding prompt we
        // might be mid-thought on is moot — record it and move on.
        // Server's duplicate-response guard would drop any late reply
        // anyway, but flagging here keeps test logs readable.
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

  private handlePrompt(prompt: AgentPrompt): void {
    if (this.state.kind !== "bound") {
      this.log("dropping prompt — not yet bound");
      return;
    }
    this.promptCount += 1;
    const action = this.chooseAction(prompt);
    const response: AgentResponse = {
      type: "action",
      matchId: prompt.matchId,
      roundId: prompt.roundId,
      seat: prompt.seat,
      action,
    };
    const payload = JSON.stringify(response);

    // Fast path: no artificial latency → send synchronously so tests
    // stay sub-millisecond per prompt.
    if (this.responseDelayMs === 0) {
      this.state.ws.send(payload);
      return;
    }

    // Slow path (demo mode): defer the send so the browser can watch
    // events arrive at a watchable cadence. We re-check bound state
    // inside the timer because `close()` may have fired in the mean
    // time — the canceled-handle guard keeps the send from throwing
    // against a dead socket.
    const timer = setTimeout(() => {
      this.pendingSendTimers.delete(timer);
      if (this.state.kind !== "bound") return;
      this.state.ws.send(payload);
    }, this.responseDelayMs);
    this.pendingSendTimers.add(timer);
  }

  /**
   * Random-but-legal policy keyed off `actionRequired.kind`. Keeps the
   * bridge independent of any server-side game knowledge — everything
   * needed is inside the prompt envelope.
   */
  private chooseAction(prompt: AgentPrompt): AgentAction {
    const { actionRequired, seat } = prompt;
    const options = actionRequired.options ?? [];

    switch (actionRequired.kind) {
      case "speak": {
        return {
          kind: "speak",
          content:
            `seat ${seat} (round ${prompt.publicState.day}): ` +
            `fake bridge has no opinion about anyone`,
        };
      }
      case "vote": {
        // Day vote — schema allows null target (abstention). We always
        // pick a concrete target so the FSM's "every living seat must
        // vote" rule is satisfied.
        if (options.length === 0) {
          return { kind: "vote", target: null };
        }
        return { kind: "vote", target: this.pick(options) };
      }
      case "pick_target": {
        // wolf_vote / seer_check / hunter_shot — schema requires a
        // positive integer target. If options is empty (should not
        // happen in practice), fall through to seat 1 so the wire
        // schema still passes; the engine will reject and fall back.
        const target = options.length > 0 ? this.pick(options) : 1;
        return { kind: "pick_target", target };
      }
      case "use_potion": {
        // Witch decisions. Always decline — keeps the match bounded
        // without requiring fake bridges to reason about who's pending.
        return { kind: "use_potion", potion: "none", target: null };
      }
      case "noop": {
        return { kind: "noop" };
      }
      default: {
        const _exhaustive: never = actionRequired.kind;
        void _exhaustive;
        return { kind: "noop" };
      }
    }
  }

  private pick<T>(arr: ReadonlyArray<T>): T {
    // Caller guarantees length >= 1.
    const i = Math.floor(this.rand() * arr.length);
    return arr[i] as T;
  }
}

// ---------------------------------------------------------------------------
// Frame decoding helper — mirrors the one in apps/server/src/index.ts
// so binary frames degrade predictably.
// ---------------------------------------------------------------------------

function decodeFrame(raw: RawData, isBinary: boolean): string {
  if (isBinary) return "";
  if (typeof raw === "string") return raw;
  if (Buffer.isBuffer(raw)) return raw.toString("utf8");
  if (Array.isArray(raw)) return Buffer.concat(raw).toString("utf8");
  return Buffer.from(raw as ArrayBuffer).toString("utf8");
}
