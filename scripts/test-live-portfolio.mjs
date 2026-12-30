// Against the production guided demo only. Consumes two shared turns.
import { chromium, expect } from "@playwright/test";

const browser = await chromium.launch({ channel: process.env.PORTFOLIO_BROWSER });
try {
  const page = await browser.newPage();
  const errors = [];
  page.on("pageerror", e => errors.push(e.name));
  page.on("response", r => {
    if (r.status() >= 400) errors.push([new URL(r.url()).pathname, r.status()]);
  });
  await page.goto("https://diet428vkdg66.cloudfront.net/live/");
  await page.getByRole("button", { name: "Try the demo" }).click();
  for (const [question, source] of [["Which clients hold MSFT?", "clients"], ["Prepare a portfolio review for Priya Nair.", "review"]]) {
    await page.getByRole("button", { name: question }).click();
    const citation = page.locator('button[aria-label*="computed_' + source + '_"]').first();
    await citation.click({ timeout: 25000 });
    await expect(page.getByRole("dialog")).toContainText(/Priya|hh_priya_nair/i, { timeout: 15000 });
    await page.getByRole("button", { name: "Close source" }).click();
    console.log("Verified guided question and citation", source);
  }
  expect(errors).toEqual([]);
} finally {
  await browser.close();
}
