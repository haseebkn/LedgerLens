-- Apply in the migration runner's transaction. An inconsistent legacy row
-- aborts the migration. Never repair it by guessing a different owner.
ALTER TABLE advisors ADD CONSTRAINT advisor_firm_key UNIQUE (firm_id, advisor_id);
ALTER TABLE households
  ADD CONSTRAINT household_advisor_fk FOREIGN KEY (firm_id, advisor_id)
    REFERENCES advisors (firm_id, advisor_id),
  ADD CONSTRAINT household_owner_key UNIQUE (firm_id, advisor_id, household_id);
ALTER TABLE accounts ADD CONSTRAINT account_owner_key UNIQUE (firm_id, advisor_id, household_id, account_id);
ALTER TABLE accounts ADD CONSTRAINT accounts_owner_fk
  FOREIGN KEY (firm_id, advisor_id, household_id)
  REFERENCES households (firm_id, advisor_id, household_id) ON DELETE CASCADE;
ALTER TABLE household_members ADD CONSTRAINT household_members_owner_fk
  FOREIGN KEY (firm_id, advisor_id, household_id)
  REFERENCES households (firm_id, advisor_id, household_id) ON DELETE CASCADE;
ALTER TABLE meeting_notes ADD CONSTRAINT meeting_notes_owner_fk
  FOREIGN KEY (firm_id, advisor_id, household_id)
  REFERENCES households (firm_id, advisor_id, household_id) ON DELETE CASCADE;
ALTER TABLE emails ADD CONSTRAINT emails_owner_fk
  FOREIGN KEY (firm_id, advisor_id, household_id)
  REFERENCES households (firm_id, advisor_id, household_id) ON DELETE CASCADE;
ALTER TABLE calendar_events ADD CONSTRAINT calendar_events_owner_fk
  FOREIGN KEY (firm_id, advisor_id, household_id)
  REFERENCES households (firm_id, advisor_id, household_id) ON DELETE CASCADE;
ALTER TABLE tasks ADD CONSTRAINT tasks_owner_fk
  FOREIGN KEY (firm_id, advisor_id, household_id)
  REFERENCES households (firm_id, advisor_id, household_id) ON DELETE CASCADE;
ALTER TABLE proposals ADD CONSTRAINT proposals_owner_fk
  FOREIGN KEY (firm_id, advisor_id, household_id)
  REFERENCES households (firm_id, advisor_id, household_id) ON DELETE CASCADE;
ALTER TABLE positions ADD CONSTRAINT positions_owner_fk
  FOREIGN KEY (firm_id, advisor_id, household_id, account_id)
  REFERENCES accounts (firm_id, advisor_id, household_id, account_id) ON DELETE CASCADE;
ALTER TABLE transactions ADD CONSTRAINT transactions_owner_fk
  FOREIGN KEY (firm_id, advisor_id, household_id, account_id)
  REFERENCES accounts (firm_id, advisor_id, household_id, account_id) ON DELETE CASCADE;
