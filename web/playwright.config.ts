import { resolve } from "node:path";
import { defineConfig } from "@playwright/test";

const root = resolve(import.meta.dirname, "..");

export default defineConfig({
  testDir: "./e2e",
  workers: 1,
  use: { baseURL: "http://127.0.0.1:4173", browserName: "chromium", trace: "retain-on-failure" },
  webServer: [
    {
      command: "node scripts/smoke/fake-anthropic.mjs",
      cwd: root,
      url: "http://127.0.0.1:9999/health",
      env: { PORT: "9999", FAKE_PAUSE_MS: "275" },
    },
    {
      command: "npm run start --workspace agent",
      cwd: root,
      url: "http://127.0.0.1:8787/api/ready",
      env: {
        AUTH_MODE: "none", PORT: "8787", HOST: "127.0.0.1",
        ANTHROPIC_API_KEY: "sk-ant-playwright-fake-key",
        ANTHROPIC_BASE_URL: "http://127.0.0.1:9999", RETRIEVAL_MODE: "local",
      },
    },
    {
      command: "npm run dev -- --host 127.0.0.1 --port 4173 --strictPort",
      cwd: resolve(root, "web"),
      url: "http://127.0.0.1:4173",
    },
  ],
});
