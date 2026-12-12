# Bhabhi Thulla Backend

Server-authoritative backend for the Bhabhi Thulla card game. The game rules
in [GAME_RULES.md](GAME_RULES.md) are the source of truth for behavior; this
file covers how to run the project and the API/socket contract for building
a client against it.

## Stack

- Node.js 24, TypeScript (strict), ESM
- Fastify (REST) + Socket.IO (realtime)
- PostgreSQL via Prisma 7 (driver adapter / `@prisma/adapter-pg`, no native
  query engine binary needed at runtime)
- Vitest for tests

## Prerequisites

- Node.js 24+
- A PostgreSQL 17 database - either:
  - **Docker**: `docker compose up -d postgres` (recommended if you have Docker), or
  - **Native install**: point `DATABASE_URL` at it in `.env` (see below)

## Setup

```bash
npm install                      # also runs `prisma generate` via postinstall
cp .env.example .env              # fill in JWT secrets and DATABASE_URL
npm run db:migrate                # applies migrations to your database
npm run dev                       # starts the server with live reload
```

`npm run db:ping` checks that `DATABASE_URL` is reachable, independent of
whether Postgres is Dockerized or native.

### Environment variables

| Variable | Purpose |
| --- | --- |
| `NODE_ENV` | `development` \| `test` \| `production` |
| `PORT` | HTTP port (default 3000) |
| `DATABASE_URL` | Postgres connection string |
| `JWT_ACCESS_SECRET` | Signs short-lived (15m) access tokens - 32+ chars, must differ from `JWT_REFRESH_SECRET` |
| `JWT_REFRESH_SECRET` | Signs long-lived (30d) refresh tokens - 32+ chars, must differ from `JWT_ACCESS_SECRET` |
| `FIREBASE_PROJECT_ID`, `FIREBASE_CLIENT_EMAIL`, `FIREBASE_PRIVATE_KEY` | Optional - from a Firebase service account key. Push notifications (see "Push notifications" below) are disabled, not fatal, if any are unset |
| `CLOUDINARY_CLOUD_NAME`, `CLOUDINARY_API_KEY`, `CLOUDINARY_API_SECRET` | Optional - from a Cloudinary dashboard. Enables custom avatar upload (`POST /me/avatar/upload`); preset avatars work without it |

## npm scripts

| Script | What it does |
| --- | --- |
| `npm run dev` | Runs the server with `tsx watch` |
| `npm run build` | Compiles TypeScript to `dist/` |
| `npm start` | Runs the compiled server from `dist/` |
| `npm test` | Runs the full test suite (needs a reachable Postgres) |
| `npm run lint` / `lint:fix` | ESLint |
| `npm run db:migrate` | `prisma migrate dev` |
| `npm run db:generate` | `prisma generate` (also runs automatically on `npm install`) |
| `npm run db:up` / `db:ping` | Start/check the Dockerized Postgres |

## Running with Docker

```bash
docker compose up --build
```

Brings up Postgres and the app together. The app reads `JWT_ACCESS_SECRET`
and `JWT_REFRESH_SECRET` from the host environment (falls back to insecure
dev-only defaults if unset - override these for anything beyond local
testing).

A one-shot `migrate` service runs `prisma migrate deploy` against `postgres`
and exits; `app` won't start until it completes successfully. The long-running
`app` image still deliberately doesn't bundle the `prisma` CLI or the
`prisma/` folder (keeps it lean - see the Dockerfile); only the separate
`migrate` build target has them.

## REST API

All bodies are JSON. Rate-limited per the table below (`429` once exceeded).

| Method & path | Body | Auth | Rate limit | Returns |
| --- | --- | --- | --- | --- |
| `GET /health` | - | no | 100/min | `{ status: "ok" }` |
| `POST /auth/guest` | - | no | 10/min | `{ userId, publicId, name, tokens: { accessToken, refreshToken } }` - new guest identity, no signup needed; gets a fresh `publicId` and the auto name `Player<publicId>` |
| `POST /auth/signup` | `{ email, password, name? }` | no | 10/min | `{ userId, publicId, name, tokens: { accessToken, refreshToken } }` - creates a brand new account directly, no guest step. `name` is the display name chosen on the form (same rules as `POST /me/name`: 400 `invalid-name`, 409 `name-already-taken`); omitted, it's `Player<publicId>`. 409 `email-already-in-use` |
| `POST /auth/refresh` | `{ refreshToken }` | no | 20/min | `{ accessToken, refreshToken }` - rotates both |
| `POST /auth/link` | `{ email, password }` | `Authorization: Bearer <accessToken>` | 20/min | `{ ok: true, tokens: { accessToken, refreshToken } }` - upgrades the authenticated guest in place, or changes its password if already linked |
| `POST /auth/login` | `{ email, password }` | no | 10/min | `{ accessToken, refreshToken }` |
| `GET /me` | - | `Authorization: Bearer <accessToken>` | 100/min | `{ userId, publicId, email: string \| null, name, avatarPresetId: number \| null, avatarUrl: string \| null, rankPoints, tier }` |
| `POST /me/name` | `{ name }` | Bearer | 10/min | `{ ok: true, name }` (the stored, normalized name) - sets/changes the caller's display name: 3-20 chars of letters, digits, spaces and `_`, unique ignoring case, no cooldown. 400 `invalid-name` (rule broken, profane, or shaped like an auto name `Player<digits>`), 409 `name-already-taken` |
| `POST /me/email` | `{ newEmail, password }` | Bearer | 10/min | `{ ok: true }` - changes the email on an already-linked account; confirms identity with the current password rather than verifying the new address (see "Profile" below). 403 wrong password, 409 email already in use |
| `POST /me/avatar/preset` | `{ presetId }` | Bearer | 10/min | `{ ok: true }` - sets the avatar to one of `PRESET_AVATAR_COUNT` built-in presets (artwork is bundled client-side, this just records the id), clearing any uploaded avatar. 400 if out of range |
| `POST /me/avatar/upload` | multipart `file` (image, ≤2MB) | Bearer | 10/min | `{ ok: true, avatarUrl }` - uploads a custom avatar to Cloudinary, clearing any preset. 400 wrong type/empty, 413 too large, 503 if Cloudinary isn't configured |
| `POST /me/fcm-token` | `{ token }` | Bearer | 10/min | `{ ok: true }` - registers/replaces the caller's push-notification device token (see "Push notifications" below) |
| `GET /me/points-history?before=` | - | Bearer | 100/min | `{ matches: { gameId, mode, affectsRank, playerCount, position, pointsDelta, quitVoluntarily, startedAt, endedAt }[] }` - the caller's own finished matches, most recent first, 20 per page; pass `before` (ISO timestamp) to page further back |
| `GET /friends/search?q=` | - | Bearer | 30/min | `{ results: { userId, publicId, name, avatarPresetId, avatarUrl }[] }` - a full 10-digit `q` (optionally `#`-prefixed) is an exact `publicId` lookup (never a prefix match); anything else is a case-insensitive name prefix match, max 20. Excludes the caller |
| `POST /friends/request` | `{ recipientPublicId }` | Bearer | 20/min | `{ ok: true }` - 404 unknown publicId, 403 if blocked (recipient muted/reported the caller), 409 already friends/pending/at the friend cap |
| `GET /friends/requests` | - | Bearer | 100/min | `{ requests: { friendshipId, fromUserId, fromPublicId, fromName, createdAt }[] }` - incoming pending requests |
| `POST /friends/:id/accept` \| `POST /friends/:id/reject` | - | Bearer | 20/min | `{ ok: true }` - 404 not found/not the recipient, 409 already resolved |
| `DELETE /friends/:id` | - | Bearer | 20/min | `{ ok: true }` - unfriends (either side can call it) |
| `GET /friends` | - | Bearer | 100/min | `{ friends: { friendshipId, userId, publicId, name, avatarPresetId, avatarUrl }[] }` |
| `GET /dm/conversations` | - | Bearer | 100/min | `{ conversations: { friendshipId, userId, publicId, name, lastMessage: { text, sentAt, fromMe } \| null, unreadCount }[] }` - one entry per accepted friend (even if never messaged), sorted by most recent activity |
| `POST /dm/:userId` | `{ text }` | Bearer | 60/min | `{ message: { id, senderId, recipientId, text, sentAt, readAt } }` - sends a direct message. 403 if not friends with `:userId`, 400 if empty/too long/profane |
| `GET /dm/:userId?before=` | - | Bearer | 100/min | `{ messages: [...] }` - that pair's thread, oldest first, newest 50 by default; pass `before` (ISO timestamp) to page further back. 403 if not friends |
| `POST /dm/:userId/read` | - | Bearer | 30/min | `{ ok: true }` - marks every unread message from `:userId` as read |

`password` must be 8-72 characters. Signing up or linking with an email
already in use returns `409`; bad credentials return `401`.

### Sessions and token revocation

Every user has a `tokenVersion`, embedded in each refresh token issued to
them. `/auth/link` bumps it every time it sets or changes the password, which
immediately invalidates every refresh token issued before that call -
`/auth/refresh` checks the embedded version against the database and returns
`401` on a mismatch, even if the token's signature and expiry are still
valid. `/auth/link`'s own response carries a fresh pair under the new
version, so the device that just changed the password isn't logged out by
its own action. Access tokens don't carry or check this version - they're
short-lived (15m) enough that the exposure window is bounded without a
database lookup on every request.

Only one socket connection is allowed per account at a time: connecting a
second one disconnects the first (see `session:kicked` below).

### Flood control

`quickplay:join`, `privateroom:join`, `chat:send`, `chat:report`, and
`friend:invite` are rate-limited per connection. The first time a connection crosses a
category's limit, that action is rejected (ack: `{ ok: false, error:
"rate-limited" }`) and the server sends `rate-limit` with `{ event, action:
"warning" }`. Flooding again after the warning escalates: `chat:send` gets a
temporary mute (every further message rejected with `"rate-limited-muted"`
until it expires, `rate-limit`'s payload adds `durationMs`); every other
category disconnects the connection outright (ack error
`"rate-limited-disconnected"`, then `rate-limit` with `action:
"disconnected"`, then the socket is closed).

### Push notifications

`friend:request`, `friend:accepted`, `friend:invite`, `dm:message`, and
`dm:read` normally reach their recipient over their live socket connection
(see below). If they
don't have one connected right now, the server falls back to a push
notification via Firebase Cloud Messaging, sent to whatever device token
they last registered with `POST /me/fcm-token`. This is best-effort, not
guaranteed delivery: if the recipient never registered a token, or the
server has no `FIREBASE_PROJECT_ID`/`FIREBASE_CLIENT_EMAIL`/
`FIREBASE_PRIVATE_KEY` configured (push is entirely optional - everything
else works without it), the event is simply not delivered, same as before
push existed. There's no queue or retry beyond that one attempt.

Every event above except `dm:message` sends a data-only push - no visible
system banner, the client's own code decides how (or whether) to present
it. That depends on the client's background handler actually running,
which isn't guaranteed once the app has been force-stopped/killed
(especially on iOS). `dm:message` instead sends a real FCM `notification`
(`"New message"` / the message text, truncated to 100 characters), which
FCM/the OS displays itself with no app code involved - the only way to
reach a fully closed app reliably.

### Profile

Every player has two public identifiers:

- **`publicId`** - a random 10-digit player number (first digit never 0),
  assigned by the database at account creation (`generate_public_id()`),
  unique and never changing. Other players find you by it
  (`GET /friends/search`) and send friend requests to it.
- **Name** (`POST /me/name`, or `name` on `POST /auth/signup`) - the
  display name shown everywhere: 3-20 characters of ASCII letters, digits,
  spaces and `_` (no look-alike Unicode), profanity-filtered, and unique
  ignoring case (stored lowercased in `nameKey`). No cooldown. A guest
  starts as `Player<publicId>`, which is why names shaped like that are
  reserved.

`avatarPresetId` and `avatarUrl` are the other freely-editable profile
fields:

- **Email** (`POST /me/email`) - changes the email on an account that
  already linked one via `POST /auth/link`. Requires the current password
  rather than verifying the new address, since no email-sending service is
  configured in this project; weaker than a verify-by-link flow (a typo'd
  address is never caught) but still requires something a stolen access
  token alone wouldn't have. Doesn't bump `tokenVersion` - the password
  itself hasn't changed, so other sessions stay logged in.
- **Avatar** - `avatarPresetId` and `avatarUrl` are mutually exclusive;
  setting one clears the other. `POST /me/avatar/preset` just records an id
  (the artwork itself ships inside the client app, so this needs no storage
  or moderation). `POST /me/avatar/upload` is a custom image upload to
  Cloudinary, and is entirely optional infrastructure: with no
  `CLOUDINARY_CLOUD_NAME`/`CLOUDINARY_API_KEY`/`CLOUDINARY_API_SECRET`
  configured it returns `503` while presets keep working normally, the same
  "optional, not fatal" shape as push notifications above.

### Direct messages

1:1 chat between accepted friends only - `POST /dm/:userId` (and reading a
thread, or marking it read) all return `403 not-friends` for anyone who
isn't currently an accepted friend, including a removed ex-friend. There's
no group chat and no "message all friends" broadcast; each friend has their
own separate thread, same as the chat list on the client.

v1 is deliberately small: text only (no images - the `Message` row has no
attachment column), and no typing indicator. It does persist (unlike
in-match `chat:send`, which is never stored): every message is a row in the
`Message` table, so `GET /dm/:userId` can page back through history and
`GET /dm/conversations` can show a last-message preview, both after a
restart. Read receipts are a single `readAt` timestamp set by
`POST /dm/:userId/read`, not a delivered/seen distinction.

## Socket.IO contract

Connect with the access token in the handshake auth payload:

```js
io('https://your-server', { auth: { token: accessToken } });
```

A missing or invalid token rejects the connection (`connect_error`,
`"unauthorized"`). Every event below that takes an acknowledgement callback
responds with at least `{ ok: boolean, error?: string }`.

### Client → server

| Event | Payload | Notes |
| --- | --- | --- |
| `quickplay:join` | - | Joins the 4-player ranked queue; bot-fills after 30s if not full |
| `privateroom:create` | - | Ack: `{ roomId, roomCode, joinLink }` |
| `privateroom:join` | `{ roomCode }` | Ack: `{ ok, error? }` |
| `privateroom:start` | - | Host only, needs 3-6 players. Ack: `{ ok, error? }` |
| `play-card` | `{ card: { suit: "S"\|"H"\|"D"\|"C", rank: 2-14 } }` | Ack: `{ ok, error? }` - rejected moves include the engine's reason (`not-your-turn`, `card-not-in-hand`, `card-does-not-follow-rules`, etc.) |
| `reclaim` | `{ roomId }` | Takes control back from the bot after a disconnect |
| `take-hand` | - | Ask for the next player's whole hand between rounds (GAME_RULES.md section 3a) - only when `room:state.takeHandFrom` is set. The game waits for their answer (`room:state.takeRequest`). Ack: `{ ok, error? }` (`cannot-take-hand`, `take-pending`, `round-resolving`) |
| `take-hand:respond` | `{ accept: boolean }` | Answer an ask for your hand (`room:state.takeRequest.fromSeat` is you). No answer within 10s is a no. Ack: `{ ok, error? }` (`no-take-request`) |
| `quit` | - | Deliberate exit from a ranked game - applies the quit penalty instead of normal scoring, and cannot be reclaimed |
| `autoplay:off` | - | "Play myself": stops the bot playing your turns after a turn timeout (`room:state.autoPlay`). Playing a card yourself also turns it off. Ack: `{ ok }` - `false` if auto-play wasn't on |
| `chat:send` | `{ text }` | Free text (filtered) or one of the fixed quick phrases (unfiltered) |
| `chat:mute` | `{ mutedPlayerId }` | Persists across reconnects |
| `chat:unmute` | `{ mutedPlayerId }` | |
| `chat:report` | `{ reportedPlayerId, message }` | Stored for review |
| `friend:invite` | `{ friendId }` | Ack: `{ ok, error? }` - invites an accepted friend into the caller's private-room lobby (`not-friends` \| `no-room` \| `friend-offline` on failure); the friend's client receives the server→client `friend:invite` event below |

### Server → client

| Event | Payload |
| --- | --- |
| `room:joined` | `{ roomId, seat }` - sent once when a quick-play match is found |
| `room:state` | The player's view: own hand, everyone's card counts, round/turn state, `legalMoves` (only on your turn), `finishOrder`, `gameOver`, `autoPlay` (the bot is playing your turns after a 30s timeout, until `autoplay:off`), `takeHandFrom` (between rounds: the seat whose hand you may ask for, else `null`), `takeRequest` (`{ seat, fromSeat, remainingMs }` - an open ask, else `null`; `play-card` is refused with `take-pending` while it's open), `round.handTake` (`{ seat, fromSeat, count }` - the take just before this round, never the cards), and per seat `name`/`avatarPresetId`/`avatarUrl` plus `publicId` (the 10-digit player number for `POST /friends/request`; `null` for bots) - **never contains another player's hand** |
| `privateroom:lobby` | `{ pendingPlayerIds }` - broadcast to a private room's lobby as players join |
| `chat:message` | `{ seat, text, sentAt }` - never sent to a socket that has muted the sender |
| `session:kicked` | `{ reason: "signed-in-elsewhere" }` - sent to a connection right before the server disconnects it because the same account connected again elsewhere |
| `rate-limit` | `{ event, action: "warning" \| "muted" \| "disconnected", durationMs? }` - flood control on `event` (see below); `durationMs` is only present for `"muted"` |
| `friend:invite` | `{ fromUserId, roomId, roomCode }` - a friend invited the recipient into their private-room lobby |
| `friend:online` \| `friend:offline` | `{ userId }` - pushed to every currently-online accepted friend when a user connects/disconnects |
| `friend:request` | `{ fromUserId }` - pushed if the recipient is currently connected; otherwise they'll see it on their next `GET /friends/requests` call (no queuing - no push-notification system exists yet) |
| `friend:accepted` | `{ byUserId }` - pushed to the original requester, whether the recipient explicitly accepted or a mutual pending request got auto-accepted |
| `dm:message` | `{ id, senderId, recipientId, text, sentAt, readAt }` - pushed to the recipient of a `POST /dm/:userId` call |
| `dm:read` | `{ byUserId }` - pushed to the sender once `byUserId` calls `POST /dm/:userId/read` against their messages, so the sender's client can show them as seen |

### Quick phrases

`"Thulla laga!"`, `"Jaldi karo"`, `"Well played"` - sent via `chat:send` like
any other message, skip the profanity filter since they're pre-approved.

## Testing

```bash
npm test
```

Needs a reachable Postgres (same `DATABASE_URL` as the app). Test files run
sequentially (`fileParallelism: false` in `vitest.config.ts`) because several
share one real database and reset it between tests.

## Project layout

| Directory | Contents |
| --- | --- |
| `src/engine/` | Pure game rules - no I/O. The core of the project. |
| `src/bots/` | Bot decision-making (heuristics + a Monte Carlo rollout for the lead-card choice) |
| `src/realtime/` | Rooms, matchmaking, turn timers, the Socket.IO wiring |
| `src/auth/` | Guest identity, JWT issuing/verification, email/password linking |
| `src/db/` | Prisma client, rank/tier math, game-result persistence |
| `src/chat/` | Messages, profanity filter, mute, reports |
| `src/friends/` | Friend requests, search by publicId/name, abuse-proofing (see `plans/pending/friends-system.md`) |
| `src/profile/` | Display name, email change, avatar presets/upload (see `plans/pending/profile-system.md`) |
| `src/dm/` | 1:1 direct messages between accepted friends (see `plans/pending/direct-messages.md`) |
| `src/notifications/` | Firebase Cloud Messaging wrapper - best-effort push to a user with no live socket |
| `prisma/` | Schema and migrations |

See `plans/archive/backend-build.md` for the phase-by-phase build plan and
decision log.
