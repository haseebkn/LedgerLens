-- 010 may have run as an owner subject to FORCE RLS. Replay its marker for
-- each tenant without disabling policies. Also sanitize historical replies.
DO $$
DECLARE owner_row RECORD;
BEGIN
  FOR owner_row IN SELECT firm_id, advisor_id FROM advisors LOOP
    PERFORM set_config('app.firm_id', owner_row.firm_id, true);
    PERFORM set_config('app.advisor_id', owner_row.advisor_id, true);
    UPDATE meeting_notes SET injection_detected=true
      WHERE firm_id=owner_row.firm_id AND advisor_id=owner_row.advisor_id
        AND title='Flagged document' AND NOT injection_detected;
    UPDATE emails SET injection_detected=true
      WHERE firm_id=owner_row.firm_id AND advisor_id=owner_row.advisor_id
        AND subject='Flagged document' AND NOT injection_detected;
    UPDATE ingest_receipts SET response=jsonb_set(jsonb_set(jsonb_set(response,
      '{extraction}', '{"attendees":[],"lifeEvents":[],"injectionDetected":true,"injectionWarnings":["Flagged document"],"quarantinedItems":[]}'),
      '{document,title}', '"Flagged document"'), '{proposals}', '[]')
      WHERE firm_id=owner_row.firm_id AND advisor_id=owner_row.advisor_id
        AND response #>> '{extraction,injectionDetected}'='true';
  END LOOP;
END $$;
