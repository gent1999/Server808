-- Migration: custom submission packages (utils/packages.js), first one
-- "Cry808 Custom 1". Additive only: no existing row is changed.
-- Run once: node run-migration.js add-custom-packages.sql
-- Safe to re-run (IF NOT EXISTS / constraint re-created with the same rule).
-- Requires add-double-feature-bundle.sql (bundle_ref + its unique index, which
-- also holds a package's order reference).

BEGIN;

-- 1. Package columns (NULL for every existing and every non-package submission)
ALTER TABLE music_submissions
  ADD COLUMN IF NOT EXISTS package          VARCHAR(64),   -- e.g. 'cry808_custom_1'
  ADD COLUMN IF NOT EXISTS package_details  JSONB;         -- { additional_images: [url], snippet_links: [url] }

-- 2. Allow submission_type = 'custom' (same list as before + 'custom')
ALTER TABLE music_submissions DROP CONSTRAINT IF EXISTS music_submissions_submission_type_check;
ALTER TABLE music_submissions
  ADD CONSTRAINT music_submissions_submission_type_check
  CHECK (submission_type IN ('regular', 'featured', 'free', 'priority', 'genius', 'bundle', 'custom'));

COMMIT;
