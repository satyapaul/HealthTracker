-- =============================================================================
-- V30 — user_status gains pending_review and rejected (self-onboarding).
--
-- Enum values only: a new enum value cannot be used in the migration that adds
-- it, so every use lives in V31/V32. The column default is unchanged and no
-- existing row is touched (existing users stay as they are).
-- =============================================================================
ALTER TYPE user_status ADD VALUE IF NOT EXISTS 'pending_review';
ALTER TYPE user_status ADD VALUE IF NOT EXISTS 'rejected';
