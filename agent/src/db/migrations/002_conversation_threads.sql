CREATE TABLE threads (
  thread_id UUID PRIMARY KEY,
  firm_id TEXT NOT NULL REFERENCES firms(firm_id),
  advisor_id TEXT NOT NULL REFERENCES advisors(advisor_id),
  title TEXT NOT NULL DEFAULT 'New conversation',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  next_turn INTEGER NOT NULL DEFAULT 0,
  active_turn UUID,
  active_until TIMESTAMPTZ,
  UNIQUE (thread_id, firm_id, advisor_id)
);

CREATE TABLE thread_messages (
  thread_id UUID NOT NULL,
  firm_id TEXT NOT NULL,
  advisor_id TEXT NOT NULL,
  turn INTEGER NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
  content TEXT NOT NULL,
  trace_id TEXT,
  PRIMARY KEY (thread_id, turn, role),
  FOREIGN KEY (thread_id, firm_id, advisor_id)
    REFERENCES threads(thread_id, firm_id, advisor_id) ON DELETE CASCADE
);

CREATE INDEX idx_threads_tenant ON threads (firm_id, advisor_id, updated_at DESC);

ALTER TABLE threads ENABLE ROW LEVEL SECURITY;
ALTER TABLE threads FORCE ROW LEVEL SECURITY;
ALTER TABLE thread_messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE thread_messages FORCE ROW LEVEL SECURITY;

CREATE POLICY threads_tenant ON threads
  USING (firm_id = current_setting('app.firm_id', true) AND advisor_id = current_setting('app.advisor_id', true))
  WITH CHECK (firm_id = current_setting('app.firm_id', true) AND advisor_id = current_setting('app.advisor_id', true));
CREATE POLICY thread_messages_tenant ON thread_messages
  USING (firm_id = current_setting('app.firm_id', true) AND advisor_id = current_setting('app.advisor_id', true))
  WITH CHECK (firm_id = current_setting('app.firm_id', true) AND advisor_id = current_setting('app.advisor_id', true));

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ledgerlens_app') THEN
    GRANT SELECT, INSERT, UPDATE ON threads TO ledgerlens_app;
    GRANT SELECT, INSERT ON thread_messages TO ledgerlens_app;
  END IF;
END $$;
