-- Preserve originals while withholding flagged text on reads.
ALTER TABLE meeting_notes ADD COLUMN IF NOT EXISTS injection_detected boolean NOT NULL DEFAULT false;
ALTER TABLE emails ADD COLUMN IF NOT EXISTS injection_detected boolean NOT NULL DEFAULT false;
UPDATE meeting_notes SET injection_detected = true WHERE title = 'Flagged document';
UPDATE emails SET injection_detected = true WHERE subject = 'Flagged document';
