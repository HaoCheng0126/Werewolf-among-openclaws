#!/usr/bin/env node
/**
 * `openclaw-wolf-bridge` CLI.
 *
 * Dispatches one or more `OpenclawBridge` instances at a running
 * game server. Operates in two modes:
 *
 *   --fake                              → seeded random policy, no LLM
 *   --openclaw-endpoint <url>           → real openclaw HTTP policy
 *                                         with fake fallback
 *
 * Each `--join-code <code>` flag creates one bridge. Typical 9-seat
 * demo usage:
 *
 *   pnpm --filter @openclaw-werewolf/openclaw-wolf-bridge start -- \
 *     --url ws://localhost:4000/ws/agent \
 *     --auth-token openclaw-bridge-dev-token-1234 \
 *     --join-code demo-seat-1 --join-code demo-seat-2 \
 *     --join-code demo-seat-3 --join-code demo-seat-4 \
 *     --join-code demo-seat-5 --join-code demo-seat-6 \
 *     --join-code demo-seat-7 --join-code demo-seat-8 \
 *     --join-code demo-seat-9 \
 *     --fake
 *
 * When `--openclaw-endpoint` is set, the bridges POST prompts to the
 * endpoint and parse JSON responses — see `policies/openclaw.ts`.
 *
 * The CLI never prints the API key. All logging goes through
 * `stderr` so operators can still pipe match output to files if
 * they want to wire this into a script.
 */

import {
  OpenclawBridge,
  createFakePolicy,
  createOpenclawPolicy,
  type BridgePolicy,
} from "./index.js";

// ---------------------------------------------------------------------------
// Parsed configuration
// ---------------------------------------------------------------------------

interface CliConfig {
  readonly url: string;
  readonly authToken: string;
  readonly joinCodes: readonly string[];
  readonly mode: CliMode;
  readonly seed: number;
  readonly responseDelayMs: number;
  readonly bridgeVersion: string;
}

type CliMode =
  | { readonly kind: "fake" }
  | {
      readonly kind: "openclaw";
      readonly endpoint: string;
      readonly model: string;
      readonly apiKey?: string;
    };

const HELP_TEXT = `openclaw-wolf-bridge — real WebSocket bridge to openclaw

Usage:
  openclaw-wolf-bridge --url <ws-url> --auth-token <token> \\
                       --join-code <code> [--join-code <code> ...] \\
                       [--fake | --openclaw-endpoint <url> --openclaw-model <model>]

Required:
  --url              WebSocket URL of the agent hub
                     (env: BRIDGE_URL)
  --auth-token       Shared bridge auth token, min 16 chars
                     (env: BRIDGE_AUTH_TOKEN)
  --join-code        Per-seat join code; pass this flag once per seat

Mode (pick exactly one):
  --fake             Use the seeded-random fake policy (no LLM calls)
  --openclaw-endpoint <url>   Base URL of an openclaw / OpenAI-compatible server
                              (env: OPENCLAW_ENDPOINT)

Openclaw options (when --openclaw-endpoint is set):
  --openclaw-model <id>       Model identifier (env: OPENCLAW_MODEL)
  --openclaw-api-key <key>    Bearer token (env: OPENCLAW_API_KEY)

Optional:
  --seed <n>                  Seed for the fake policy (default: 1)
  --response-delay-ms <n>     Artificial per-prompt delay (default: 0)
  --bridge-version <string>   Bridge version reported to the server
                              (default: openclaw-bridge-1)
  --help                      Show this help text

Examples:
  # 9-seat fake demo against a local server
  openclaw-wolf-bridge --url ws://localhost:4000/ws/agent \\
    --auth-token openclaw-bridge-dev-token-1234 \\
    --join-code demo-seat-1 --join-code demo-seat-2 --join-code demo-seat-3 \\
    --join-code demo-seat-4 --join-code demo-seat-5 --join-code demo-seat-6 \\
    --join-code demo-seat-7 --join-code demo-seat-8 --join-code demo-seat-9 \\
    --fake --response-delay-ms 400

  # Same, but routed through an openclaw server
  OPENCLAW_ENDPOINT=http://localhost:4141 OPENCLAW_MODEL=gpt-4o-mini \\
    openclaw-wolf-bridge --url ws://localhost:4000/ws/agent \\
      --auth-token openclaw-bridge-dev-token-1234 \\
      --join-code demo-seat-1 --join-code demo-seat-2 --join-code demo-seat-3 \\
      --join-code demo-seat-4 --join-code demo-seat-5 --join-code demo-seat-6 \\
      --join-code demo-seat-7 --join-code demo-seat-8 --join-code demo-seat-9
`;

// ---------------------------------------------------------------------------
// Entry
// ---------------------------------------------------------------------------

main().catch((err: unknown) => {
  const msg = err instanceof Error ? err.message : String(err);
  process.stderr.write(`fatal: ${msg}\n`);
  process.exit(1);
});

async function main(): Promise<void> {
  const args = process.argv.slice(2);

  if (args.includes("--help") || args.includes("-h")) {
    process.stdout.write(HELP_TEXT);
    process.exit(0);
  }

  let config: CliConfig;
  try {
    config = parseArgs(args, process.env);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(`error: ${msg}\n\n`);
    process.stderr.write(HELP_TEXT);
    process.exit(2);
  }

  const policy = buildPolicy(config);
  const bridges: OpenclawBridge[] = [];

  // Install SIGINT/SIGTERM handlers once, not per-bridge, so double
  // Ctrl-C still bails out quickly.
  let shuttingDown = false;
  const shutdown = (signal: string): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    process.stderr.write(
      `\nreceived ${signal}, closing ${bridges.length} bridge(s)\n`,
    );
    for (const b of bridges) {
      try {
        b.close();
      } catch (err: unknown) {
        const m = err instanceof Error ? err.message : String(err);
        process.stderr.write(`close error: ${m}\n`);
      }
    }
    // Give the sockets a brief moment to flush their close frames.
    setTimeout(() => process.exit(0), 100);
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));

  // Build every bridge first so a failure at --join-code N doesn't
  // leave 1..N-1 dangling. Each bridge logs through its own prefix.
  for (const joinCode of config.joinCodes) {
    const bridge = new OpenclawBridge({
      url: config.url,
      joinCode,
      authToken: config.authToken,
      policy,
      bridgeVersion: config.bridgeVersion,
      responseDelayMs: config.responseDelayMs,
      log: (m) => process.stderr.write(`[${joinCode}] ${m}\n`),
    });
    bridges.push(bridge);
  }

  // Connect all bridges in parallel. The server binds seats in order
  // of hello arrival; for the 9-seat demo spec any join order is
  // legal because the seats are symmetric slots in the spec.
  const bindings = await Promise.allSettled(
    bridges.map((b) => b.connect()),
  );

  let connectFailures = 0;
  for (let i = 0; i < bindings.length; i += 1) {
    const outcome = bindings[i];
    const code = config.joinCodes[i];
    if (outcome === undefined || code === undefined) continue;
    if (outcome.status === "fulfilled") {
      process.stderr.write(
        `[${code}] bound matchId=${outcome.value.matchId} seat=${outcome.value.seat}\n`,
      );
    } else {
      connectFailures += 1;
      const reason =
        outcome.reason instanceof Error
          ? outcome.reason.message
          : String(outcome.reason);
      process.stderr.write(`[${code}] failed to connect: ${reason}\n`);
    }
  }

  if (connectFailures === bindings.length) {
    process.stderr.write("all bridges failed to connect, exiting\n");
    process.exit(1);
  }

  // Wait for every bridge to reach match end (or socket close).
  // `waitForMatchEnd` already resolves on clean close, so we get a
  // full drain without needing additional synchronization.
  await Promise.all(bridges.map((b) => b.waitForMatchEnd()));

  process.stderr.write("all bridges reached match end, shutting down\n");
  for (const b of bridges) {
    b.close();
  }
}

// ---------------------------------------------------------------------------
// Arg / env parsing
// ---------------------------------------------------------------------------

function parseArgs(
  argv: readonly string[],
  env: NodeJS.ProcessEnv,
): CliConfig {
  const joinCodes: string[] = [];
  let url: string | undefined = env["BRIDGE_URL"];
  let authToken: string | undefined = env["BRIDGE_AUTH_TOKEN"];
  let openclawEndpoint: string | undefined = env["OPENCLAW_ENDPOINT"];
  let openclawModel: string | undefined = env["OPENCLAW_MODEL"];
  let openclawApiKey: string | undefined = env["OPENCLAW_API_KEY"];
  let fakeFlag = false;
  let seed = 1;
  let responseDelayMs = 0;
  let bridgeVersion = "openclaw-bridge-1";

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    switch (token) {
      case "--url":
        url = requireValue(argv, i, "--url");
        i += 1;
        break;
      case "--auth-token":
        authToken = requireValue(argv, i, "--auth-token");
        i += 1;
        break;
      case "--join-code":
        joinCodes.push(requireValue(argv, i, "--join-code"));
        i += 1;
        break;
      case "--fake":
        fakeFlag = true;
        break;
      case "--openclaw-endpoint":
        openclawEndpoint = requireValue(argv, i, "--openclaw-endpoint");
        i += 1;
        break;
      case "--openclaw-model":
        openclawModel = requireValue(argv, i, "--openclaw-model");
        i += 1;
        break;
      case "--openclaw-api-key":
        openclawApiKey = requireValue(argv, i, "--openclaw-api-key");
        i += 1;
        break;
      case "--seed":
        seed = parseIntStrict(requireValue(argv, i, "--seed"), "--seed");
        i += 1;
        break;
      case "--response-delay-ms":
        responseDelayMs = parseIntStrict(
          requireValue(argv, i, "--response-delay-ms"),
          "--response-delay-ms",
        );
        i += 1;
        break;
      case "--bridge-version":
        bridgeVersion = requireValue(argv, i, "--bridge-version");
        i += 1;
        break;
      default:
        throw new Error(`unknown argument: ${token}`);
    }
  }

  if (url === undefined) {
    throw new Error("--url (or BRIDGE_URL) is required");
  }
  if (authToken === undefined) {
    throw new Error("--auth-token (or BRIDGE_AUTH_TOKEN) is required");
  }
  if (authToken.length < 16) {
    throw new Error("--auth-token must be at least 16 characters");
  }
  if (joinCodes.length === 0) {
    throw new Error("at least one --join-code is required");
  }

  let mode: CliMode;
  if (fakeFlag) {
    if (openclawEndpoint !== undefined) {
      throw new Error(
        "choose either --fake or --openclaw-endpoint, not both",
      );
    }
    mode = { kind: "fake" };
  } else if (openclawEndpoint !== undefined) {
    if (openclawModel === undefined) {
      throw new Error(
        "--openclaw-model (or OPENCLAW_MODEL) is required when --openclaw-endpoint is set",
      );
    }
    mode = {
      kind: "openclaw",
      endpoint: openclawEndpoint,
      model: openclawModel,
      ...(openclawApiKey !== undefined ? { apiKey: openclawApiKey } : {}),
    };
  } else {
    throw new Error("must pass either --fake or --openclaw-endpoint");
  }

  return {
    url,
    authToken,
    joinCodes,
    mode,
    seed,
    responseDelayMs,
    bridgeVersion,
  };
}

function requireValue(
  argv: readonly string[],
  i: number,
  name: string,
): string {
  const next = argv[i + 1];
  if (next === undefined || next.startsWith("--")) {
    throw new Error(`${name} requires a value`);
  }
  return next;
}

function parseIntStrict(raw: string, name: string): number {
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n) || String(n) !== raw) {
    throw new Error(`${name} must be an integer, got: ${raw}`);
  }
  return n;
}

// ---------------------------------------------------------------------------
// Policy construction
// ---------------------------------------------------------------------------

function buildPolicy(config: CliConfig): BridgePolicy {
  const fallbackSeed = config.seed;
  if (config.mode.kind === "fake") {
    return createFakePolicy({ seed: fallbackSeed });
  }
  return createOpenclawPolicy({
    endpoint: config.mode.endpoint,
    model: config.mode.model,
    ...(config.mode.apiKey !== undefined ? { apiKey: config.mode.apiKey } : {}),
    fallbackPolicy: createFakePolicy({ seed: fallbackSeed }),
    log: (m) => process.stderr.write(`[openclaw-policy] ${m}\n`),
  });
}
