/**
 * Mock openclaw HTTP server.
 *
 * Stands in for a real `openclaw` (or any OpenAI-compatible) server
 * on `POST /v1/chat/completions` so the rest of the stack can be
 * verified end-to-end without an LLM. The server is deliberately
 * tiny — no streaming, no function calling, no auth — and shapes
 * its responses to look exactly like OpenAI's so the
 * `createOpenclawPolicy` path exercises the same JSON envelope it
 * would in production.
 *
 * Decision logic
 * --------------
 *
 * The `renderPrompt` function in this package appends a trailer
 * line shaped:
 *
 *     (System: action=<kind>, options=[<list>], maxTokens=<n>)
 *
 * at the very end of the user message. We pull that trailer out
 * with a regex and construct a legal `AgentAction` for the
 * requested `kind`, picking a target deterministically from the
 * options list. This keeps the mock self-contained: no Zod import,
 * no game-state tracking, no shared code besides a plain regex.
 *
 * Two usage patterns
 * ------------------
 *
 *   1. CLI — `pnpm --filter @openclaw-werewolf/openclaw-wolf-bridge
 *      mock-openclaw`. Runs on `process.env.MOCK_OPENCLAW_PORT` or
 *      4141. Logs each request to stderr. Ctrl-C shuts down.
 *
 *   2. In-process — `import { startMockOpenclaw } from
 *      ".../examples/mock-openclaw.js"` → the e2e test binds to
 *      port 0, reads `server.address()` to learn the real port,
 *      and tears down with `await server.close()` afterwards.
 */

import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export interface MockOpenclawServer {
  readonly port: number;
  readonly close: () => Promise<void>;
}

export interface MockOpenclawOptions {
  readonly port?: number;
  readonly host?: string;
  readonly log?: (message: string) => void;
  /**
   * Optional deterministic seed for target selection. Tests pass a
   * fixed value so the e2e assertions are repeatable.
   */
  readonly seed?: number;
}

/**
 * Boot the mock server and resolve once it is accepting connections.
 */
export async function startMockOpenclaw(
  opts: MockOpenclawOptions = {},
): Promise<MockOpenclawServer> {
  const log = opts.log ?? ((_m: string) => undefined);
  const rand = mulberry32(opts.seed ?? 42);

  const server = createServer((req, res) => {
    handleRequest(req, res, log, rand).catch((err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      log(`handler error: ${msg}`);
      writeJson(res, 500, { error: { message: msg } });
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(opts.port ?? 0, opts.host ?? "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });

  const addr = server.address() as AddressInfo | null;
  const port = addr?.port ?? -1;

  return {
    port,
    close: () => closeServer(server),
  };
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((err) => {
      if (err) reject(err);
      else resolve();
    });
  });
}

// ---------------------------------------------------------------------------
// HTTP handler
// ---------------------------------------------------------------------------

async function handleRequest(
  req: IncomingMessage,
  res: ServerResponse,
  log: (message: string) => void,
  rand: () => number,
): Promise<void> {
  const url = req.url ?? "/";
  const method = req.method ?? "GET";
  log(`${method} ${url}`);

  if (method !== "POST" || !url.endsWith("/chat/completions")) {
    writeJson(res, 404, { error: { message: "not found" } });
    return;
  }

  const body = await readBody(req);
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    writeJson(res, 400, { error: { message: "invalid json body" } });
    return;
  }

  const request = coerceRequest(parsed);
  if (request === null) {
    writeJson(res, 400, {
      error: { message: "missing model or messages[]" },
    });
    return;
  }

  const { model, userText } = request;
  const action = decideAction(userText, rand);
  const content = JSON.stringify(action);

  const response = {
    id: `chatcmpl-mock-${Date.now().toString(16)}`,
    object: "chat.completion" as const,
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [
      {
        index: 0,
        message: { role: "assistant" as const, content },
        finish_reason: "stop" as const,
      },
    ],
    usage: {
      prompt_tokens: Math.ceil(userText.length / 4),
      completion_tokens: Math.ceil(content.length / 4),
      total_tokens: Math.ceil((userText.length + content.length) / 4),
    },
  };

  writeJson(res, 200, response);
}

// ---------------------------------------------------------------------------
// Decision logic
// ---------------------------------------------------------------------------

type MockAction =
  | { readonly kind: "speak"; readonly content: string }
  | {
      readonly kind: "vote";
      readonly target: number | null;
      readonly reasoning: string;
    }
  | {
      readonly kind: "pick_target";
      readonly target: number;
      readonly reasoning: string;
    }
  | {
      readonly kind: "use_potion";
      readonly potion: "heal" | "poison" | "none";
      readonly target: number | null;
      readonly reasoning: string;
    }
  | { readonly kind: "noop" };

const TRAILER_REGEX =
  /\(System:\s*action=(speak|vote|pick_target|use_potion|noop),\s*options=\[([^\]]*)\]/i;

function decideAction(userText: string, rand: () => number): MockAction {
  const match = TRAILER_REGEX.exec(userText);
  if (!match) {
    // Renderer trailer missing — emit a noop so the bridge's parser
    // still sees a legal shape. The bridge-side legality check will
    // catch the kind mismatch and fall back to its own policy.
    return { kind: "noop" };
  }

  const kind = (match[1] ?? "noop") as MockAction["kind"];
  const optionsText = match[2] ?? "";
  const options = optionsText
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && s !== "none")
    .map((s) => Number.parseInt(s, 10))
    .filter((n) => Number.isFinite(n) && n > 0);

  switch (kind) {
    case "speak":
      return {
        kind: "speak",
        content:
          "I've been watching the patterns and I think we should " +
          "slow down before accusing anyone.",
      };
    case "vote": {
      if (options.length === 0) {
        return {
          kind: "vote",
          target: null,
          reasoning: "no live targets to vote on",
        };
      }
      return {
        kind: "vote",
        target: pick(options, rand),
        reasoning: "mock deterministic pick",
      };
    }
    case "pick_target": {
      if (options.length === 0) {
        return {
          kind: "pick_target",
          target: 1,
          reasoning: "no options provided, defaulting",
        };
      }
      return {
        kind: "pick_target",
        target: pick(options, rand),
        reasoning: "mock deterministic pick",
      };
    }
    case "use_potion":
      return {
        kind: "use_potion",
        potion: "none",
        target: null,
        reasoning: "mock always declines potions",
      };
    case "noop":
    default:
      return { kind: "noop" };
  }
}

// ---------------------------------------------------------------------------
// Request shape helpers
// ---------------------------------------------------------------------------

interface ParsedRequest {
  readonly model: string;
  readonly userText: string;
}

function coerceRequest(payload: unknown): ParsedRequest | null {
  if (typeof payload !== "object" || payload === null) return null;
  const obj = payload as { model?: unknown; messages?: unknown };
  if (typeof obj.model !== "string") return null;
  if (!Array.isArray(obj.messages)) return null;

  // Find the last `user` message — it's where the renderer puts the
  // turn-specific state and the action trailer.
  let lastUserText = "";
  for (const msg of obj.messages) {
    if (typeof msg !== "object" || msg === null) continue;
    const m = msg as { role?: unknown; content?: unknown };
    if (m.role === "user" && typeof m.content === "string") {
      lastUserText = m.content;
    }
  }
  return { model: obj.model, userText: lastUserText };
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    const cap = 256 * 1024; // 256 KiB cap — mocks never need more.
    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > cap) {
        req.destroy();
        reject(new Error("request body too large"));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function writeJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

// ---------------------------------------------------------------------------
// Deterministic RNG — local copy so the example has no cross-module deps.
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

function pick<T>(arr: readonly T[], rand: () => number): T {
  const i = Math.floor(rand() * arr.length);
  return arr[i] as T;
}

// ---------------------------------------------------------------------------
// CLI mode — `pnpm --filter ... mock-openclaw`
// ---------------------------------------------------------------------------

const isDirectCliRun = (() => {
  // tsx launches this file with process.argv[1] pointing at the
  // original path; when imported from tests, argv[1] is the vitest
  // runner. This check is intentionally forgiving — it should err on
  // the side of "don't start the server when imported".
  const entry = process.argv[1] ?? "";
  return (
    entry.endsWith("mock-openclaw.ts") || entry.endsWith("mock-openclaw.js")
  );
})();

if (isDirectCliRun) {
  const port = parseIntStrict(process.env["MOCK_OPENCLAW_PORT"], 4141);
  startMockOpenclaw({
    port,
    log: (m) => process.stderr.write(`[mock-openclaw] ${m}\n`),
  })
    .then((server) => {
      process.stderr.write(
        `[mock-openclaw] listening on http://127.0.0.1:${server.port}/v1/chat/completions\n`,
      );
      const shutdown = (signal: string): void => {
        process.stderr.write(`\n[mock-openclaw] ${signal}, closing\n`);
        server
          .close()
          .catch(() => undefined)
          .finally(() => process.exit(0));
      };
      process.on("SIGINT", () => shutdown("SIGINT"));
      process.on("SIGTERM", () => shutdown("SIGTERM"));
    })
    .catch((err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      process.stderr.write(`[mock-openclaw] fatal: ${msg}\n`);
      process.exit(1);
    });
}

function parseIntStrict(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.length === 0) return fallback;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n) || n <= 0 || n > 65535) return fallback;
  return n;
}
