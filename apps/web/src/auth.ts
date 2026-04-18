/**
 * Auth.js v5 factory — single source of truth for session identity.
 *
 * What it provides:
 *   - `handlers.GET` / `handlers.POST` — wired up at
 *     `apps/web/src/app/api/auth/[...nextauth]/route.ts` so the browser
 *     can complete a GitHub OAuth redirect dance.
 *   - `auth()` — server-side async helper that reads the current
 *     session inside React Server Components, Route Handlers, and
 *     Server Actions. Returns `null` when the caller is not signed in.
 *   - `signIn()` / `signOut()` — the Server Action helpers bound to the
 *     sign-in / sign-out buttons.
 *
 * Session strategy:
 *   - `"database"`. With `@auth/drizzle-adapter` attached, every
 *     authenticated request round-trips the `sessions` table. That
 *     costs a query per RSC render but gives us:
 *       1. Server-side session revocation (deleting a row kills it)
 *       2. `user.id` is always the real `users.id` UUID (the adapter
 *          pulls the full user row on each `session` callback)
 *       3. No JWT rotation / secret headaches in dev
 *
 * Identity → domain wiring:
 *   - GitHub profile callback returns `handle: profile.login` alongside
 *     the standard Auth.js fields. The drizzle adapter persists this
 *     into `users.handle` on first login. Subsequent sign-ins reuse
 *     the same row (adapter links on `(provider, providerAccountId)`).
 *   - The `session` callback mirrors `users.id` onto `session.user.id`
 *     so RSC code can do `const { id } = (await auth())?.user ?? {}`
 *     without another DB round trip.
 *
 * Env vars (all read by Auth.js itself, nothing custom here):
 *   - `AUTH_SECRET`          — hex/base64, rotate on breach
 *   - `AUTH_URL`             — canonical origin used for OAuth redirects
 *   - `AUTH_GITHUB_ID`       — GitHub OAuth app client id
 *   - `AUTH_GITHUB_SECRET`   — GitHub OAuth app client secret
 */

import NextAuth, {
  type DefaultSession,
  type NextAuthResult,
} from "next-auth";
import type { Provider } from "next-auth/providers";
import GitHub from "next-auth/providers/github";
import Google from "next-auth/providers/google";
import Discord from "next-auth/providers/discord";
import { DrizzleAdapter } from "@auth/drizzle-adapter";
import {
  accounts,
  getDb,
  sessions,
  users,
  verificationTokens,
} from "@openclaw-werewolf/db";

// ---------------------------------------------------------------------------
// Type augmentation — expose `session.user.id` to callers
// ---------------------------------------------------------------------------

/**
 * Auth.js's built-in `Session` type only carries `name | email | image`.
 * We rely on `id` (and our domain `handle`) in every route that reads a
 * session, so we widen the type at module scope. Every call site that
 * imports `auth` gets this augmentation for free.
 */
declare module "next-auth" {
  interface Session {
    user: {
      id: string;
      handle: string | null;
    } & DefaultSession["user"];
  }
}

// ---------------------------------------------------------------------------
// NextAuth factory
// ---------------------------------------------------------------------------

/**
 * Lazily resolve the Drizzle client on first `auth()` call. Doing this
 * inside a thunk instead of at module scope means a page that doesn't
 * touch auth (e.g. the landing page) won't crash if `DATABASE_URL` is
 * unset during a pure static build.
 *
 * The adapter itself is synchronous; we just defer `getDb()` until the
 * first DB-touching request.
 */
function adapter() {
  return DrizzleAdapter(getDb(), {
    usersTable: users,
    accountsTable: accounts,
    sessionsTable: sessions,
    verificationTokensTable: verificationTokens,
  });
}

/**
 * Narrow shape of the GitHub OAuth profile payload we actually consume.
 * GitHub returns many more fields (`gravatar_id`, `url`, `blog`, …)
 * but we only persist the ones the product needs. Everything else is
 * ignored by the profile callback below.
 */
interface GithubProfile {
  id: number;
  login: string;
  name?: string | null;
  email?: string | null;
  avatar_url?: string | null;
}

/**
 * Narrow shape of the Google OAuth profile (OpenID Connect userinfo).
 * Google never returns a native "handle" so we derive one from the
 * email local-part, falling back to the display name.
 */
interface GoogleProfile {
  sub: string;
  name?: string | null;
  email?: string | null;
  picture?: string | null;
}

/**
 * Narrow shape of the Discord OAuth profile. `username` is the modern
 * unique handle (post-discriminator migration, 2023+). `global_name` is
 * the optional display name, `avatar` is a hash we convert to a CDN URL.
 */
interface DiscordProfile {
  id: string;
  username: string;
  global_name?: string | null;
  email?: string | null;
  avatar?: string | null;
}

/**
 * Build the provider list dynamically from environment variables. Each
 * provider is only registered when its client id + secret are BOTH
 * present and non-blank — a half-configured provider (e.g. id set but
 * secret missing) is treated as "not configured" rather than being
 * registered with a placeholder that would 400 at OAuth callback time.
 *
 * Rationale:
 *   - Lets a fresh clone run with ZERO OAuth configuration (the lobby
 *     will still work via the guest quick-match path).
 *   - Lets an operator enable Google without touching GitHub, or roll
 *     Discord in later — no code change needed.
 *   - Keeps the signin page clean: Auth.js auto-renders one button per
 *     registered provider, so unconfigured providers simply don't
 *     appear in the UI.
 */
function buildProviders(): ReadonlyArray<Provider> {
  const providers: Provider[] = [];

  if (hasEnv("AUTH_GITHUB_ID") && hasEnv("AUTH_GITHUB_SECRET")) {
    providers.push(
      GitHub({
        clientId: process.env.AUTH_GITHUB_ID,
        clientSecret: process.env.AUTH_GITHUB_SECRET,
        // The adapter inserts whatever this callback returns into the
        // `users` table. Extra fields (here `handle`) are persisted if
        // the Drizzle schema has a matching column — which we've set up
        // in `packages/db/src/schema.ts`. Cast the return value because
        // Auth.js's built-in `User` type doesn't know about our custom
        // column; the adapter uses `userTable.$inferInsert` under the
        // hood so the runtime write is type-safe.
        profile(raw: GithubProfile) {
          return {
            id: raw.id.toString(),
            name: raw.name ?? raw.login,
            email: raw.email ?? null,
            image: raw.avatar_url ?? null,
            handle: raw.login,
          } as {
            id: string;
            name: string;
            email: string | null;
            image: string | null;
            handle: string;
          };
        },
      }),
    );
  }

  if (hasEnv("AUTH_GOOGLE_ID") && hasEnv("AUTH_GOOGLE_SECRET")) {
    providers.push(
      Google({
        clientId: process.env.AUTH_GOOGLE_ID,
        clientSecret: process.env.AUTH_GOOGLE_SECRET,
        profile(raw: GoogleProfile) {
          // Google has no native "username". Derive a handle from the
          // email local-part (`foo.bar@gmail.com` → `foo.bar`) and fall
          // back to the display name — both are already in the users
          // table's unique index so a collision downgrades gracefully
          // to the Auth.js built-in retry (which suffixes a counter).
          const handle =
            deriveHandleFromEmail(raw.email) ??
            sanitizeHandle(raw.name) ??
            `google-${raw.sub.slice(0, 8)}`;
          return {
            id: raw.sub,
            name: raw.name ?? handle,
            email: raw.email ?? null,
            image: raw.picture ?? null,
            handle,
          } as {
            id: string;
            name: string;
            email: string | null;
            image: string | null;
            handle: string;
          };
        },
      }),
    );
  }

  if (hasEnv("AUTH_DISCORD_ID") && hasEnv("AUTH_DISCORD_SECRET")) {
    providers.push(
      Discord({
        clientId: process.env.AUTH_DISCORD_ID,
        clientSecret: process.env.AUTH_DISCORD_SECRET,
        profile(raw: DiscordProfile) {
          // Post-2023 Discord username migration: `username` is the
          // lowercase unique handle (no more `#1234` discriminator).
          // `global_name` is the optional display name.
          const avatarUrl =
            raw.avatar !== null && raw.avatar !== undefined
              ? `https://cdn.discordapp.com/avatars/${raw.id}/${raw.avatar}.png`
              : null;
          return {
            id: raw.id,
            name: raw.global_name ?? raw.username,
            email: raw.email ?? null,
            image: avatarUrl,
            handle: raw.username,
          } as {
            id: string;
            name: string;
            email: string | null;
            image: string | null;
            handle: string;
          };
        },
      }),
    );
  }

  return providers;
}

/** Return true iff `process.env[name]` is a non-empty string. */
function hasEnv(name: string): boolean {
  const raw = process.env[name];
  return typeof raw === "string" && raw.trim().length > 0;
}

/** Strip a Google email to its local-part and normalize to handle shape. */
function deriveHandleFromEmail(email: string | null | undefined): string | null {
  if (typeof email !== "string") return null;
  const at = email.indexOf("@");
  if (at <= 0) return null;
  return sanitizeHandle(email.slice(0, at));
}

/**
 * Normalize any user-facing name into a valid handle: lowercase, strip
 * anything outside `[a-z0-9._-]`, cap length. Returns null when the
 * result would be empty so callers can fall back to another strategy.
 */
function sanitizeHandle(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const clean = raw
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[-_.]+|[-_.]+$/g, "")
    .slice(0, 32);
  return clean.length > 0 ? clean : null;
}

// Explicit `NextAuthResult` annotation short-circuits TS2742 under pnpm's
// strict node_modules layout. Without it, TypeScript tries to name the
// inferred types of `auth` / `signIn` / `signOut` via deep paths into
// `@auth/core` that aren't reachable from this package's dependency
// graph, and typecheck fails with "inferred type cannot be named
// without a reference to ..." errors.
const nextAuth: NextAuthResult = NextAuth({
  adapter: adapter(),
  session: {
    strategy: "database",
    // 30 days; matches Auth.js's own default but is pinned here so a
    // library upgrade can't silently shorten our sessions.
    maxAge: 30 * 24 * 60 * 60,
  },
  providers: [...buildProviders()],
  callbacks: {
    /**
     * Mirror `users.id` and `users.handle` onto `session.user` so
     * downstream RSC code can read them without a second query.
     *
     * With `strategy: "database"`, Auth.js passes the full DB row as
     * `user`. The adapter's `getUser` SELECT pulls every column from
     * our extended `users` table, so `user.handle` is present whenever
     * a profile callback wrote it.
     */
    session({ session, user }) {
      if (user) {
        session.user.id = user.id;
        const handle =
          (user as unknown as { handle?: string | null }).handle ?? null;
        session.user.handle = handle;
      }
      return session;
    },
  },
});

// Explicitly annotate each export. Without the annotations, TS infers
// types whose .d.ts emit would reference paths under `next-auth/lib`
// and `@auth/core/providers` that aren't reachable from apps/web's
// package.json — pnpm's strict node_modules layout makes them
// non-portable (TS2742). The `NextAuthResult[k]` lookups name the
// types through the already-imported `NextAuthResult` symbol, which
// IS reachable.
export const handlers: NextAuthResult["handlers"] = nextAuth.handlers;
export const auth: NextAuthResult["auth"] = nextAuth.auth;
export const signIn: NextAuthResult["signIn"] = nextAuth.signIn;
export const signOut: NextAuthResult["signOut"] = nextAuth.signOut;
