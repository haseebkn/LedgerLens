CREATE TABLE advisor_computed_results (
  firm_id   TEXT NOT NULL REFERENCES firms(firm_id) ON DELETE CASCADE,
  advisor_id TEXT NOT NULL REFERENCES advisors(advisor_id) ON DELETE CASCADE,
  result_id TEXT NOT NULL,
  snapshot  JSON NOT NULL,
  saved_at  TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (firm_id, advisor_id, result_id)
);

CREATE INDEX advisor_computed_results_recency_idx
  ON advisor_computed_results (firm_id, advisor_id, saved_at DESC, result_id);

ALTER TABLE advisor_computed_results ENABLE ROW LEVEL SECURITY;
ALTER TABLE advisor_computed_results FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON advisor_computed_results
  USING (firm_id = current_setting('app.firm_id', true)
     AND advisor_id = current_setting('app.advisor_id', true))
  WITH CHECK (firm_id = current_setting('app.firm_id', true)
          AND advisor_id = current_setting('app.advisor_id', true));

DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'ledgerlens_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON advisor_computed_results TO ledgerlens_app;
  END IF;
END $$;
