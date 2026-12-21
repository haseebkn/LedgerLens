ALTER TABLE audit_log ADD CONSTRAINT audit_log_advisor_fk
  FOREIGN KEY (firm_id, advisor_id) REFERENCES advisors(firm_id, advisor_id);
ALTER TABLE agent_turns ADD CONSTRAINT agent_turns_advisor_fk
  FOREIGN KEY (firm_id, advisor_id) REFERENCES advisors(firm_id, advisor_id);
ALTER TABLE threads ADD CONSTRAINT threads_advisor_fk
  FOREIGN KEY (firm_id, advisor_id) REFERENCES advisors(firm_id, advisor_id);
ALTER TABLE advisor_computed_results ADD CONSTRAINT advisor_computed_results_advisor_fk
  FOREIGN KEY (firm_id, advisor_id) REFERENCES advisors(firm_id, advisor_id);
ALTER TABLE ingest_receipts ADD CONSTRAINT ingest_receipts_advisor_fk
  FOREIGN KEY (firm_id, advisor_id) REFERENCES advisors(firm_id, advisor_id);
ALTER TABLE advisor_chat_requests ADD CONSTRAINT advisor_chat_requests_advisor_fk
  FOREIGN KEY (firm_id, advisor_id) REFERENCES advisors(firm_id, advisor_id);
ALTER TABLE proposals ADD CONSTRAINT proposal_owner_key UNIQUE(firm_id, advisor_id, proposal_id);
ALTER TABLE audit_log ADD CONSTRAINT audit_proposal_owner_fk
  FOREIGN KEY (firm_id, advisor_id, proposal_id) REFERENCES proposals(firm_id, advisor_id, proposal_id);
ALTER TABLE positions ADD CONSTRAINT position_owner_key
  UNIQUE(firm_id, advisor_id, household_id, account_id, symbol, position_id);
ALTER TABLE positions ADD CONSTRAINT snapshot_owner_fk
  FOREIGN KEY (firm_id, advisor_id, household_id, account_id, symbol, snapshot_of)
  REFERENCES positions(firm_id, advisor_id, household_id, account_id, symbol, position_id) ON DELETE CASCADE;

-- The warehouse role needs only the supported views and their underlying
-- relations. Revoke column grants explicitly as well as table grants.
DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname='ledgerlens_ro') THEN
    REVOKE SELECT ON meeting_notes, emails, proposals, audit_log, v_meeting_notes,
      v_emails, v_proposals, v_audit_log FROM ledgerlens_ro;
    REVOKE SELECT (note_id, firm_id, advisor_id, household_id, meeting_date, title, attendees, transcript)
      ON meeting_notes FROM ledgerlens_ro;
    REVOKE SELECT (email_id, firm_id, advisor_id, household_id, sent_at, direction, sender, recipient, subject, body)
      ON emails FROM ledgerlens_ro;
  END IF;
END $$;
