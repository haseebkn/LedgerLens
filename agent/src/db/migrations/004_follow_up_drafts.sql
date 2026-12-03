-- Approved follow-ups are saved drafts. Historical approvals used their approval
-- time as sent_at even though LedgerLens has no delivery transport.
ALTER TABLE emails
  DROP CONSTRAINT emails_direction_check,
  ALTER COLUMN sent_at DROP NOT NULL,
  ADD COLUMN drafted_at timestamptz,
  ADD CONSTRAINT emails_direction_check CHECK (direction IN ('inbound', 'outbound', 'draft'));

-- Existing installations can force RLS even for the migration's table owner.
DO $$
DECLARE tenant RECORD;
BEGIN
  FOR tenant IN SELECT firm_id, advisor_id FROM advisors LOOP
    PERFORM set_config('app.firm_id', tenant.firm_id, true), set_config('app.advisor_id', tenant.advisor_id, true);
    UPDATE emails e
       SET direction = 'draft', drafted_at = e.sent_at, sent_at = NULL
      FROM audit_log a
     WHERE e.firm_id = tenant.firm_id AND e.advisor_id = tenant.advisor_id
       AND a.firm_id = e.firm_id AND a.advisor_id = e.advisor_id
       AND a.target_table = 'emails' AND a.target_id = e.email_id
       AND a.action = 'draft_follow_up_approved' AND e.direction = 'outbound';
  END LOOP;
END $$;

ALTER TABLE emails ADD CONSTRAINT emails_direction_timestamp_check
  CHECK ((direction = 'draft' AND sent_at IS NULL AND drafted_at IS NOT NULL)
      OR (direction <> 'draft' AND sent_at IS NOT NULL AND drafted_at IS NULL));
