-- Existing proposals retain their original creation time and have no replay key.
ALTER TABLE proposals ADD COLUMN request_key TEXT, ADD COLUMN request_hash TEXT;
CREATE UNIQUE INDEX proposals_request_key ON proposals (firm_id, advisor_id, request_key);

-- A streamed chat cannot be replayed safely by invoking the model again.
-- Store only a tenant-scoped reservation and the digest of the original input.
CREATE TABLE advisor_chat_requests (
  firm_id TEXT NOT NULL REFERENCES firms(firm_id) ON DELETE CASCADE,
  advisor_id TEXT NOT NULL REFERENCES advisors(advisor_id) ON DELETE CASCADE,
  request_key UUID NOT NULL,
  request_hash TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (firm_id, advisor_id, request_key)
);
ALTER TABLE advisor_chat_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE advisor_chat_requests FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON advisor_chat_requests
  USING (firm_id = current_setting('app.firm_id', true) AND advisor_id = current_setting('app.advisor_id', true))
  WITH CHECK (firm_id = current_setting('app.firm_id', true) AND advisor_id = current_setting('app.advisor_id', true));
DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'ledgerlens_app') THEN
    GRANT SELECT, INSERT ON advisor_chat_requests TO ledgerlens_app;
  END IF;
END $$;
