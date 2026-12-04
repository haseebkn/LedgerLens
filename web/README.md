# Advisor web workspace

The React app uses the [agent API](../agent/README.md) for saved conversations, cited records, proposal decisions and metrics. For a running app and database, use the [advisor quickstart](../README.md#run-the-advisor-demo).

## Using the workspace

In **Chat**, select **New conversation**. Text streams as it arrives. **Stop** ends the turn and returns focus to the message field. Open a citation to inspect a source or computed table, then press Escape to return to the citation. The conversation ID in the URL restores saved turns after reload and through Back and Forward. Switching between workspace tabs preserves the current composer draft.

In **Proposals**, review extracted changes from notes or emails, edit or reject them, and inspect their audit entries. Chat can also present approval cards. **Metrics** reads advisor-scoped turn data. **Evals** displays the latest available report and identifies its suite. The archived personal-finance evaluation is summarized in the [results](../docs/results.md).

## Development and browser checks

Run these commands from the repository root with the agent listening on port 8787. Vite serves the web app on port 5173 and proxies `/api` to the agent.

```sh
npm ci
npm run dev:web
```

Use `npm test --workspace web`, `npm run lint --workspace web` and `npm run build --workspace web` for component tests, lint and the production build. Follow the [Chromium setup](../README.md#test-the-advisor-workflows-in-chromium) for the six browser tests. They run against the built demo through nginx, including a mobile viewport, automated WCAG checks, streaming cancellation, restored conversations, and approval-to-audit journeys. Automated accessibility checks cover the tested screen and states.
