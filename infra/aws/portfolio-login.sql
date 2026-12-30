-- Run once, after seeding a dedicated PostgreSQL 16+ database.
-- Bind :demo_subject to the Cognito user's sub in psql. No password in SQL.
\set ON_ERROR_STOP on
BEGIN;
SET LOCAL search_path = pg_catalog, public;
DO $$
BEGIN
  IF EXISTS (SELECT FROM public.firms WHERE NOT is_synthetic)
     OR NOT EXISTS (SELECT FROM public.advisors
                    WHERE advisor_id = 'adv_sarah' AND firm_id = 'firm_atlantic_wealth' AND auth_subject = 'demo')
     OR NOT EXISTS (SELECT FROM public.model_usage_global WHERE singleton) THEN
    RAISE EXCEPTION 'Expected a freshly seeded, synthetic portfolio database';
  END IF;
  IF (SELECT count(*) FROM pg_roles WHERE rolname IN ('ledgerlens_app', 'ledgerlens_ro')
      AND NOT (rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb OR rolcanlogin)) <> 2 THEN
    RAISE EXCEPTION 'Expected both restricted migration roles';
  END IF;
END $$;

-- Deliberately fail if the login already exists. Do not reuse an owner
-- account or one of Neon's console-created administrative roles.
CREATE ROLE ledgerlens_portfolio LOGIN INHERIT;
GRANT ledgerlens_app TO ledgerlens_portfolio;
GRANT ledgerlens_ro TO ledgerlens_portfolio WITH INHERIT FALSE, SET TRUE;
UPDATE public.advisors SET auth_subject = (:'demo_subject')::uuid::text
WHERE advisor_id = 'adv_sarah' AND firm_id = 'firm_atlantic_wealth';
-- Optional separate operator identity for the isolation smoke test. Never
-- publish this token or provide it via the shared demo sign-in endpoint.
\if :{?second_subject}
DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM public.advisors WHERE advisor_id = 'adv_marcus'
                 AND firm_id = 'firm_atlantic_wealth' AND auth_subject = 'advisor-marcus') THEN
    RAISE EXCEPTION 'Missing second synthetic subject';
  END IF;
END $$;
UPDATE public.advisors SET auth_subject = (:'second_subject')::uuid::text
WHERE advisor_id = 'adv_marcus' AND firm_id = 'firm_atlantic_wealth' AND auth_subject = 'advisor-marcus';
\endif
COMMIT;
