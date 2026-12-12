-- Replaces the old username/name pair with:
--   * publicId - a random, system-assigned 10-digit player number (first digit never 0)
--   * name     - the display name, now unique case-insensitively (via nameKey)

-- A fresh random 10-digit number, retried until no user has it yet. The
-- unique index below is the real guard against a concurrent insert racing
-- to the same number; this loop just makes that collision effectively
-- impossible instead of merely unlikely.
CREATE OR REPLACE FUNCTION generate_public_id() RETURNS TEXT
LANGUAGE plpgsql VOLATILE AS $$
DECLARE
  candidate TEXT;
BEGIN
  LOOP
    candidate := (1000000000 + floor(random() * 9000000000))::BIGINT::TEXT;
    EXIT WHEN NOT EXISTS (SELECT 1 FROM "User" WHERE "publicId" = candidate);
  END LOOP;
  RETURN candidate;
END;
$$;

ALTER TABLE "User" ADD COLUMN "publicId" TEXT,
ADD COLUMN "nameKey" TEXT;

-- Backfill existing users one row at a time, so each generated number can
-- see the ones assigned before it.
DO $$
DECLARE
  r RECORD;
BEGIN
  FOR r IN SELECT "id" FROM "User" LOOP
    UPDATE "User" SET "publicId" = generate_public_id() WHERE "id" = r."id";
  END LOOP;
END $$;

ALTER TABLE "User" ALTER COLUMN "publicId" SET NOT NULL,
ALTER COLUMN "publicId" SET DEFAULT generate_public_id();

CREATE UNIQUE INDEX "User_publicId_key" ON "User"("publicId");

-- Every existing user gets a display name: their own (whitespace tidied),
-- else their old username, else the same "Player<publicId>" a new guest gets.
UPDATE "User"
SET "name" = COALESCE(
  NULLIF(regexp_replace(btrim("name"), '\s+', ' ', 'g'), ''),
  "username",
  'Player' || "publicId"
);

-- Names were never unique before. The earliest account keeps a contested
-- name; later ones get a short suffix from their own publicId...
WITH ranked AS (
  SELECT "id", row_number() OVER (PARTITION BY lower("name") ORDER BY "createdAt", "id") AS rn
  FROM "User"
)
UPDATE "User" u
SET "name" = left(u."name", 15) || '_' || right(u."publicId", 4)
FROM ranked r
WHERE u."id" = r."id" AND r.rn > 1;

-- ...and in the unlikely case that suffixed name is itself taken, fall back
-- to "Player<publicId>", which is unique by construction.
WITH ranked AS (
  SELECT "id", row_number() OVER (PARTITION BY lower("name") ORDER BY "createdAt", "id") AS rn
  FROM "User"
)
UPDATE "User" u
SET "name" = 'Player' || u."publicId"
FROM ranked r
WHERE u."id" = r."id" AND r.rn > 1;

UPDATE "User" SET "nameKey" = lower("name");

CREATE UNIQUE INDEX "User_nameKey_key" ON "User"("nameKey");

-- The old username handle is gone: publicId (search/friend requests) and
-- the now-unique name replace it.
DROP INDEX "User_username_key";

ALTER TABLE "User" DROP COLUMN "username",
DROP COLUMN "usernameChangedAt";

-- Friend search by name is a "starts with" on nameKey (LIKE 'abc%'); a
-- trigram GIN index serves that without scanning every user.
CREATE EXTENSION IF NOT EXISTS pg_trgm;

CREATE INDEX "User_nameKey_idx" ON "User" USING GIN ("nameKey" gin_trgm_ops);
