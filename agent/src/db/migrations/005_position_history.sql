-- A legacy position ID continues to open the current holding. Prior month ends
-- have stable dated IDs and share the positions table's existing RLS policy.
ALTER TABLE positions
  ADD COLUMN snapshot_of text REFERENCES positions(position_id) ON DELETE CASCADE;
CREATE UNIQUE INDEX positions_snapshot_date ON positions (snapshot_of, as_of_date)
  WHERE snapshot_of IS NOT NULL;

CREATE OR REPLACE VIEW v_positions WITH (security_invoker = true) AS
SELECT position_id, firm_id, advisor_id, account_id, household_id, symbol,
       asset_class, quantity, market_price, market_value, cost_basis, as_of_date
FROM positions WHERE snapshot_of IS NULL;

CREATE VIEW v_position_history WITH (security_invoker = true) AS
SELECT position_id, firm_id, advisor_id, account_id, household_id, symbol,
       asset_class, quantity, market_price, market_value, cost_basis, as_of_date
FROM v_positions
UNION ALL
SELECT p.position_id, p.firm_id, p.advisor_id, p.account_id, p.household_id, p.symbol,
       p.asset_class, p.quantity, p.market_price, p.market_value, p.cost_basis, p.as_of_date
FROM positions p
JOIN v_positions current_position ON current_position.position_id = p.snapshot_of
WHERE p.as_of_date < current_position.as_of_date;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ledgerlens_app') THEN
    GRANT SELECT ON v_position_history TO ledgerlens_app;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ledgerlens_ro') THEN
    GRANT SELECT ON v_position_history TO ledgerlens_ro;
  END IF;
END $$;
