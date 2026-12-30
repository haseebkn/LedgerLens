import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { chromium, expect } from "@playwright/test";

const file = new URL("../dist/portfolio/index.html", import.meta.url);
const hosted = process.argv.includes("--hosted");
const target = hosted ? "https://diet428vkdg66.cloudfront.net/" : file.href;
const html = readFileSync(file, "utf8");
assert.doesNotMatch(html, /%%(CSS|JS|DATA)%%|https?:\/\/|postgres(?:ql)?:\/\/|auth_subject|account_number|@example|Bearer |\/api\//i);

const browser = await chromium.launch({ channel: process.env.PORTFOLIO_BROWSER });
try {
  const page = await browser.newPage({ offline: !hosted });
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  page.on("console", msg => { if (msg.type() === "error") errors.push(msg.text()); });
  page.on("request", request => { if (request.url() !== target) errors.push(request.url()); });
  for (const width of [1280, 768, 390, 320]) {
    await page.setViewportSize({ width, height: 850 });
    const fits = async () => assert.ok(await page.evaluate(() =>
      document.documentElement.scrollWidth <= innerWidth && [...document.querySelectorAll(".card, .balance, #grid")]
        .every(node => node.scrollWidth <= node.clientWidth + 1)), "Overflow at " + width);
    const response = await page.goto(target);
    if (hosted) {
      assert.equal(response.status(), 200);
      assert.equal(response.headers()["x-content-type-options"], "nosniff");
      assert.ok((await response.body()).equals(Buffer.from(html)), "Published HTML differs from the local build");
    }
    const rows = page.locator("#grid tbody tr");
    const search = page.getByRole("searchbox");
    const source = page.getByRole("button", { name: /View source/ });
    const dialog = page.getByRole("dialog");
    await expect(rows).toHaveCount(6);
    await expect(page.locator(".balance")).toContainText("457,821.00");
    await expect(page.locator(".allocation")).toContainText("+3.55 pp");
    await fits();
    await search.fill("msft");
    await expect(rows).toHaveCount(1);
    await expect(rows).toContainText("110,625.00");
    await source.click();
    await expect(dialog).toContainText("computed_review_");
    await expect(dialog).toContainText("457,821.00");
    await expect(dialog).toContainText("Northstar Custody");
    await page.keyboard.press("Escape");
    await expect(source).toBeFocused();
    await page.getByRole("button", { name: "Which clients hold MSFT?" }).click();
    await fits();
    await expect(rows).toHaveCount(12);
    await expect(rows.first()).toContainText("Priya Nair");
    await page.getByRole("button", { name: /MSFT value/ }).click();
    await expect(rows.last()).toContainText("Priya Nair");
    await search.fill("no match");
    await expect(rows).toHaveCount(0);
    await expect(page.locator(".empty")).toBeVisible();
    await search.fill("PRIYA");
    await expect(rows).toHaveCount(1);
    await source.click();
    await expect(dialog).toContainText("computed_clients_");
    await expect(dialog.locator("tbody tr")).toHaveCount(12);
    await dialog.getByRole("button", { name: "Close dialog" }).click();
    await page.getByRole("button", { name: /Priya Nair ↗/ }).click();
    await expect(rows).toHaveCount(6);
    await page.getByRole("button", { name: /How it works/ }).click();
    await expect(dialog).toContainText("saved snapshot");
    assert.deepEqual(errors, []);
    console.log((hosted ? "Hosted" : "Offline") + " questions, citations, filters and layout passed at " + width + "px.");
  }
  await page.close();
} catch (error) {
  console.error(error);
  throw error;
} finally {
  await browser.close();
}
