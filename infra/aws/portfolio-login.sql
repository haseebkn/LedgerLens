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
-- No membership in the private app or warehouse roles. Only the two
-- guided queries read client data. All writes are operational records.
CREATE ROLE ledgerlens_portfolio LOGIN NOINHERIT;
GRANT USAGE ON SCHEMA public TO ledgerlens_portfolio;
GRANT SELECT ON public.firms, public.advisors, public.households, public.accounts,
  public.positions, public.v_positions, public.transactions, public.tasks TO ledgerlens_portfolio;
GRANT SELECT (household_id, note_id, meeting_date, injection_detected, title, transcript)
  ON public.meeting_notes TO ledgerlens_portfolio;
GRANT SELECT, INSERT, DELETE, UPDATE (snapshot, saved_at)
  ON public.advisor_computed_results TO ledgerlens_portfolio;
GRANT SELECT, INSERT ON public.advisor_chat_requests TO ledgerlens_portfolio;
GRANT INSERT, SELECT (trace_id) ON public.agent_turns TO ledgerlens_portfolio;
GRANT SELECT, UPDATE (usage_day, tokens) ON public.model_usage_global TO ledgerlens_portfolio;
GRANT SELECT, INSERT, DELETE, UPDATE (tokens, settled)
  ON public.advisor_model_usage TO ledgerlens_portfolio;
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
