import type { Pool } from "pg";
import { withTenantContext } from "./client.js";

// One read-only round trip using the actual login. The release smoke test
// separately runs both guided queries and opens the resulting citations.
export function checkPortfolioDatabase(pool: Pool) {
  return pool.query<{ warehouse: boolean; retrieval: boolean }>(`
    WITH tenant_tables AS (
      SELECT unnest(ARRAY[
        'households', 'accounts', 'positions', 'transactions', 'meeting_notes', 'tasks',
        'advisor_computed_results', 'advisor_chat_requests', 'advisor_model_usage', 'agent_turns'
      ]) AS name
    )
    SELECT current_user = 'ledgerlens_portfolio' AND session_user = current_user
      AND current_schema = 'public'
      AND EXISTS (
        SELECT FROM pg_roles WHERE rolname = current_user
          AND NOT (rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb OR rolreplication)
          AND NOT EXISTS (SELECT FROM pg_auth_members WHERE member = pg_roles.oid)
      )
      AND NOT has_schema_privilege('public', 'CREATE')
      AND NOT EXISTS (
        SELECT FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace
          AND c.relkind IN ('r','p','v') AND has_any_column_privilege(c.oid, 'SELECT')
          AND c.relname NOT IN ('firms', 'advisors', 'model_usage_global', 'v_positions')
          AND c.relname NOT IN (SELECT name FROM tenant_tables)
      )
      AND NOT EXISTS (
        SELECT FROM tenant_tables t
        LEFT JOIN pg_class c ON c.relnamespace = 'public'::regnamespace AND c.relname = t.name
        WHERE c.oid IS NULL OR NOT c.relrowsecurity OR NOT c.relforcerowsecurity
          OR NOT EXISTS (SELECT FROM pg_policy WHERE polrelid = c.oid AND polname = 'tenant_isolation')
          OR EXISTS (SELECT FROM pg_policy WHERE polrelid = c.oid AND polpermissive AND polname <> 'tenant_isolation')
      )
      AND EXISTS (
        SELECT FROM pg_class WHERE oid = 'public.v_positions'::regclass
          AND 'security_invoker=true' = ANY(reloptions)
      )
      AND NOT EXISTS (
        SELECT FROM pg_class c
        WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r','p','v')
          AND c.relname NOT IN ('advisor_computed_results','advisor_chat_requests',
                                'model_usage_global','advisor_model_usage','agent_turns')
          AND (has_table_privilege(c.oid, 'DELETE, TRUNCATE, TRIGGER')
               OR has_any_column_privilege(c.oid, 'INSERT, UPDATE'))
      )
      AND EXISTS (SELECT FROM public.model_usage_global WHERE singleton)
      AND (SELECT count(*) = 1 AND bool_and(is_synthetic AND firm_id = 'firm_atlantic_wealth') FROM public.firms)
      AND (SELECT count(*) = 2 AND bool_and(
             (advisor_id IN ('adv_sarah','adv_marcus') AND pg_input_is_valid(auth_subject, 'uuid'))
             OR (advisor_id = 'adv_marcus' AND auth_subject = 'advisor-marcus')
           ) FROM public.advisors) AS warehouse,
      EXISTS (SELECT FROM pg_extension WHERE extname = 'vector') AS retrieval`);
}

// Check actual visibility without the query helpers' explicit tenant filters.
// The test must fail if RLS silently exposes a second advisor's rows.
export async function checkPortfolioBooks(pool: Pool, demoSubject: string, secondSubject?: string) {
  const firmId = "firm_atlantic_wealth";
  for (const [advisorId, subject] of [
    ["adv_sarah", demoSubject], ["adv_marcus", secondSubject ?? "advisor-marcus"],
  ] as const) {
    const valid = await withTenantContext(pool, { firmId, advisorId }, async client => {
      const { rows } = await client.query<{ valid: boolean }>(`
        SELECT EXISTS (SELECT FROM advisors WHERE advisor_id = $1 AND firm_id = $2 AND auth_subject = $3)
          AND NOT EXISTS (SELECT FROM households WHERE advisor_id <> $1 OR firm_id <> $2)
          AND NOT EXISTS (SELECT FROM v_positions WHERE advisor_id <> $1 OR firm_id <> $2)
          AND EXISTS (SELECT FROM households WHERE household_id = 'hh_priya_nair') = ($1 = 'adv_sarah')
          AND EXISTS (SELECT FROM v_positions p JOIN accounts a USING (account_id)
                      WHERE p.symbol = 'MSFT' AND a.status = 'active') AS valid`,
        [advisorId, firmId, subject]);
      return rows[0]?.valid;
    }, { role: "", readOnly: true, statementTimeoutMs: 5000 });
    if (!valid) return false;
  }
  return true;
}
