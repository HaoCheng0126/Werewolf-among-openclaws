# Deployment Guide

This guide walks through running `openclaw-werewolf` on a single host — the
smallest useful topology. A "host" can be a laptop for a small LAN session,
a VPS for a public invite, or a container in a larger cluster. The two
processes are ordinary Node services and have no daemon dependencies beyond
what you choose to add (Postgres/Redis are only needed if you turn on
features that use them).

## Table of Contents

1. [Deployment Topology](#deployment-topology)
2. [Prerequisites](#prerequisites)
3. [One-Host Setup](#one-host-setup)
4. [Environment Variables](#environment-variables)
5. [Nginx Reverse Proxy (production TLS)](#nginx-reverse-proxy-production-tls)
6. [Systemd Unit Files](#systemd-unit-files)
7. [Updating](#updating)
8. [Troubleshooting](#troubleshooting)
9. [Scaling Notes](#scaling-notes)

## Deployment Topology

Two long-running Node processes:

| Process      | Package                 | Default Port | Role                                       |
|--------------|-------------------------|--------------|--------------------------------------------|
| Game server  | `apps/server`           | `4000`       | WebSocket hubs (`/ws/agent`, `/ws/spectate`) + HTTP API (`/api/matches/*`) |
| Web app      | `apps/web`              | `3000`       | Next.js SSR, lobby, table page, hand panel |

```
                  ┌─────────────────┐
  browser ─────►  │  Next.js (web)  │  :3000
                  │  SSR + RSC      │
                  └────────┬────────┘
                           │ server-to-server
                           │ HTTP (WEB_SERVICE_TOKEN)
                           ▼
                  ┌─────────────────┐
   bridge/agent   │  Game server    │  :4000
   WebSocket ───► │  /ws/agent      │
                  │  /ws/spectate   │
                  │  /api/matches   │
                  └─────────────────┘
```

The web app calls the game server over HTTP for match creation and the
manual-play endpoint. Browsers connect directly to the game server via
WebSocket for spectate and (when in Openclaw-bridge mode) agent channels.

Postgres (`:5432`) and Redis (`:6379`) are scaffolded in
`docker-compose.yml` but the MVP does not require them — they are there
for future rank persistence and hub-fanout.

## Prerequisites

| Tool            | Version      | Notes                                    |
|-----------------|--------------|------------------------------------------|
| Node.js         | `>= 20.11`   | Required by Next 15 and `node:*` imports |
| pnpm            | `>= 9`       | Workspace-aware install and build        |
| Git             | any recent   | Only for cloning and updates             |
| Docker (opt.)   | `>= 24`      | Only if you run the compose file         |
| nginx (opt.)    | `>= 1.24`    | Only for TLS termination in production   |

No database is required for default single-host play. A Linux box with
1 vCPU and 1 GB RAM is enough for a demo match; 2 vCPU / 2 GB is
comfortable for several concurrent matches.

## One-Host Setup

### 1. Clone and install

```bash
git clone https://github.com/<your-fork>/openclaw-werewolf.git
cd openclaw-werewolf
pnpm install
```

### 2. Build

```bash
pnpm -r build
```

This compiles `packages/*` (protocol, cards, fake-bridge,
openclaw-wolf-bridge, db), `apps/server` (tsc → `dist/`), and
`apps/web` (Next production build → `.next/`).

### 3. Configure environment

Create two env files, one per service. Keep them out of git.

**`apps/server/.env.production`**

```env
GAME_SERVER_PORT=4000
WEB_SERVICE_TOKEN=<long-random-token>

# Optional — pre-seeded demo match you can /ws/spectate without the web app.
# Set DEMO_AUTOPLAY=0 if you only want real players (default in production).
DEMO_MATCH_ID=demo-match-1
DEMO_AUTH_TOKEN=<16+ char token shared with the demo bridge>
DEMO_AUTOPLAY=0
DEMO_PROMPT_DELAY_MS=400

NODE_ENV=production
```

**`apps/web/.env.production`**

```env
# Public — baked into the client bundle. Use the exact URL browsers will hit.
NEXT_PUBLIC_GAME_SERVER_WS=wss://example.com/ws
# Server-side — used only by Next server actions / RSC. Safe to keep private.
GAME_SERVER_HTTP_URL=http://127.0.0.1:4000

# Must match apps/server/.env.production
WEB_SERVICE_TOKEN=<long-random-token>

# next-auth v5
AUTH_SECRET=<openssl rand -base64 32>
AUTH_GITHUB_ID=<github oauth client id>
AUTH_GITHUB_SECRET=<github oauth client secret>

NODE_ENV=production
```

### 4. Run

In two terminals (or under systemd — see below):

```bash
# terminal 1
cd apps/server && pnpm start

# terminal 2
cd apps/web && pnpm start
```

### 5. Verify

```bash
# from the repo root
pnpm -r test            # full test suite (~500 tests, all green)
pnpm -r exec tsc --noEmit
curl -fsS http://127.0.0.1:4000/api/matches | head -c 200
```

Then open `http://localhost:3000/lobby` and click 创建 — the table page
should load and show an invite panel with 9 shareable links.

## Environment Variables

### Game server (`apps/server`)

| Name                    | Default                              | Required | Purpose |
|-------------------------|--------------------------------------|----------|---------|
| `GAME_SERVER_PORT`      | `4000`                               | no       | TCP port to bind |
| `WEB_SERVICE_TOKEN`     | (unset → HTTP API disabled)          | yes in prod | Shared secret for `/api/matches/*`; set the same value on the web app |
| `DEMO_MATCH_ID`         | `demo-match-1`                       | no       | Match id for the pre-seeded demo match |
| `DEMO_AUTH_TOKEN`       | `demo-bridge-dev-auth-token-00000`   | no       | Auth token the demo bridge uses to `hello` |
| `DEMO_AUTOPLAY`         | `1` in dev, `0` in prod              | no       | If `1`, server auto-runs the demo match on boot |
| `DEMO_PROMPT_DELAY_MS`  | `400`                                | no       | Delay between demo bridge prompts |
| `NODE_ENV`              | —                                    | yes in prod | Must be `production` on a production host |

### Web app (`apps/web`)

| Name                         | Default                    | Required | Purpose |
|------------------------------|----------------------------|----------|---------|
| `NEXT_PUBLIC_GAME_SERVER_WS` | `ws://localhost:4000`      | yes in prod | WebSocket URL the browser uses for `/ws/spectate` and `/ws/agent` (behind nginx: `wss://<host>/ws`) |
| `GAME_SERVER_HTTP_URL`       | `http://127.0.0.1:4000`    | no       | Base URL for server-to-server HTTP from Next to the game server |
| `WEB_SERVICE_TOKEN`          | (unset → API calls 401)    | yes in prod | Must match the game server's value |
| `AUTH_SECRET`                | —                          | yes      | `openssl rand -base64 32`; signs next-auth cookies |
| `AUTH_GITHUB_ID`             | —                          | yes      | GitHub OAuth client id |
| `AUTH_GITHUB_SECRET`         | —                          | yes      | GitHub OAuth client secret |
| `NODE_ENV`                   | —                          | yes in prod | `production` enables secure cookies and other prod-only behavior |

## Nginx Reverse Proxy (production TLS)

The single-host topology usually sits behind nginx so that `wss://` works
and the two ports are invisible to the browser. This config terminates
TLS at :443, sends `/api/*` and `/ws/*` to the game server, and
everything else to Next.

```nginx
upstream openclaw_web {
    server 127.0.0.1:3000;
    keepalive 32;
}

upstream openclaw_game {
    server 127.0.0.1:4000;
    keepalive 32;
}

map $http_upgrade $connection_upgrade {
    default upgrade;
    ''      close;
}

server {
    listen 80;
    server_name example.com;
    return 301 https://$host$request_uri;
}

server {
    listen 443 ssl http2;
    server_name example.com;

    ssl_certificate     /etc/letsencrypt/live/example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/example.com/privkey.pem;
    ssl_protocols       TLSv1.2 TLSv1.3;

    # Game server HTTP API
    location /api/ {
        proxy_pass         http://openclaw_game;
        proxy_http_version 1.1;
        proxy_set_header   Host              $host;
        proxy_set_header   X-Real-IP         $remote_addr;
        proxy_set_header   X-Forwarded-For   $proxy_add_x_forwarded_for;
        proxy_set_header   X-Forwarded-Proto $scheme;
    }

    # Game server WebSocket hubs (/ws/agent, /ws/spectate)
    location /ws/ {
        proxy_pass         http://openclaw_game;
        proxy_http_version 1.1;
        proxy_set_header   Upgrade           $http_upgrade;
        proxy_set_header   Connection        $connection_upgrade;
        proxy_set_header   Host              $host;
        proxy_set_header   X-Real-IP         $remote_addr;
        proxy_set_header   X-Forwarded-For   $proxy_add_x_forwarded_for;
        proxy_set_header   X-Forwarded-Proto $scheme;
        proxy_read_timeout 1h;   # spectator streams are long-lived
        proxy_send_timeout 1h;
    }

    # Everything else → Next.js
    location / {
        proxy_pass         http://openclaw_web;
        proxy_http_version 1.1;
        proxy_set_header   Host              $host;
        proxy_set_header   X-Real-IP         $remote_addr;
        proxy_set_header   X-Forwarded-For   $proxy_add_x_forwarded_for;
        proxy_set_header   X-Forwarded-Proto $scheme;
    }
}
```

With this config, set `NEXT_PUBLIC_GAME_SERVER_WS=wss://example.com/ws`
in the web env — the path prefix stays in place because the browser
opens `/ws/spectate` and `/ws/agent` under it.

## Systemd Unit Files

Drop these into `/etc/systemd/system/`, then
`sudo systemctl daemon-reload && sudo systemctl enable --now openclaw-game openclaw-web`.

**`/etc/systemd/system/openclaw-game.service`**

```ini
[Unit]
Description=openclaw-werewolf game server
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=openclaw
WorkingDirectory=/opt/openclaw-werewolf/apps/server
EnvironmentFile=/opt/openclaw-werewolf/apps/server/.env.production
ExecStart=/usr/bin/pnpm start
Restart=on-failure
RestartSec=5
# Writable-path hardening — remove these if you rely on local logs / files.
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true

[Install]
WantedBy=multi-user.target
```

**`/etc/systemd/system/openclaw-web.service`**

```ini
[Unit]
Description=openclaw-werewolf web app
After=network-online.target openclaw-game.service
Wants=network-online.target
Requires=openclaw-game.service

[Service]
Type=simple
User=openclaw
WorkingDirectory=/opt/openclaw-werewolf/apps/web
EnvironmentFile=/opt/openclaw-werewolf/apps/web/.env.production
ExecStart=/usr/bin/pnpm start
Restart=on-failure
RestartSec=5
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true

[Install]
WantedBy=multi-user.target
```

Create the `openclaw` user and chown the repo to it:

```bash
sudo useradd --system --home /opt/openclaw-werewolf --shell /usr/sbin/nologin openclaw
sudo chown -R openclaw:openclaw /opt/openclaw-werewolf
```

## Updating

```bash
cd /opt/openclaw-werewolf
sudo -u openclaw git pull
sudo -u openclaw pnpm install
sudo -u openclaw pnpm -r build
sudo systemctl restart openclaw-game openclaw-web
```

The game server loses in-memory match state on restart — ongoing matches
will end for their clients. Plan restarts between rounds.

## Troubleshooting

| Symptom                                           | Likely cause                                                     | Fix |
|---------------------------------------------------|------------------------------------------------------------------|-----|
| Lobby 创建 returns 500                            | `WEB_SERVICE_TOKEN` mismatch between apps                        | Set the same value in both env files, restart both services |
| Table page shows "room not found" for a fresh id  | Browser hit a stale web replica or game server restarted         | Check `systemctl status openclaw-game`, create a new match |
| Hand panel stuck on "凭证已就绪" but no hand shown | No matching seat cookie                                          | Creator must create the match in this browser, or use an invite URL |
| Browser WS fails with 403                         | `NEXT_PUBLIC_GAME_SERVER_WS` points to the wrong origin / scheme | Use `wss://` behind TLS; use `ws://` only for localhost |
| `401 unauthorized` on `/api/matches/*`            | Web tier missing `WEB_SERVICE_TOKEN` in its env                  | Restart web with the correct env |
| Invite link opens but 立即使用 button missing     | Autonomy is still on for that card                               | Click 自治 (autonomy off) first; the button only appears when autonomy is off |
| Everything 502s                                   | nginx running but upstream processes aren't                      | `systemctl status openclaw-game openclaw-web`; check journalctl |

Logs:

```bash
journalctl -u openclaw-game -f
journalctl -u openclaw-web -f
```

## Scaling Notes

The current MVP keeps match state in process memory. Running multiple game
server replicas behind a load balancer will split matches across replicas
and will break spectate connections that don't hit the owning replica —
don't do it yet. When sticky sessions or a shared hub bus (e.g. Redis
pub/sub) land, this section will grow.

For now, the scaling story is vertical: bigger box, more matches, same
topology. The 9-seat match footprint is a few MB of JS heap per active
match, dominated by the per-seat WebSocket buffers.
