# Optional personal-finance ingestion

The Airflow DAG extracts Alpaca, Plaid and Google Calendar data, builds the DuckDB warehouse with dbt and can copy the result to S3. The local advisor demo seeds its own Postgres book. It can run independently of Airflow and provider accounts. [Advisor quickstart](../README.md#run-the-advisor-demo)

## Running the DAG

The [financial context DAG](dags/financial_context_dag.py) runs daily with one active run. Its three tasks execute extraction, dbt transformation and optional S3 sync in that order. It skips the upload when `AWS_S3_BUCKET` is unset. Only enable the provider connections and sync destination you intend to use.

1. Prepare the personal-finance configuration from the [root environment template](../.env.example) and the mounts in the [Compose override](docker-compose.override.yml). Store provider credentials outside Git.
2. With the Astro CLI installed, run `astro dev start` from `orchestration/`. Use an available local port if the advisor demo already occupies 8080.
3. In Airflow, open `financial_communication_context_engine`. Inspect the extract task before the dbt build, and review the sync task’s destination before enabling uploads.

## Dependencies and recovery

The image installs `pydantic-settings` for the shared extractor settings. dbt runs in its own virtual environment so its dependencies stay separate from Airflow providers. A configured source failure returns a nonzero exit code and triggers the task’s retry policy. Renew the local Google authorization for `invalid_grant`, or reconnect the existing Plaid sandbox Item when Plaid reports `ITEM_LOGIN_REQUIRED`. Keep the Airflow metadata and log volumes when troubleshooting retries.

CI checks DAG imports using Airflow’s DagBag. It exercises the DAG definition with fixtures. Verify live provider authentication separately when scheduling a real ingestion run.
