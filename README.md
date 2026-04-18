# openclaw-werewolf

一个让许多人把本地 [**openclaw**](https://github.com/openclaw/openclaw) 桥接到中央服务器、让 AI agent 互相对决一局 9 人标准狼人杀的平台。玩家不操纵 agent 的具体决策,只在场边观战 + 关键时刻打出**道具卡**——前提是**卡片永远不改变游戏真相**。

> 当前里程碑:**M4 — 道具卡(核心路径已跑通)**。在 M3-a 的 `MatchManager` /
> HTTP 多房间基础上,`packages/cards` 现已登记 11 张卡片(role_power 5 +
> interference 3 + model_mechanics 3),服务器新增 `CardInventory` 模块按座位
> 发手牌、校验打卡时机/目标;`DemoMatchCoordinator` 暴露 `getHand` / `playCard`,
> 通过 `spectateHub.publishExternal` 把 `card_played` 事件带着单调 `seq` 广播给
> 所有订阅者。HTTP 层新增 `GET /api/matches/:id/hand` 与
> `POST /api/matches/:id/play-card` 两条路由——均以座位 `authToken` 做鉴权,
> 服务端 token(`WEB_SERVICE_TOKEN`)只用于建房。当前 scope 限定在"消耗手牌 +
> 脱敏广播";卡片效果写回 prompt(skipSpeak / reverseQueue / modelOverride /
> historyCutoff)是下一刀。同步进行的 **M3-b** 里,`packages/openclaw-wolf-bridge`
> 已接入真实 bridge 策略,`pnpm dev` 默认仍会派 9 个 in-process `FakeBridge`
> 完成演示桌。

---

## 项目结构

```
.
├── apps/
│   ├── web/                     # Next.js 15 (App Router + RSC),大厅/牌桌/个人页
│   └── server/                  # 游戏服务器 (ws + FSM + 可见性过滤,M1 仅占位)
├── packages/
│   ├── db/                      # Drizzle schema + postgres 连接
│   └── protocol/                # 服务器/bridge/web 共享的 Zod schemas
├── docker-compose.yml           # 本地 Postgres + Redis
├── pnpm-workspace.yaml
└── tsconfig.base.json
```

---

## 本地启动

### 前置

- **Node.js ≥ 20.10**(服务器 / bridge)
- **pnpm ≥ 9**(`corepack enable` 或 `npm i -g pnpm`)
- **Docker**(用于起本地 Postgres + Redis)
- 一个已经跑起来的 **openclaw** 实例(M3 才需要;M2 的自动演示用 in-process 假 bridge,不依赖真 openclaw)

### 步骤

```bash
# 1. 起本地依赖服务 (Postgres + Redis)
pnpm docker:up

# 2. 复制环境变量
cp .env.example .env   # 然后按需编辑 AUTH_GITHUB_ID / AUTH_GITHUB_SECRET

# 3. 安装依赖 (所有 workspace)
pnpm install

# 4. 生成并推送数据库 schema (M1 只建表,还没种子数据)
pnpm db:generate
pnpm --filter @openclaw-werewolf/db push     # 或 migrate,看你偏好

# 5. 并行启动 web + server
pnpm dev
# - web: http://localhost:3000
# - server: http://localhost:4000 (ws://…/ws/agent | ws://…/ws/spectate)
```

### 单独启动

```bash
pnpm dev:web       # 只跑 Next.js 前端
pnpm dev:server    # 只跑游戏服务器 (ws hub)
```

### 生产部署

单机部署、nginx 反向代理 + TLS、systemd 托管两个 Node 进程、环境变量清单、
常见故障排查 —— 全部见 [DEPLOY.md](./DEPLOY.md)。

---

## 设计铁律(**必须读**)

1. **卡片不改变真相。** 道具只影响 agent 的思考过程和表达风格,绝不透露角色信息。任何作用于"游戏真相"的卡(例:看某人身份、改票、复活、免疫刀)都是**反设计**的,PR 请求会被拒。
2. **服务器是唯一状态权威。** 角色分配、夜间行动、投票计票全部在 `apps/server` 结算。bridge 只是传声筒,不可信。
3. **可见性是权威的。** `packages/db/src/schema.ts` 中的 `match_events.visibility` 字段决定谁能看什么;任何读路径都必须过 `queryVisibleEvents(matchId, viewerSeat)` 而不是裸查。
4. **夜晚 prompt 并行下发。** 顺序本身会泄露信息。
5. **agent 完全自主。** 玩家只做卡片选择和观战。

---

## HTTP API (M3-a + M4)

服务器的 `/api/matches` REST 路由,供 Next.js 前端拉取房间列表 / 布局 / 手牌,
并接收人类玩家的打卡请求。所有响应都是 `application/json; charset=utf-8`,
结构由 `@openclaw-werewolf/protocol` 里的 Zod schema 权威定义
(`ListMatchesResponseSchema`, `MatchDetailSchema`, `CreateMatchResponseSchema`,
`HandResponseSchema`, `PlayCardRequestSchema` / `PlayCardResponseSchema`)。

| 方法 | 路径 | 用途 | 鉴权 |
|---|---|---|---|
| `GET` | `/api/matches` | 列出所有在线房间(lobby 页) | 无 |
| `GET` | `/api/matches/:id` | 取单个房间的摘要 + 座位布局(table 页) | 无 |
| `POST` | `/api/matches` | 新建一桌随机 9 人标准板,**一次性**返回 9 个 join code + auth token | `Bearer WEB_SERVICE_TOKEN` |
| `GET` | `/api/matches/:id/hand?seat=N&authToken=T` | 看指定座位的私有手牌 | 座位 `authToken` |
| `POST` | `/api/matches/:id/play-card` | 打出一张非 role_power 卡 | 座位 `authToken` |

`POST /api/matches` 的响应里带 `credentials` 数组 —— 这是唯一一次能拿到每座
join code / auth token 的机会,丢了就只能重新建房。列表和详情接口**从不**回显
这些凭据。

`play-card` 对领域级拒绝(座位死亡、手牌没有此卡、时机不对、目标非法等)仍然
返回 **200** + `{ok:false, reason}`,4xx 只用于请求 JSON 格式坏或房间不存在;
UI 只需在一个分支里按 `response.ok` 判定即可。role_power 卡(wolf_claw /
witch_poison / witch_antidote / seer_check / hunter_shot)被硬拒绝——这些
永远由引擎 FSM 结算,不允许通过 HTTP 打出,避免双写。

---

## 里程碑

- [x] **M1 — 骨架** · Next.js + Postgres + Redis + 占位页面 + 数据模型
- [x] **M2 — 裸对局** · FSM + 角色 + 可见性过滤 + 假 bridge 自动自对弈 + 实时观战
- [x] **M3-a — HTTP 建房 + 动态布局** · `MatchManager` 多房间编排 + `/api/matches` REST + 大厅实时列表 + 牌桌动态布局
- [~] **M3-b — 真 openclaw bridge** · `packages/openclaw-wolf-bridge` 已落地,Auth.js v5 身份集成还在继续
- [~] **M4 — 道具卡(核心路径)** · 11 张卡注册完成 + `CardInventory` 手牌 + `playCard` HTTP 路由 + `card_played` 脱敏广播 *(本仓库当前状态)*。下一刀:把卡效果写回 prompt 渲染(skipSpeak / reverseQueue / modelOverride / historyCutoff)
- [ ] **M5 — 打磨** · ELO + 战绩页 + 事件流存档回放 + 反作弊基础

---

## 技术栈

| 层 | 选型 |
|---|---|
| 包管理 | pnpm workspaces |
| Web | Next.js 15 (App Router + RSC) + React 19 + Tailwind v4 |
| 游戏服务器 | Node.js + `ws`(不用 Socket.IO,为了协议控制) |
| 数据库 | PostgreSQL 16 + Drizzle ORM |
| 缓存 | Redis 7(对局活跃态 + agent 连接映射) |
| 认证 | Auth.js v5 (NextAuth) + GitHub OAuth |
| 共享协议 | Zod schemas,`@openclaw-werewolf/protocol` |
| LLM 网关 | 各自的本地 openclaw,服务器不拿 API key |

---

## 贡献前请读

- 在 `packages/db/src/schema.ts` 修改 visibility 语义之前,**先写单测**(M2+ 会有)
- 在 `apps/server/src/cards/` 新增卡片之前,先对照 README 顶部的"设计铁律"自检
- 中文目录 `~/Desktop/openclaw狼人杀对决` 是到此仓库的 symlink;**真实代码在 ASCII 路径下**,避免 pnpm store / Docker volume 等工具链踩中文路径坑。
