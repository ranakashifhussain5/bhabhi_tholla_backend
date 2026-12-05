# Direct messages (1:1 friend chat)

Status: **backend done** - schema/migration, REST endpoints, and realtime
delivery (socket + FCM push fallback, reusing the friends system's presence
hub) are all built. Not started: frontend.

## Goal

WhatsApp-style chat between friends: each accepted friend has their own
separate thread. No group chat, no broadcast-to-all-friends - explicitly
ruled out during discussion in favor of the simpler, more common case.

## Decision log

| Decision | Chosen option | Why |
| --- | --- | --- |
| Group chat / broadcast vs. 1:1 | Strictly 1:1, one thread per friend | Explicitly requested: "alag-alag id show honi chahiye, jis friend ko chahy msg kar ly" - a separate thread per friend, not a shared one. Matches the mental model already set by the friends list. |
| Who can message whom | Only accepted friends, in either direction | Mirrors the friend request flow's own trust boundary; there's no separate DM-specific block list - removing a friendship (or never accepting one) is enough to cut off messaging. |
| v1 content type | Text only | Keeps the first version small and shippable; `Message` has no attachment column, so image support later is an additive schema change, not a rework. The avatar upload's Cloudinary wiring is the obvious thing to reuse when that happens. |
| Persistence | Full history persisted (`Message` table), not ephemeral | Unlike in-match `chat:send` (which only matters for the life of that room), a friend DM thread needs to survive app restarts to feel like a real chat app - and the same table backs both the thread view and the conversation-list previews, so persisting cost nothing extra. |
| Read receipts | Single `readAt` timestamp, no separate delivered/seen states, no typing indicator | Simplest version that still answers "did they see it" - the one thing asked for. A delivered/seen distinction and typing indicators add realtime chatter for a payoff not requested; left for a later pass if wanted. |
| Delivery mechanism | Reuse `PresenceNotifier.notifyUser` (same hub as `friend:request`/`friend:accepted`), no new socket event or client→server event | Already does exactly what DM delivery needs: emit live if the recipient has a connected socket, otherwise fall back to an FCM push via `sendPushToUser`. Adding a parallel mechanism would duplicate that logic for no benefit. |
| Closed-app push reliability | `dm:message` pushes carry a real FCM `notification` field (`{ title: "New message", body: <text, truncated to 100 chars> }`); every other event (`friend:request`/`accepted`/`invite`) stays data-only | A data-only push isn't reliably delivered to a fully force-stopped/killed app, especially on iOS - FCM/the OS only guarantees showing a banner itself, with no app code involved, when the payload has a `notification` field. `sendPush`/`sendPushToUser`/`PresenceNotifier.notifyUser` all gained an optional 4th `notification` param rather than becoming visible by default, since the friend events were deliberately silent (client composes its own presentation) and that shouldn't change. |
| Conversation-list query | One raw SQL query (`DISTINCT ON`) for last-message-per-friend, one more for unread counts, combined in TS with the friend list | Postgres's `DISTINCT ON` is the natural way to express "latest row per other-participant" where the "other participant" is whichever of two columns isn't the caller - awkward to express as a single Prisma query builder call. Using the existing friend list as the base (rather than deriving the friend list from `Message` rows) is what makes a never-messaged friend still show up. |

## Schema changes

```prisma
model Message {
  id          String    @id @default(uuid())
  senderId    String
  recipientId String
  text        String
  sentAt      DateTime  @default(now())
  readAt      DateTime?

  sender    User @relation("MessagesSent", fields: [senderId], references: [id])
  recipient User @relation("MessagesReceived", fields: [recipientId], references: [id])

  @@index([senderId, recipientId, sentAt])
  @@index([recipientId, senderId, sentAt])
}
```

Migration: `20261205140412_add_direct_messages`.

## REST surface

| Endpoint | Purpose |
| --- | --- |
| `GET /dm/conversations` | Chat list: every accepted friend with last message + unread count, sorted by recency |
| `POST /dm/:userId` | Send a message (`{ text }`). 403 `not-friends`, 400 empty/too long/profane |
| `GET /dm/:userId?before=` | That pair's thread, oldest first, paginated 50 at a time via `before` |
| `POST /dm/:userId/read` | Marks all unread messages from `:userId` as read |

Business logic lives in `src/dm/` (`messages.ts`), wired into `src/app.ts`
the same way `src/friends/` is. Named `dm` rather than `chat` to avoid
colliding with the existing in-match `src/chat/` module, which is a
different, unrelated feature (ephemeral, per-room, seat-keyed).

## Always / Never

- **Always**: run the same profanity filter as in-match chat and `name`;
  require an accepted friendship for every read/write, even history.
- **Never**: no group chat, no broadcast; no message editing/deletion; no
  media/attachments in v1; no typing indicator.

## Not yet specified

- Everything on the frontend side - chat list screen, individual thread
  screen, `ChatBloc`/socket listener wiring.

## Progress

| Phase | Status |
| --- | --- |
| Schema + migration | **Done** (`Message` model) |
| REST endpoints (send/history/read/conversations) | **Done** (`src/dm/`, wired into `src/app.ts`) |
| Realtime delivery (`dm:message`/`dm:read`) | **Done** (reuses the existing presence hub, no socketServer.ts changes needed) |
| Tests | **Done and passing** (`src/dm/messages.test.ts`, new cases in `app.test.ts`) |
| Frontend | Not started |
