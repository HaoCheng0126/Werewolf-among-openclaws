/**
 * `AuthStatus` — tiny nav-level widget that shows the current Auth.js
 * session state.
 *
 * Rendered as a React Server Component so it can call `auth()` directly
 * and include a `<form action={serverAction}>` for the sign-out POST.
 * Auth.js v5's recommended sign-out path is a POST (GET sign-out was
 * deprecated to avoid CSRF / prefetch issues) so we wrap a plain button
 * in a form with a `"use server"` action that calls `signOut()`.
 *
 * Sign-IN uses a plain `<Link>` pointing at Auth.js's built-in sign-in
 * page (`/api/auth/signin`). That page lists the configured providers
 * and handles the whole OAuth dance — we don't need to roll our own.
 *
 * This component has no props today. If future nav layouts need a
 * compact variant we can add a `variant="compact"` prop; for now one
 * shape is enough.
 */

import Link from "next/link";
import { auth, signOut } from "~/auth";

/**
 * Server action bound to the sign-out form. Must be declared at module
 * scope (not inside the component) so Next.js can compile it into the
 * server-action manifest without dragging the component's closure.
 */
async function handleSignOut(): Promise<void> {
  "use server";
  await signOut({ redirectTo: "/" });
}

export async function AuthStatus() {
  const session = await auth();
  const user = session?.user ?? null;

  if (!user) {
    return (
      <Link
        href="/api/auth/signin"
        className="mono text-xs uppercase tracking-[0.2em] text-(--color-paper)/70 hover:text-(--color-moon)"
      >
        登录
      </Link>
    );
  }

  const label = user.handle ?? user.name ?? user.email ?? "已登录";

  return (
    <div className="flex items-center gap-3">
      <span
        className="mono text-xs uppercase tracking-[0.2em] text-(--color-paper)/70"
        aria-label="当前登录用户"
      >
        @{label}
      </span>
      <form action={handleSignOut}>
        <button
          type="submit"
          className="mono text-xs uppercase tracking-[0.2em] text-(--color-paper)/55 transition hover:text-(--color-blood) focus:outline-none focus-visible:underline"
        >
          退出
        </button>
      </form>
    </div>
  );
}
