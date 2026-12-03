CREATE TABLE ingest_receipts (
  firm_id TEXT NOT NULL REFERENCES firms(firm_id) ON DELETE CASCADE,
  advisor_id TEXT NOT NULL REFERENCES advisors(advisor_id) ON DELETE CASCADE,
  request_key UUID NOT NULL,
  request_hash TEXT NOT NULL,
  response JSONB NOT NULL,
  PRIMARY KEY (firm_id, advisor_id, request_key)
);

ALTER TABLE ingest_receipts ENABLE ROW LEVEL SECURITY;
ALTER TABLE ingest_receipts FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON ingest_receipts
  USING (firm_id = current_setting('app.firm_id', true) AND advisor_id = current_setting('app.advisor_id', true))
  WITH CHECK (firm_id = current_setting('app.firm_id', true) AND advisor_id = current_setting('app.advisor_id', true));

DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'ledgerlens_app') THEN
    GRANT SELECT, INSERT ON ingest_receipts TO ledgerlens_app;
  END IF;
END $$;
