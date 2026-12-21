// Populated upgrade rehearsal on an empty, disposable local database or CI service.
import assert from "node:assert/strict";
import { writeFileSync, copyFileSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { createPool } from "../agent/src/db/client.ts";
import { runMigrations } from "../agent/src/db/migrate.ts";
import { seedAdvisorBook } from "../agent/src/db/seed.ts";

const temp = process.env.LEDGERLENS_UPGRADE_TEMP;
assert.ok(temp && new URL(process.env.DATABASE_URL).hostname === "127.0.0.1");
assert.equal(process.env.ADVISOR_BOOK_PATH, join(temp, "book.json"));
const pool = createPool(process.env.DATABASE_URL);
try {
  const initial = await pool.query("SELECT to_regclass('public.schema_migrations') AS existing");
  assert.equal(initial.rows[0].existing, null, "Requires an empty disposable database");
  const source = join(import.meta.dirname, "../agent/src/db/migrations");
  const legacy = join(temp, "legacy");
  mkdirSync(legacy);
  const upgrade = "011_owner_keys.sql";
  const expected = readdirSync(source).filter(file => file.endsWith(".sql") && file >= upgrade).sort();
  for (const file of readdirSync(source).filter(name => name.endsWith(".sql") && name < "010")) {
    copyFileSync(join(source, file), join(legacy, file));
  }
  assert.equal((await runMigrations(pool, legacy)).length, 9);
  const counts = await seedAdvisorBook(pool, JSON.parse(readFileSync(process.env.ADVISOR_BOOK_PATH, "utf8")));
  assert.equal(counts.households, 60);
  // Rehearse a legacy install with data on both sides of the tenant boundary.
  for (const [table, column] of [["meeting_notes","title"],["emails","subject"]]) {
    const result = await pool.query(`UPDATE ${table} SET ${column} = CASE
      WHEN ctid IN (SELECT DISTINCT ON (advisor_id) ctid FROM ${table} ORDER BY advisor_id, ctid)
      THEN 'Flagged document' ELSE 'Ordinary document' END`);
    assert.ok(result.rowCount > 2);
  }
  const receipts = await pool.query(`INSERT INTO ingest_receipts(firm_id,advisor_id,request_key,request_hash,response)
    SELECT firm_id,advisor_id,gen_random_uuid(),'legacy',
      jsonb_build_object('document',jsonb_build_object('title','ordinary'),
        'extraction', jsonb_build_object('injectionDetected',flag,'detail','legacy-text'),
        'proposals',jsonb_build_array('fixture'))
    FROM advisors CROSS JOIN (VALUES(true),(false)) AS cases(flag)`);
  assert.ok(receipts.rowCount >= 4);
  async function checkReceipts() {
    const res = await pool.query(`SELECT response, response #>> '{extraction,injectionDetected}' AS flagged
      FROM ingest_receipts WHERE request_hash='legacy'`);
    assert.equal(res.rowCount,receipts.rowCount);
    assert.equal(res.rows.filter(row=>row.flagged==="true").length,receipts.rowCount/2);
    for (const {response,flagged} of res.rows) {
      if (flagged==="true") {
        assert.deepEqual(response.proposals,[]);
        assert.equal(response.document.title,"Flagged document");
        assert.ok(!JSON.stringify(response).includes("legacy-text"));
      } else {
        assert.equal(response.extraction.detail,"legacy-text");
        assert.deepEqual(response.proposals,["fixture"]);
        assert.equal(response.document.title,"ordinary");
      }
    }
  }
  const owner = "ll_upgrade_" + process.pid;
  await pool.query("CREATE ROLE " + owner + " NOSUPERUSER NOBYPASSRLS");
  await pool.query("GRANT USAGE, CREATE ON SCHEMA public TO " + owner);
  await pool.query("GRANT SELECT ON firms, advisors TO " + owner);
  for (const table of ["meeting_notes","emails","ingest_receipts","schema_migrations"]) {
    await pool.query("ALTER TABLE " + table + " OWNER TO " + owner);
  }
  async function applyAsOwner(filename) {
    copyFileSync(join(source, filename), join(legacy, filename));
    const single = createPool(process.env.DATABASE_URL, {max:1});
    try {
      await single.query("SET ROLE " + owner);
      const role = await single.query("SELECT current_user AS effective,rolsuper,rolbypassrls,row_security_active('meeting_notes') AS active FROM pg_roles WHERE rolname=current_user");
      assert.deepEqual(role.rows[0],{effective:owner,rolsuper:false,rolbypassrls:false,active:true});
      assert.deepEqual(await runMigrations(single, legacy), [filename]);
    } finally { await single.end(); }
  }
  await applyAsOwner("010_document_flags.sql");
  async function flags(expected) {
    for (const [table,field] of [["meeting_notes","title"],["emails","subject"]]) {
      const r = await pool.query(`SELECT advisor_id,
        count(*) FILTER(WHERE ${field}='Flagged document')::int AS markers,
        count(*)::int AS n, bool_and(injection_detected = ($1 AND ${field}='Flagged document')) AS ok
        FROM ${table} GROUP BY advisor_id`,[expected]);
      assert.ok(r.rows.length >= 2 && r.rows.every(row=>row.n>1 && row.markers===1 && row.ok),table);
    }
  }
  await flags(false);
  await pool.query("INSERT INTO firms (firm_id,name,is_synthetic) VALUES ('firm_other','Test',true)");
  await pool.query("INSERT INTO proposals(proposal_id,firm_id,advisor_id,household_id,kind,summary,model,trace_id) SELECT 'prop_upgrade',firm_id,advisor_id,household_id,'create_task','fixture','fixture','fixture' FROM households WHERE household_id='hh_priya_nair'");
  const checks = {
    households:"household_advisor_fk", accounts:"accounts_owner_fk", household_members:"household_members_owner_fk",
    meeting_notes:"meeting_notes_owner_fk", emails:"emails_owner_fk", calendar_events:"calendar_events_owner_fk",
    tasks:"tasks_owner_fk", proposals:"proposals_owner_fk", positions:"positions_owner_fk", transactions:"transactions_owner_fk"
  };
  const damage = table => pool.query("UPDATE " + table +
    " SET firm_id='firm_other' WHERE ctid=(SELECT ctid FROM " + table + " LIMIT 1)");
  await pool.query("ALTER TABLE advisors OWNER TO " + owner);
  for (const table of Object.keys(checks)) await pool.query("ALTER TABLE " + table + " OWNER TO " + owner);
  for (const [table,constraint] of Object.entries(checks)) {
    assert.equal((await damage(table)).rowCount,1,table);
    for (const elevated of [true,false]) {
      console.log("Verifying rollback",constraint,elevated ? "admin":"restricted owner");
      await assert.rejects(elevated ? runMigrations(pool) : applyAsOwner(upgrade),
        error => error.cause?.code==="23503" && error.cause.constraint===constraint);
      assert.equal((await pool.query("SELECT 1 FROM pg_constraint WHERE conname='advisor_firm_key'")).rowCount,0);
      assert.equal((await pool.query("SELECT 1 FROM schema_migrations WHERE version=$1",[upgrade])).rowCount,0);
    }
    const repaired = await pool.query("UPDATE " + table +
      " t SET firm_id=a.firm_id FROM advisors a WHERE a.advisor_id=t.advisor_id AND t.firm_id='firm_other'");
    assert.equal(repaired.rowCount,1);
    console.log("Rollback (admin and restricted owner) and fixture repair:",constraint);
  }
  await applyAsOwner(upgrade);
  // Insert a fresh parent key so a child FK cannot reject the change first.
  for (const [table,constraint] of Object.entries(checks)) {
    const key = {households:"household_id",accounts:"account_id"}[table];
    const invalid = key ? pool.query("INSERT INTO " + table +
      " SELECT (jsonb_populate_record(NULL::" + table + ", to_jsonb(t) || $1::jsonb)).* FROM " +
      table + " t LIMIT 1",[JSON.stringify({firm_id:"firm_other",[key]:"invalid_fixture"})]) : damage(table);
    await assert.rejects(invalid, {code:"23503",constraint});
  }
  console.log("All ten owner constraints reject inconsistent privileged writes.");
  await applyAsOwner("012_repair_document_flags.sql");
  await flags(true);
  await checkReceipts();
  console.log("Legacy 010 missed both tenants under FORCE RLS. Repair flagged both tenants as a non-bypass table owner.");
  // Fail 013 independently of 011, then correct the fixture and retry.
  await pool.query("INSERT INTO advisor_chat_requests(firm_id,advisor_id,request_key,request_hash) VALUES ('firm_other','adv_sarah',gen_random_uuid(),'fixture')");
  for (const table of ["audit_log","agent_turns","threads","advisor_computed_results","advisor_chat_requests"])
    await pool.query("ALTER TABLE " + table + " OWNER TO " + owner);
  for (const view of ["v_meeting_notes","v_emails","v_proposals","v_audit_log"])
    await pool.query("ALTER VIEW " + view + " OWNER TO " + owner);
  const extended = "013_extended_owners.sql";
  for (const elevated of [true,false]) {
    await assert.rejects(elevated ? runMigrations(pool) : applyAsOwner(extended),
      error => error.cause?.code==="23503" && error.cause.constraint==="advisor_chat_requests_advisor_fk");
    assert.equal((await pool.query("SELECT 1 FROM pg_constraint WHERE conname='audit_log_advisor_fk'")).rowCount,0);
    assert.equal((await pool.query("SELECT 1 FROM schema_migrations WHERE version=$1",[extended])).rowCount,0);
  }
  await pool.query("DELETE FROM advisor_chat_requests WHERE firm_id='firm_other'");
  await applyAsOwner(extended);
  await applyAsOwner("014_validate_owners.sql");
  for (const table of ["meeting_notes","emails","proposals","audit_log","v_meeting_notes","v_emails","v_proposals","v_audit_log"]) {
    const access = await pool.query("SELECT has_any_column_privilege('ledgerlens_ro',$1,'SELECT') AS allowed",[table]);
    assert.equal(access.rows[0].allowed,false,table);
  }
  const pending = expected.filter(name=>name>"014_validate_owners.sql");
  assert.deepEqual(await runMigrations(pool), pending);
  const versions = (await pool.query("SELECT version FROM schema_migrations ORDER BY version")).rows.map(r=>r.version);
  assert.deepEqual(versions, readdirSync(source).filter(file=>file.endsWith(".sql")).sort());
  await flags(true);
  await assert.rejects(pool.query("UPDATE positions SET snapshot_of=(SELECT position_id FROM positions WHERE account_id<>p.account_id LIMIT 1) FROM (SELECT position_id AS pid,account_id FROM positions WHERE snapshot_of IS NULL LIMIT 1) p WHERE positions.position_id=p.pid"),
    {code:"23503",constraint:"snapshot_owner_fk"});
  assert.deepEqual(await runMigrations(pool), []);
  const audit = id => pool.query("INSERT INTO audit_log(audit_id,firm_id,advisor_id,proposal_id,action,actor_id,target_table,target_id,diff_json,model,trace_id) SELECT 'audit_fixture',firm_id,advisor_id,'prop_upgrade','fixture',advisor_id,'tasks','task_fixture','{}','fixture','fixture' FROM advisors WHERE advisor_id=$1",[id]);
  await assert.rejects(audit("adv_marcus"), {code:"23503",constraint:"audit_proposal_owner_fk"});
  assert.equal((await audit("adv_sarah")).rowCount,1);
  const summary = {versions,households:counts.households,rollbackChecks:[...Object.values(checks),"advisor_chat_requests_advisor_fk"],
    roles:["admin","restricted-owner"],receiptChecks:receipts.rowCount,ordinaryAndFlagged:true,
    restrictedViewsAndTables:8,idempotent:true};
  if (process.env.UPGRADE_REPORT) writeFileSync(process.env.UPGRADE_REPORT,JSON.stringify(summary,null,2));
  console.log("Populated upgrade, invalid fixture rollback, corrected retry, idempotence and enforcement passed.");
} finally {
  await pool.end();
}
