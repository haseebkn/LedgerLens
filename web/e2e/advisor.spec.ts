import { expect, test, type Page } from "@playwright/test";
import axe from "axe-core";

async function newThread(page: Page) {
  const previous = page.url();
  await page.getByRole("button", { name: "New conversation", exact: true }).click();
  await expect(page).not.toHaveURL(previous);
  await expect(page.getByRole("textbox", { name: "Message" })).toBeVisible();
  const id = new URL(page.url()).searchParams.get("thread");
  expect(id).toMatch(/^[a-f0-9-]{36}$/);
  return id!;
}

async function send(page: Page, text: string) {
  await page.getByRole("textbox", { name: "Message" }).fill(text);
  await page.getByRole("button", { name: "Send", exact: true }).click();
}

test.beforeEach(async ({ page }) => { await page.goto("/"); });

test("saves a cited turn and restores both conversations with Back and Forward", async ({ page }) => {
  const first = await newThread(page);
  const posted: string[] = [];
  await page.route("**/api/chat", async route => {
    posted.push(route.request().postDataJSON().thread_id);
    await route.continue();
  }, { times: 1 });
  await send(page, "Which clients hold MSFT?");
  const chip = page.getByRole("button", { name: /Open Computed source computed_clients_/ });
  await expect(chip).toBeVisible();
  await expect(page.getByRole("log")).toHaveAttribute("aria-busy", "false");
  expect(posted).toEqual([first]);
  const input = page.getByRole("textbox", { name: "Message" });
  await input.fill("Draft follow-up");
  await page.getByRole("tab", { name: "Metrics" }).click();
  await expect(page.getByRole("tabpanel", { name: "Metrics" })).toBeVisible();
  await page.getByRole("tab", { name: "Chat", exact: true }).click();
  await expect(input).toHaveValue("Draft follow-up");

  const second = await newThread(page);
  await send(page, "Prepare a portfolio review for Priya Nair.");
  const review = page.getByRole("button", { name: /Open Computed source computed_review_/ });
  await expect(review).toBeVisible();
  await expect(page.getByRole("log")).toHaveAttribute("aria-busy", "false");

  await page.goBack();
  await expect(page).toHaveURL(new RegExp(first));
  await chip.click();
  await expect(page.getByRole("dialog").getByRole("cell", { name: "Priya Nair", exact: true })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(chip).toBeFocused();
  await page.goForward();
  await expect(page).toHaveURL(new RegExp(second));
  await expect(review).toBeVisible();
  await page.reload();
  await expect(review).toBeVisible();
  await expect(chip).toHaveCount(0);
});

test("shows a partial answer, stops an active stream, and returns focus to the composer", async ({ page }) => {
  const id = await newThread(page);
  await send(page, "Stream slowly so I can stop");
  const log = page.getByRole("log");
  await expect(log).toContainText("Starting the answer");
  await expect(log).toHaveAttribute("aria-busy", "true");
  await page.getByRole("button", { name: "Stop", exact: true }).click();
  await expect(log).toContainText("Stopped");
  await expect(page.getByRole("textbox", { name: "Message" })).toBeFocused();
  await expect(log).not.toContainText("Finished the answer");
  await page.reload();
  await expect(page).toHaveURL(new RegExp(id));
  await expect(page.getByRole("textbox", { name: "Message" })).toBeVisible();
  await expect(log).not.toContainText("Starting the answer");
});

test("approves a chat proposal and finds its committed task in the audit log", async ({ page }) => {
  await newThread(page);
  await send(page, "Prepare a follow-up task for Priya Nair.");
  const card = page.getByRole("article", { name: /New Task proposal for Priya Nair/i });
  await expect(card).toContainText("pending");
  const saved = page.waitForResponse(r => new URL(r.url()).pathname.endsWith("/approve") && r.request().method() === "POST");
  await card.getByRole("button", { name: "Approve", exact: true }).click();
  const response = await saved;
  expect(response.ok()).toBe(true);
  const { auditEntry } = await response.json();
  await expect(card).toContainText("approved");
  await page.getByRole("tab", { name: "Proposals" }).click();
  await expect(page.getByRole("row").filter({ hasText: auditEntry.targetId }).filter({ hasText: "create_task_approved" })).toBeVisible();
});

test("keeps advisor controls in the mobile viewport and supports keyboard tab navigation", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await newThread(page);
  const input = page.getByRole("textbox", { name: "Message" });
  await expect(input).toBeInViewport();
  await expect(page.getByRole("button", { name: "Send", exact: true })).toBeInViewport();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
  const chat = page.getByRole("tab", { name: "Chat", exact: true });
  await chat.focus();
  await page.keyboard.press("ArrowRight");
  await expect(page.getByRole("tab", { name: "Metrics" })).toBeFocused();
  await page.keyboard.press("Home");
  await expect(chat).toBeFocused();
  await expect(chat).toHaveAttribute("aria-selected", "true");
  await page.evaluate(axe.source);
  const violations = await page.evaluate(async () => (await window.axe.run(document.body, {
    runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"] },
  })).violations.map(v => ({ id: v.id, targets: v.nodes.map(n => n.target) })));
  expect(violations).toEqual([]);
});
