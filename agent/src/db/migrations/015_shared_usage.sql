-- One lockable aggregate for the deployment. No identity or request data.
CREATE TABLE model_usage_global (
  singleton boolean PRIMARY KEY CHECK (singleton),
  usage_day date NOT NULL,
  tokens bigint NOT NULL CHECK (tokens >= 0)
);
INSERT INTO model_usage_global VALUES (true, (now() AT TIME ZONE 'UTC')::date, 0);

-- A reservation is charged in full until its one terminal transition.
-- A crashed caller cannot recover spend by restarting a Lambda instance.
CREATE TABLE advisor_model_usage (
  firm_id text NOT NULL,
  advisor_id text NOT NULL,
  reservation_id uuid NOT NULL,
  started_at timestamptz NOT NULL,
  tokens bigint NOT NULL CHECK (tokens >= 0),
  settled boolean NOT NULL DEFAULT false,
  PRIMARY KEY (firm_id, advisor_id, reservation_id),
  FOREIGN KEY (firm_id, advisor_id) REFERENCES advisors(firm_id, advisor_id) ON DELETE CASCADE
);
CREATE INDEX advisor_model_usage_start ON advisor_model_usage (firm_id, advisor_id, started_at);
ALTER TABLE advisor_model_usage ENABLE ROW LEVEL SECURITY;
ALTER TABLE advisor_model_usage FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON advisor_model_usage
  USING (firm_id = current_setting('app.firm_id', true) AND advisor_id = current_setting('app.advisor_id', true))
  WITH CHECK (firm_id = current_setting('app.firm_id', true) AND advisor_id = current_setting('app.advisor_id', true));

REVOKE ALL ON model_usage_global, advisor_model_usage FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'ledgerlens_app') THEN
    GRANT SELECT, UPDATE (usage_day, tokens) ON model_usage_global TO ledgerlens_app;
    GRANT SELECT, INSERT, DELETE, UPDATE (tokens, settled) ON advisor_model_usage TO ledgerlens_app;
  END IF;
END $$;
