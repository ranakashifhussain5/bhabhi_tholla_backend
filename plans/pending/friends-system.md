# Friends system (search, add, invite-to-room)

Status: **in progress** — schema/migration and REST endpoints done, socket events (invite/realtime push) not started.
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

REST endpoints are built (`src/friends/`, wired into `src/app.ts`); socket
events are not yet built.

| Endpoint/event | Purpose |
| --- | --- |
| `POST /me/username` | Set/change username. 400 invalid format/profanity, 409 taken, 429 cooldown active |
| `GET /friends/search?q=` | Prefix search by username (case-insensitive, max 20 results), excludes the caller. 400 if `q` missing. Rate-limited 30/min |
| `POST /friends/request` | Send a request (`{ recipientUsername }`). 404 unknown username, 400 self, 403 blocked by mute/report, 409 already friends/already pending/cap reached. If the recipient already has a pending request to the caller, this auto-accepts it instead of creating a duplicate. A prior rejection can be re-requested (resets to pending). Rate-limited 20/min |
| `GET /friends/requests` | Lists incoming pending requests |
| `POST /friends/:id/accept` / `POST /friends/:id/reject` | Respond to a pending request. 404 not found/not the recipient, 409 already resolved |
| `DELETE /friends/:id` | Unfriend (either side can call it). 404 if not part of that friendship |
| `GET /friends` | List of accepted friends - **online/offline status not added yet**, needs the socket-presence step below |
| `friend:invite` (socket, not built) | `{ friendId }` → if the friend's socket is connected and they're in a private-room lobby context, pushes an invite they can accept to join; ack fails cleanly if they're offline |
| `friend:request` / `friend:accepted` / `friend:online` / `friend:offline` (socket, server→client, not built) | Realtime push for the events above, so the UI doesn't need to poll |

## Always / Never

- **Always**: reuse the existing mute/report data for the request-blocking
  rule; reuse the existing chat profanity filter for usernames; reuse the
  existing per-connection rate-limit pattern for search and friend requests.
- **Never**: no push notifications (queued offline invites), no "in-game"
  presence detail, no rank effect from a friend-invited room, no second
  moderation system separate from the existing mute/report tables.

## Not yet specified

- Exact rate-limit numbers (requests/min for search and friend-request
  sending) - pick values consistent with the existing Day-5 categories when
  this is actually built.
- Whether `username` is mandatory at signup or optional/settable later
  (leaning optional - guests shouldn't be forced to pick one just to play).
- Exact friend cap number.

## Progress

| Phase | Status |
| --- | --- |
| Schema + migration | **Done** (`User.username`/`usernameChangedAt`, `Friendship` table - migration `20261203081923_add_friends_system`) |
| REST endpoints (search/request/accept/reject/unfriend/list) | **Done** (`src/friends/`, wired into `src/app.ts`) |
| Socket events (invite/realtime push, online/offline presence) | Not started |
| Tests | **Written** (`src/friends/*.test.ts`, `app.test.ts`) - **not run**; Vitest is currently broken in this dev environment for unrelated reasons (see git history around commit `a2dd9d1`) |
