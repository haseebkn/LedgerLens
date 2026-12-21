-- Check even previously recorded upgrades. With FORCE RLS a migration
-- owner may see zero rows when adding an FK without a tenant context.
-- Single-column FKs already restrict both IDs to the two public directories.
-- Include mismatched firm/advisor pairs so corrupt legacy rows are visible.
DO $$
DECLARE
  fk record;
  tenant record;
  invalid boolean;
  restricted boolean;
BEGIN
  FOR fk IN
    SELECT c.conname, c.conrelid, c.confrelid,
           string_agg(format('child.%I IS NOT NULL', a.attname), ' AND ') AS present,
           string_agg(format('parent.%I = child.%I', b.attname, a.attname), ' AND ') AS matches
    FROM pg_constraint c
    CROSS JOIN LATERAL unnest(c.conkey, c.confkey) AS keys(src, dest)
    JOIN pg_attribute a ON a.attrelid=c.conrelid AND a.attnum=keys.src
    JOIN pg_attribute b ON b.attrelid=c.confrelid AND b.attnum=keys.dest
    WHERE c.contype='f' AND c.connamespace='public'::regnamespace
      AND c.conname IN (
        'household_advisor_fk','accounts_owner_fk','household_members_owner_fk','meeting_notes_owner_fk',
        'emails_owner_fk','calendar_events_owner_fk','tasks_owner_fk','proposals_owner_fk',
        'positions_owner_fk','transactions_owner_fk','audit_log_advisor_fk','agent_turns_advisor_fk',
        'threads_advisor_fk','advisor_computed_results_advisor_fk','ingest_receipts_advisor_fk',
        'advisor_chat_requests_advisor_fk','audit_proposal_owner_fk','snapshot_owner_fk')
    GROUP BY c.oid,c.conname,c.conrelid,c.confrelid ORDER BY c.oid
  LOOP
    restricted := row_security_active(fk.conrelid) OR row_security_active(fk.confrelid);
    FOR tenant IN
      SELECT f.firm_id,a.advisor_id FROM public.firms f CROSS JOIN public.advisors a WHERE restricted
      UNION ALL SELECT NULL::text, NULL::text WHERE NOT restricted
    LOOP
      IF restricted THEN
        PERFORM set_config('app.firm_id',tenant.firm_id,true);
        PERFORM set_config('app.advisor_id',tenant.advisor_id,true);
      END IF;
      EXECUTE format('SELECT EXISTS (SELECT 1 FROM %s child WHERE %s AND NOT EXISTS
        (SELECT 1 FROM %s parent WHERE %s))',
        fk.conrelid::regclass, fk.present, fk.confrelid::regclass, fk.matches) INTO invalid;
      IF invalid THEN
        RAISE EXCEPTION 'Inconsistent legacy owner for %', fk.conname
          USING ERRCODE='23503', CONSTRAINT=fk.conname;
      END IF;
    END LOOP;
  END LOOP;
END $$;
