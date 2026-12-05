# Profile system (name, email change, avatar)

Status: **backend done** - schema/migration, REST endpoints for name/email/avatar
are all built (avatar upload uses Cloudinary, not Firebase Storage - see decision
log). Not started: frontend.

## Goal

Give a player a proper profile beyond the bare `username` handle used for
friend search: an editable display name, the ability to change the email on
an already-linked account, and an avatar (either a built-in preset or a
custom upload).

## Decision log

| Decision | Chosen option | Why |
| --- | --- | --- |
| Name vs username | Separate `name` field, freely editable (no cooldown, no uniqueness) | `username` stays the rate-limited, unique, search-relevant handle from the friends system; a display name has none of those constraints in most apps, and conflating them would force a cooldown onto something that shouldn't have one. |
| Email change verification | Password confirmation, not a verify-the-new-address flow | No email-sending service (Resend/SendGrid/etc.) exists in this project yet, and adding one is out of scope for now. Password confirmation is weaker (a typo'd address is never caught) but still requires something a bare stolen access token wouldn't have. Revisit if/when an email service gets added for other reasons. |
| Email change and `tokenVersion` | Doesn't bump it | Unlike `/auth/link` (which sets/changes the *password*), changing only the email doesn't invalidate anything another session is relying on - no need to log other devices out. |
| Avatar storage | Two mutually-exclusive fields: `avatarPresetId` (built-in, artwork bundled client-side) and `avatarUrl` (custom upload, Cloudinary) | A preset needs no storage/moderation at all - just an id the client maps to bundled artwork. A custom upload needs somewhere to live. Keeping them as two fields (instead of one overloaded URL) makes "which kind is this" explicit instead of inferred from the string's shape. |
| Avatar upload destination | Cloudinary, not Firebase Storage | Tried Firebase Storage first (same project as FCM push), but Firebase/GCP now requires upgrading the project to the Blaze (pay-as-you-go) billing plan before the default Storage bucket can even be created - confirmed by attempting `firebase init storage`, which fails with "Firebase Storage has not been set up" and points at the console's billing upgrade flow; this can't be done headlessly, and the user's card was being declined there anyway. Cloudinary's free tier needs no card and solves the same problem (server-side upload via its Node SDK, returns a CDN URL), so it replaced Firebase Storage entirely - nothing in this project still depends on Firebase for anything but FCM push. |
| Avatar upload destination (continued) | Server-side upload (backend proxies the file to Cloudinary), not direct client-to-Cloudinary | The app has no Firebase-Auth-equivalent trust relationship with Cloudinary, so uploading through the backend keeps one auth system (this app's own JWTs) and gives a place to validate size/type before anything is stored, same reasoning as the earlier Firebase Storage plan. |
| Avatar upload optionality | Entirely optional, same shape as FCM push | Any of `CLOUDINARY_CLOUD_NAME`/`CLOUDINARY_API_KEY`/`CLOUDINARY_API_SECRET` unset → `POST /me/avatar/upload` returns `503`, but presets and everything else keep working. Mirrors the existing "push is optional, nothing else depends on it" pattern rather than introducing a new on/off convention. |
| Avatar upload size/type limits | 2MB cap, PNG/JPEG/WebP only | Bounds both storage cost and the time spent re-encoding/serving a profile picture; three formats cover what any phone camera or gallery produces without needing server-side transcoding. |
| Cache-busting on re-upload | Cloudinary's `invalidate: true` + its versioned `secure_url`, not a manual query param | Same `public_id` (`avatars/{userId}`) is reused on every re-upload (one image per user); Cloudinary already solves "the URL must change when the image does" via its `/v<timestamp>/` URL segment, so there's nothing to hand-roll. |

## Schema changes

```prisma
model User {
  // ...existing fields...
  name           String?
  avatarPresetId Int?
  avatarUrl      String?
}
```

Migration: `20261204125032_add_profile_fields`.

## REST surface

| Endpoint | Purpose |
| --- | --- |
| `GET /me` | Now also returns `name`, `avatarPresetId`, `avatarUrl` |
| `POST /me/name` | Set/change display name. 400 invalid (empty/too long/profane) |
| `POST /me/email` | Change email on an already-linked account (`{ newEmail, password }`). 403 wrong password or no password set yet (guest), 409 email taken, 400 invalid email format |
| `POST /me/avatar/preset` | Set avatar to a built-in preset (`{ presetId }`, 1..`PRESET_AVATAR_COUNT`). Clears any custom upload. 400 out of range |
| `POST /me/avatar/upload` | Multipart image upload (≤2MB, png/jpeg/webp). Clears any preset. 400 wrong type, 413 too large, 503 if Cloudinary isn't configured |

Business logic lives in `src/profile/` (`name.ts`, `email.ts`,
`avatarPresets.ts`, `avatarUpload.ts`), wired into `src/app.ts` the same way
`src/friends/` is. `avatarUpload.ts` is self-contained - its own
`initCloudinary`/`isConfigured`, called once at startup in `server.ts` next
to (but independent of) `initPush`. It has no dependency on
`notifications/push.ts` or the Firebase Admin SDK at all.

## Always / Never

- **Always**: reuse the existing chat profanity filter for `name`, same as
  `username`; reuse the existing password-hashing/verification for the email
  change's identity check instead of inventing a second credential check.
- **Never**: no email verification flow (no email-sending service exists);
  no server-side image resizing/transcoding (client is expected to send a
  reasonably-sized image, enforced only by the 2MB cap); no history of past
  avatars/names/emails.

## Not yet specified

- The actual preset avatar artwork and its ids (`PRESET_AVATAR_COUNT = 12`
  is a placeholder count) - owned by whoever builds the frontend/art.
- Whether email change should eventually require re-verification (would
  need an email-sending service, deferred per the decision log above).
- Everything on the frontend side - profile screen, avatar picker,
  image-picker-to-upload wiring.

## Progress

| Phase | Status |
| --- | --- |
| Schema + migration | **Done** (`User.name`/`avatarPresetId`/`avatarUrl`) |
| REST endpoints (name/email/avatar preset/avatar upload) | **Done** (`src/profile/`, wired into `src/app.ts`) |
| Tests | **Done and passing** (`src/profile/*.test.ts`, new cases in `app.test.ts`) |
| Frontend | Not started |
