/**
 * Catch-all Auth.js route handler.
 *
 * Every request under `/api/auth/*` — sign-in, sign-out, OAuth
 * callbacks (`/api/auth/callback/github`), CSRF tokens, session probes
 * — flows through this file. The handlers themselves are constructed
 * once in `apps/web/src/auth.ts`; we just re-export the pair Next.js's
 * App Router expects as `GET` and `POST`.
 *
 * This file intentionally contains no logic of its own. Everything
 * (session strategy, providers, callbacks, adapter) lives in `auth.ts`
 * so there is one place to change when auth config evolves.
 */

import { handlers } from "../../../../auth";

export const { GET, POST } = handlers;
