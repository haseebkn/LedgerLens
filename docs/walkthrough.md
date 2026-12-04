# Walk through the seeded advisor demo

Docker Compose starts the web app, agent and Postgres book. The scripted model accepts the prompts and documents below with no provider key. Start it from the repository root.

```sh
docker compose -p ledgerlens-walkthrough -f docker-compose.advisor.yml -f docker-compose.ci.yml up --build -d --wait --wait-timeout 300 web
```

Use a fresh Compose project name if you have already completed the walkthrough and want an untouched book. A reused volume retains earlier decisions and duplicate intake receipts.

Open [the local app](http://localhost:8080). The seeded local identity is Sarah. The book contains two advisors, so each advisor sees only their own households.

## Follow a cited answer across turns

1. Select **New conversation** and ask **Which clients hold MSFT?** Open the computed client-list citation. The table includes Priya Nair. Press Escape to close the drawer.
2. In the same conversation, ask **Prepare a portfolio review for Priya Nair.** Open the computed review to inspect the total and holdings across Harbour Clearing and Northstar Custody. Open a position citation to inspect the individual MSFT record.
3. Reload the page and ask **What was that same portfolio total?** Compare its amount and computed citation with the preceding review. Open a second conversation and use the browser’s Back and Forward controls to switch between them.

## Turn a meeting note and an email into decisions

1. Open **Proposals**. Upload a UTF-8 file named `priya-contact.txt` containing `Priya Nair asked to change her phone to 709-555-0154.` Select **Extract & Propose**. The pending CRM card shows its source and proposed value.
2. Select **Edit**, change the phone to `709-555-0155` and choose **Save & Approve**. In the audit log, open the source on the `crm_update_approved` row. The original note still reads `709-555-0154`, so the source and the advisor’s edited decision can be compared.
3. Upload a file named `priya-bonds.eml` with the following contents. Select **Extract & Propose**. Check the pending task and choose **Reject**. Open its source from the `create_task_rejected` audit row.

```text
From: Priya Nair <priya@example.test>
To: Sarah <sarah@example.test>
Subject: Bond ladder follow-up
Content-Type: text/plain; charset=UTF-8

Review the municipal bond ladder before our next meeting. Thanks, Priya
```

The accepted CRM edit and both audit entries persist in this Compose project's named volume. Stop the walkthrough with the following command.

```sh
docker compose -p ledgerlens-walkthrough -f docker-compose.advisor.yml -f docker-compose.ci.yml down
```

For free-form questions using your own Anthropic account, use the [advisor quickstart](../README.md#run-the-advisor-demo). The [results](results.md) list which timings came from the scripted model and which scores came from a live personal-finance evaluation.
