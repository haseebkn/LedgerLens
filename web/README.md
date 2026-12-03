# LedgerLens web workspace

The React app uses the [agent API](../agent/README.md). Advisor Mode includes saved conversations, client citations, proposal approvals, the audit log, live turn metrics, and evaluation results.

```bash
npm ci
npm run dev --workspace web
```

Open [the local workspace](http://localhost:5173). Vite proxies `/api/*` to the agent on port 8787.

- `npm run test --workspace web` runs component and stream contract tests.
- `npm run lint --workspace web` checks the frontend.
- `npm run build --workspace web` builds the production bundle.
- `npm run test:e2e --workspace web` runs Chromium against the actual advisor app and the fake Anthropic server. Seed Postgres first, set `DATABASE_URL`, `DB_APP_ROLE`, and `DB_RO_ROLE`, run `npm run build --workspace agent`, and install Chromium with `npm exec --workspace web -- playwright install chromium`.

The browser validates incoming frames against the same [Zod schema](../agent/src/streaming-types.ts) used to type the agent's emitted events.
