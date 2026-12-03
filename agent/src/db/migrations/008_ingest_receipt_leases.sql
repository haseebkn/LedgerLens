-- Uploads are claimed with a lease in a short transaction, extracted without
-- holding a connection, and finished in a second short transaction. A pending
-- receipt has a lease and no response; a finished one has a response and no
-- lease. Existing receipts are all finished.
ALTER TABLE ingest_receipts
  ALTER COLUMN response DROP NOT NULL,
  ADD COLUMN lease_id UUID,
  ADD COLUMN lease_until TIMESTAMPTZ,
  ADD CONSTRAINT ingest_receipts_state_check CHECK (
    (response IS NOT NULL AND lease_id IS NULL AND lease_until IS NULL)
    OR (response IS NULL AND lease_id IS NOT NULL AND lease_until IS NOT NULL)
  );

DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'ledgerlens_app') THEN
    GRANT UPDATE, DELETE ON ingest_receipts TO ledgerlens_app;
  END IF;
END $$;
