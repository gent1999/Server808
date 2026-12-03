-- Migration: Double Feature Bundle (one $10 Stripe Checkout -> one Cry808 + one
-- ArtistHeat submission). Additive only: no existing row is changed.
-- Run once: node run-migration.js add-double-feature-bundle.sql
-- Safe to re-run (IF NOT EXISTS / constraint re-created with the same rule).

BEGIN;

-- 1. Bundle columns (NULL for every existing and every non-bundle submission)
ALTER TABLE music_submissions
  ADD COLUMN IF NOT EXISTS bundle_ref        VARCHAR(64),
  ADD COLUMN IF NOT EXISTS bundle_partner_id BIGINT;   -- the matching ArtistHeat submission id

-- 2. One Cry808 submission per bundle
CREATE UNIQUE INDEX IF NOT EXISTS music_submissions_bundle_ref_key
  ON music_submissions (bundle_ref);

-- 3. Allow submission_type = 'bundle' (same list as before + 'bundle')
ALTER TABLE music_submissions DROP CONSTRAINT IF EXISTS music_submissions_submission_type_check;
ALTER TABLE music_submissions
  ADD CONSTRAINT music_submissions_submission_type_check
  CHECK (submission_type IN ('regular', 'featured', 'free', 'priority', 'genius', 'bundle'));

COMMIT;
