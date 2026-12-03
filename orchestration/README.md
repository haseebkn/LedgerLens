# Optional Airflow ingestion

Run `astro dev start` from this directory to operate the personal-finance ingestion DAG locally.

## Ingestion recovery

The image installs `pydantic-settings` because extraction imports the shared
`config.settings` module. Astro's base-image hooks install `requirements.txt`;
the Dockerfile keeps Astro's default non-root user. The dbt versions in
`requirements-dbt.txt` are bounded to Core 1.10 and DuckDB adapter 1.10 to support
the repository's generic-test `arguments:` syntax. dbt runs from its own
`/usr/local/airflow/dbt-venv` so its protobuf/OpenTelemetry dependencies cannot
replace Airflow's provider dependencies.

Build the image from this directory:

```powershell
docker build -t ledgerlens-airflow:pydantic-settings-20261014 .
```

Extraction and dbt tasks have explicit working directories under the mounted
project. A configured source failure now returns a nonzero exit status, so
Airflow retries it instead of marking incomplete ingestion successful. Scheduled
Google authentication is non-interactive; renew `token.json` locally if Google
returns `invalid_grant`. Plaid `ITEM_LOGIN_REQUIRED` requires reconnecting the
existing sandbox Item through Link update mode.

Do not resume the live scheduler until those connections pass an extraction
check. Keep the existing Airflow PostgreSQL and log volumes: they retain prior
run history and pending retries. Port 8080 is occupied by another project on
this machine, so select an unused local UI port when resuming Astro.

Private recovery logs and fixture verification data live under
`tmp/airflow-recovery/` in the parent project and are ignored by Git. Fixture runs
are separate from live-provider verification and disable S3 uploads.

Verified October 14, 2026: image `ledgerlens-airflow:pydantic-settings-20261014`
imports the shared settings, all extractors, and the DAG; 56 relevant ingestion
and DAG tests pass in that image. A real scheduler-created fixture run
(`scheduled__2026-10-13T00:00:00+00:00`) completed all three tasks successfully,
including 10 dbt models and 22 data tests. S3 was unconfigured and its task took
the explicit no-upload path. This does not establish successful live Calendar
or Plaid ingestion: they returned `invalid_grant` and `ITEM_LOGIN_REQUIRED`,
respectively. Live Alpaca paper extraction succeeded. Authentication renewal was
deferred by the user, and the live scheduler remains stopped.

The dbt environment passes `pip check`. Airflow's original Astro 11.3.0 base
retains its pre-existing `gcloud-aio-auth` / `cryptography` version warning; the
recovery does not introduce additional provider dependency conflicts.
