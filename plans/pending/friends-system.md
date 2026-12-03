# Friends system (search, add, invite-to-room)

Status: **backend fully done** — schema/migration, REST endpoints, socket events (presence + invite), and FCM push for offline delivery are all built (Firebase project created, service account key configured, `initPush` verified against real credentials). Not started: the entire frontend (Phase 11/11a of the companion plan).
Companion to `../../../bhabhi-tholla-app/FRONTEND_PLAN.md` Phase 11, which is
blocked on this plan.

## Goal

Let a player find another player by a public username, send/accept a friend
request, see a friends list with live online/offline status, and invite an
online friend straight into a private room (instead of sharing a room code).

## Decision log

| Decision | Chosen option | Why |
| --- | --- | --- |
| How a player is found | New public `username` field, not email | `email` is private and already used for login; making it searchable is a privacy leak. A separate public handle keeps login credentials and social discovery apart. |
| Friend flow | Request → Accept/Reject, not instant-add | Consent on both sides - instant-add would let anyone attach themselves to anyone without permission. |
| Core use case | Friends list **and** "invite this online friend into my private room" | A plain list without an in-game action isn't worth the backend surface; the room-invite is the actual payoff. |
| Who can send a request | Blocked if the recipient has already `mute`d or `report`ed the sender | Reuses data the chat system already has (`Mute`/`Report` tables) instead of building a separate block-list. Prevents a reported/muted player from re-approaching the same victim via a friend request. |
| Username content | Must pass the existing chat profanity filter | Reuses `src/chat/`'s filter instead of a second moderation path. |
| Username changes | Rate-limited (e.g. once every 30 days) | Without a cooldown, a player could cycle identities to dodge a block or impersonate someone. |
| Search abuse | Prefix match, capped result count (10-20), rate-limited per connection | Prevents scraping the entire user table through repeated searches; reuses the Day-5 flood-control pattern (`src/realtime/rateLimit.ts` or equivalent). |
| Friend cap | A max friend count per account (e.g. 200) | Bounds spam-adding and keeps the friends list query cheap. |
| Presence granularity | "online" / "offline" only, never "in a game" / "in lobby" | Showing exact in-game state to friends is a minor privacy leak with no clear benefit; online/offline is enough to decide whether to invite someone. |
| Room invite delivery | Live-only - delivered only if the friend's socket is connected right now, nothing queued for later | No push-notification system exists (explicitly out of scope project-wide). Queuing would need persistent storage plus a delivery-on-reconnect path for a feature that's a convenience, not core gameplay. If the invite can't be delivered, the UI falls back to "share the room code" (already exists). |
| Rank impact | None - private rooms already never affect rank | No new guard needed; this reuses the existing `affectsRank: false` behavior of private rooms. |
| Offline push notifications (FCM) | **Backend done** - reversed from "deferred" to built, once the user created the Firebase project and generated a service account key | Originally deferred as premature infra for an unbuilt feature; once the rest of the friends system existed, the offline-invite/offline-request gap became concrete rather than hypothetical, so the one-time setup cost (Firebase project, a new credential to manage) was paid then |

## Schema changes

```prisma
model User {
  // ...existing fields...
  username String? @unique
  usernameChangedAt DateTime?
}

model Friendship {
  id          String   @id @default(uuid())
  requesterId String
  recipientId String
  status      String   // "pending" | "accepted" | "rejected"
  createdAt   DateTime @default(now())
  respondedAt DateTime?

  requester User @relation("FriendRequestsSent", fields: [requesterId], references: [id])
  recipient User @relation("FriendRequestsReceived", fields: [recipientId], references: [id])

  @@unique([requesterId, recipientId])
}
```

A single row per *pair* (not two rows) with a `status` column, rather than a
separate "Friend" table post-acceptance - simpler queries, one row to update
on accept/reject/unfriend (unfriend = delete the row, not a third status, so
a fresh request can be sent again later without a unique-constraint clash).

## REST / socket surface

Both REST endpoints and socket events are built - `src/friends/` (business
logic), wired into `src/app.ts` (REST) and `src/realtime/socketServer.ts`
(sockets), connected by `src/realtime/presence.ts` (see below).

| Endpoint/event | Purpose |
| --- | --- |
| `POST /me/username` | Set/change username. 400 invalid format/profanity, 409 taken, 429 cooldown active |
| `GET /friends/search?q=` | Prefix search by username (case-insensitive, max 20 results), excludes the caller. 400 if `q` missing. Rate-limited 30/min |
| `POST /friends/request` | Send a request (`{ recipientUsername }`). 404 unknown username, 400 self, 403 blocked by mute/report, 409 already friends/already pending/cap reached. If the recipient already has a pending request to the caller, this auto-accepts it instead of creating a duplicate (pushes `friend:accepted`, not `friend:request` - see below). A prior rejection can be re-requested (resets to pending). Rate-limited 20/min |
| `GET /friends/requests` | Lists incoming pending requests |
| `POST /friends/:id/accept` / `POST /friends/:id/reject` | Respond to a pending request. 404 not found/not the recipient, 409 already resolved. Only accept pushes a realtime event (`friend:accepted`) - a rejection has no realtime event by design (see decision log on push notifications: nothing to announce to the rejected side beyond what their own retry would reveal) |
| `DELETE /friends/:id` | Unfriend (either side can call it). 404 if not part of that friendship |
| `GET /friends` | List of accepted friends. **Does not yet include each friend's online/offline status as a field** - the client is expected to track that itself from the `friend:online`/`friend:offline` events below, seeded by whichever friends happen to be online when the list is fetched (a snapshot-in-the-list enhancement is a small follow-up, not yet done) |
| `friend:invite` (socket, client→server) | `{ friendId }`. Requires: `friendId` is an accepted friend, and the caller is still in a private room's lobby (not yet started) - ack `not-friends` / `no-room` / `friend-offline` otherwise. On success, pushes `friend:invite` to the friend's live socket with `{ fromUserId, roomId, roomCode }`. Rate-limited 5 per 10s (same bucket as `privateroom:join`/`quickplay:join`) |
| `friend:online` / `friend:offline` (socket, server→client) | `{ userId }`, pushed to every currently-online accepted friend when a user connects/disconnects |
| `friend:request` / `friend:accepted` (socket, server→client) | `{ fromUserId }` / `{ byUserId }`, pushed only if the recipient is currently connected - if not, they'll see it next time they call `GET /friends/requests` or `GET /friends` (no queuing, consistent with the no-push-notifications decision) |

### Wiring: REST ↔ sockets (`src/realtime/presence.ts`)

`server.ts` calls `buildApp()` (REST) before `attachSocketServer()` (sockets)
exists, so a REST route can't directly reach the socket server's live
connection map. `createPresenceHub()` returns a small object created first
and handed to both: it forwards `notifyUser(userId, event, payload)` calls to
a no-op until `attachSocketServer` calls `.attach()` with the real
implementation (which looks the user's socket up in `activeConnections` and
emits to it). Neither module imports the other.

## Backend FCM step - done

Lets a `friend:request`, `friend:accepted`, or `friend:invite` reach a user
whose socket isn't connected, which `presence.ts` alone can't do (it only
pushes to a live `activeConnections` entry).

- `firebase-admin` npm package (`src/notifications/push.ts`). The service
  account key's three fields (`project_id`, `client_email`, `private_key`)
  live in `FIREBASE_PROJECT_ID`/`FIREBASE_CLIENT_EMAIL`/`FIREBASE_PRIVATE_KEY`
  env vars - never committed, never pasted into chat; the original downloaded
  JSON key file is gitignored (`*firebase-adminsdk*.json` in `.gitignore`).
  Push is entirely optional: `initPush(null)` (no credentials configured)
  makes every send a no-op instead of failing anything.
- Schema: `User.fcmToken String?` - migration `20261203091757_add_fcm_token`.
- `POST /me/fcm-token` - Bearer auth, `{ token }` body, upserts the
  caller's `fcmToken`. Called by the client on sign-in and on Firebase's
  own token-refresh event.
- `presence.ts`'s `notifyUser` (wired in `socketServer.ts`) falls back to
  `sendPushToUser` when `activeConnections` has no entry for the target
  user - looks up their `fcmToken` and sends an FCM data message instead of
  doing nothing. Still no queue/retry - if there's no token either (never
  registered, or push unconfigured), the event is simply not delivered,
  same as before push existed.
- This only ever fires for the three friend events already listed above -
  no general-purpose notification system (no turn reminders, no marketing
  pushes) is in scope.
- Verified: `initPush` with the real service account credentials succeeds
  (sanity-checked via a throwaway script, not committed); unit tests cover
  the unconfigured/no-token no-op paths (`src/notifications/push.test.ts`) -
  not run, Vitest is broken in this dev environment for unrelated reasons.

## Always / Never

- **Always**: reuse the existing mute/report data for the request-blocking
  rule; reuse the existing chat profanity filter for usernames; reuse the
  existing per-connection rate-limit pattern for search and friend requests.
- **Never**: no notification queue/retry system beyond "send once via
  socket if connected, else via FCM if a token exists" - no "in-game"
  presence detail, no rank effect from a friend-invited room, no second
  moderation system separate from the existing mute/report tables.

## Not yet specified

- Whether `GET /friends` should include each friend's current online/offline
  status directly in its response (currently the client has to track that
  itself from `friend:online`/`friend:offline`).
- Everything on the frontend side (Phase 11/11a of the companion plan
  hasn't started) - including registering the Android/iOS apps themselves
  in the Firebase project (needs a package name/bundle ID, which is
  normally decided when Phase 1 runs `flutter create`) and, for iOS, the
  APNs key (needs an Apple Developer Program membership - not yet
  confirmed either way).

## Progress

| Phase | Status |
| --- | --- |
| Schema + migration | **Done** (`User.username`/`usernameChangedAt`, `Friendship` table - migration `20261203081923_add_friends_system`) |
| REST endpoints (search/request/accept/reject/unfriend/list) | **Done** (`src/friends/`, wired into `src/app.ts`) |
| Socket events (invite, online/offline presence, REST↔socket bridge) | **Done** (`src/realtime/presence.ts`, `socketServer.ts`'s `friend:invite` handler and connect/disconnect presence broadcast) |
| FCM/push notifications for offline delivery (backend) | **Done** (`src/notifications/`, `fcmToken` field, `POST /me/fcm-token`, `presence.ts` fallback - see "Backend FCM step" above) |
| FCM frontend (app registration, `firebase_messaging` integration) | Not started - Phase 11a of the companion plan |
| Tests | **Written** (`src/friends/*.test.ts`, `app.test.ts`, 4 new cases in `socketServer.test.ts`) - **not run**; Vitest is currently broken in this dev environment for unrelated reasons (see git history around commit `a2dd9d1`) |
