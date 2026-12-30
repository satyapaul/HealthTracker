-- V34: drop the legacy pre-login user creator from V17.
-- auth_create_user created an ACTIVE patient and so bypassed the self-onboarding
-- admin review (V30-V33). The auth adapter uses auth_signup_user (V32), which always
-- creates a pending_review user. Nothing else calls the old function.
DROP FUNCTION IF EXISTS auth_create_user(UUID, TEXT, CITEXT, TEXT);
