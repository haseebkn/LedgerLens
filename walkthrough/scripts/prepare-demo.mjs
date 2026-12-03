import {cpSync, mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {execFileSync} from 'node:child_process';
const root = resolve(import.meta.dirname, '../..');
const demo = resolve(root, '.demo/walkthrough');
mkdirSync(demo, {recursive:true});
cpSync(resolve(root,'tests/fixtures/raw'), resolve(demo,'raw'), {recursive:true});
const transactions = resolve(demo,'raw/plaid/transactions/2026-01-01/transactions_fixture.json');
const envelope = JSON.parse(readFileSync(transactions,'utf8'));
const examples = [
  ['2026-01-05','Green Market',64.20,['Food and Drink','Groceries']],
  ['2026-01-08','City Transit',22,['Transportation','Public Transit']],
  ['2026-01-12','Neighborhood Books',35,['Shopping','Books']],
  ['2026-01-15','Internet Provider',60,['Utilities','Internet']],
  ['2026-01-18','Corner Coffee Shop',9.75,['Food and Drink','Coffee Shop']],
  ['2026-01-22','Hardware Outlet',48,['Shopping','Hardware']],
  ['2026-01-27','Rock Gym',22,['Entertainment','Recreation']],
  ['2026-01-28','Payroll Deposit',-2400,['Transfer','Deposit']],
];
envelope.raw_payload.added.push(...examples.map(([date,name,amount,category],i)=>({transaction_id:`demo-txn-${i+3}`,account_id:'fixture-account-1',date,name,amount,category,pending:false})));
writeFileSync(transactions,JSON.stringify(envelope,null,2));
const args = ['run','--rm','--entrypoint','/usr/local/airflow/dbt-venv/bin/dbt',
  '--env','DUCKDB_PATH=/repo/.demo/walkthrough/financial_engine.db',
  '--env','RAW_DATA_ROOT=/repo/.demo/walkthrough/raw',
  '--env','DBT_SEND_ANONYMOUS_USAGE_STATS=false',
  '--mount',`type=bind,source=${root},target=/repo`, '--workdir','/repo/transform',
  'ledgerlens-airflow:pydantic-settings-20261014','build','--full-refresh',
  '--project-dir','/repo/transform','--profiles-dir','/repo/transform',
  '--target-path','/repo/.demo/walkthrough/dbt-target','--log-path','/repo/.demo/walkthrough/dbt-logs'];
execFileSync('docker',args,{stdio:'inherit'});
console.log('Synthetic demo warehouse built; original warehouse unchanged.');
