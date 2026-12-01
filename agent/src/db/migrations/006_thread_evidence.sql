ALTER TABLE thread_messages
  ADD COLUMN tool_results JSONB NOT NULL DEFAULT '[]',
  ADD COLUMN display_events JSONB NOT NULL DEFAULT '[]';
