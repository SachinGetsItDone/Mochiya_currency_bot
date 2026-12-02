-- ============================================
-- Mochi Bot - Multi-Contender Betting Migration
-- ============================================
-- Run this in your Supabase SQL Editor before restarting the bot.
-- Safely upgrades `matches` from 1v1 (player_a/player_b) to 2+ contenders
-- stored in `participants` JSONB while keeping legacy columns nullable.
-- ============================================

BEGIN;

-- 1. Add `participants` JSONB column if missing
ALTER TABLE matches
  ADD COLUMN IF NOT EXISTS participants JSONB;

-- 2. Backfill existing 1v1 rows into `participants`
UPDATE matches
SET participants = jsonb_build_array(
  jsonb_build_object('name', player_a, 'odds', odds_a),
  jsonb_build_object('name', player_b, 'odds', odds_b)
)
WHERE participants IS NULL
  AND player_a IS NOT NULL
  AND player_b IS NOT NULL;

-- 3. Drop NOT NULL on legacy 1v1 columns so 3+ contender matches can leave them NULL
ALTER TABLE matches
  ALTER COLUMN player_a DROP NOT NULL;

ALTER TABLE matches
  ALTER COLUMN player_b DROP NOT NULL;

-- 4. Enforce NOT NULL and minimum 2-contender array CHECK constraint on `participants`
ALTER TABLE matches
  ALTER COLUMN participants SET NOT NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'matches_participants_check'
      AND conrelid = 'matches'::regclass
  ) THEN
    ALTER TABLE matches
      ADD CONSTRAINT matches_participants_check
      CHECK (jsonb_typeof(participants) = 'array' AND jsonb_array_length(participants) >= 2);
  END IF;
END $$;

-- 5. Optional GIN index for JSONB lookups
CREATE INDEX IF NOT EXISTS idx_matches_participants ON matches USING GIN (participants);

COMMIT;
