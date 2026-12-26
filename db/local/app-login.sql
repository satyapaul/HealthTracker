-- LOCAL DEVELOPMENT ONLY. Never run against a shared/real environment.
--
-- V2 creates the least-privilege application role `postopcare_app` as NOLOGIN
-- (real environments attach credentials via Secrets Manager / RDS Proxy IAM).
-- Locally we give it a throwaway password so integration tests and the app can
-- connect AS that role -- NOT as the superuser, which would bypass RLS and make
-- every RLS test meaningless.
ALTER ROLE postopcare_app WITH LOGIN PASSWORD 'local-dev-only';
