import { expect, test, type Page } from "@playwright/test";
import axe from "axe-core";

async function send(page: Page, question: string) {
  const input = page.getByRole("textbox", { name: "Message" });
  await input.fill(question);
  await page.getByRole("button", { name: "Send", exact: true }).click();
}

test.beforeEach(async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "New conversation" }).click();
  await expect(page).toHaveURL(/\?thread=[a-f0-9-]+/);
});

test("streams, opens a source, preserves tab state and reloads the saved conversation", async ({ page }) => {
  await send(page, "Pull up Priya Nair's profile.");
  await expect(page.getByText(/Checking/)).toBeVisible();
  await expect(page.getByRole("button", { name: "Stop", exact: true })).toBeVisible();
  const chip = page.getByRole("button", { name: /Open Client source hh_priya_nair/ });
  await chip.click();
  const drawer = page.getByRole("dialog", { name: "Client household" });
  await expect(drawer).toBeVisible();
  await expect(drawer.getByText("Priya Nair", { exact: true })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(chip).toBeFocused();
  await expect(page.getByRole("button", { name: "Stop", exact: true })).toHaveCount(0);
  await page.getByRole("tab", { name: "Metrics" }).click();
  await expect(page.getByLabel("Time range")).toBeVisible();
  await expect(page.getByText("p50 time to first token")).toBeVisible({ timeout: 20_000 });
  await page.getByRole("tab", { name: "Chat", exact: true }).click();
  await expect(chip).toBeVisible();
  await page.reload();
  await expect(page.getByText("Pull up Priya Nair's profile.", { exact: true })).toBeVisible();
  await expect(chip).toBeVisible();
});

test("stops generation and returns focus to the composer", async ({ page }) => {
  await send(page, "Stream slowly so I can stop");
  await expect(page.getByText(/Starting the answer/)).toBeVisible();
  await page.getByRole("button", { name: "Stop", exact: true }).click();
  await expect(page.getByText("Stopped", { exact: true })).toBeVisible();
  await expect(page.getByRole("textbox", { name: "Message" })).toBeFocused();
  await expect(page.getByRole("button", { name: "Send", exact: true })).toBeVisible();
});

test("approves a real proposal and displays the committed audit entry", async ({ page }) => {
  await send(page, "Prepare a follow-up task for Priya Nair.");
  const card = page.getByRole("article", { name: /proposal for Priya Nair/i });
  const decision = page.waitForResponse((response) => /\/api\/proposals\/.+\/approve$/.test(response.url()) && response.ok());
  await card.getByRole("button", { name: "Approve", exact: true }).click();
  const result = await (await decision).json();
  await page.getByRole("tab", { name: "Proposals" }).click();
  await expect(page.getByRole("heading", { name: /Append-only audit log/ })).toBeVisible();
  await expect(page.getByRole("row").filter({ hasText: result.auditEntry.targetId }).filter({ hasText: "create_task_approved" })).toBeVisible();
});

test("keeps the chat within a mobile viewport and checks accessibility", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await expect(page.getByRole("textbox", { name: "Message" })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
  await page.addScriptTag({ content: axe.source });
  const result = await page.evaluate(() => window.axe.run(document.body, {
    runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"] },
  }));
  expect(result.violations.map((violation) => ({ id: violation.id, targets: violation.nodes.map((node) => node.target) }))).toEqual([]);
});
