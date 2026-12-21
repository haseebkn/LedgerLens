import { expect, test, type Page } from "@playwright/test";

test("search MSFT households, review Priya's portfolio, and reopen its evidence", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "New conversation", exact: true }).click();
  await page.getByRole("button", { name: "Which clients hold MSFT?" }).click();
  await page.getByRole("button", { name: /Open Computed source computed_clients_/ }).click();
  const drawer = page.getByRole("dialog");
  await expect(drawer.getByRole("cell", { name: "Priya Nair", exact: true })).toBeVisible();
  await expect(drawer.getByRole("cell", { name: "Owen Gallagher", exact: true })).toHaveCount(0);
  await drawer.getByRole("button", { name: "Close source" }).click();

  await page.getByRole("textbox", { name: "Message" }).fill("Prepare a portfolio review for Priya Nair.");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  const reviewCitation = page.getByRole("button", { name: /Open Computed source computed_review_/ });
  // Wait for the turn to finish saving before returning to the conversation.
  await expect(reviewCitation).toBeVisible();
  const reviewId = await reviewCitation.getAttribute("title");
  await expect(page.getByRole("button", { name: "Stop", exact: true })).toHaveCount(0);
  await page.reload();
  await reviewCitation.click();
  await expect(drawer.getByText("Priya Nair", { exact: true })).toBeVisible();
  await expect(drawer.getByRole("cell", { name: "MSFT", exact: true })).toBeVisible();
  const total = Number(await drawer.locator("dt").filter({ hasText: /^total_aum$/ }).locator("+ dd").innerText());
  expect(total).toBeGreaterThan(0);
  await drawer.getByRole("button", { name: "Close source" }).click();
  await expect(page.getByRole("log")).toContainText(total.toLocaleString("en-US", { style: "currency", currency: "USD" }));
  await expect(page.getByRole("log")).toContainText("Harbour Clearing");
  await expect(page.getByRole("log")).toContainText("Northstar Custody");
  await page.getByRole("button", { name: /Open Position source pos_/ }).click();
  await expect(drawer).toContainText("MSFT");
  await drawer.getByRole("button", { name: "Close source" }).click();

  await page.getByRole("textbox", { name: "Message" }).fill("What was that same portfolio total?");
  const frames = await sendAndCapture(page);
  const eventTypes = frames.split("\n").filter((line) => line.startsWith("data: "))
    .map((line) => JSON.parse(line.slice(6)).type);
  expect(eventTypes).toContain("done");
  for (const unexpected of ["tool_call", "citation_warning", "error"]) expect(eventTypes).not.toContain(unexpected);
  await expect(page.getByRole("log")).toContainText(`The previous review total was ${total.toLocaleString("en-US", { style: "currency", currency: "USD" })}`);
  await expect(reviewCitation).toHaveCount(2);
  expect(await reviewCitation.last().getAttribute("title")).toBe(reviewId);
});

async function sendAndCapture(page: Page) {
  // Chromium keeps no body for a response the page reads as a stream, so
  // response.text() on /api/chat fails ("No data found for resource").
  // Fetch this one turn through the route instead: the test keeps the
  // finished SSE body and the page receives the same body.
  let settle!: { resolve: (body: string) => void; reject: (error: unknown) => void };
  const followup = new Promise<string>((resolve, reject) => { settle = { resolve, reject }; });
  // Registered (awaited) before the click, so this turn cannot slip past it.
  await page.route("**/api/chat", async (route) => {
    try {
      const response = await route.fetch();
      const body = await response.text();
      await route.fulfill({ response, body });
      settle.resolve(body);
    } catch (error) {
      settle.reject(error);
    }
  }, { times: 1 });
  await page.getByRole("button", { name: "Send", exact: true }).click();
  return followup;
}

for (const interrupted of [false, true]) {
  test(`portfolio tables survive the stream and reload (${interrupted ? "interrupted" : "complete"})`, async ({ page }) => {
    await page.goto("/");
    await page.getByRole("button", { name: "New conversation", exact: true }).click();
    await page.getByRole("textbox", { name: "Message" }).fill(interrupted
      ? "Start the portfolio review for Priya Nair and pause."
      : "Show the portfolio review for Priya Nair as tables.");

    const body = await sendAndCapture(page);
    const events = body.split("\n").filter(line => line.startsWith("data: ")).map(line => JSON.parse(line.slice(6)));
    const deltas = events.filter(event => event.type === "text_delta").map(event => event.text).join("");
    expect(deltas.trim()).toBe("");
    const corrections = events.filter(event => event.type === "text_correction");
    expect(corrections).toHaveLength(1);
    expect(corrections[0]).toMatchObject({ correctionType: "portfolio_render" });
    expect(corrections[0].text).not.toContain("Portfolio tables for");
    expect(events.find(event => event.type === "done")).toMatchObject({ repaired: false });
    expect(events.filter(event => ["error", "citation_warning"].includes(event.type))).toEqual([]);

    const log = page.getByRole("log");
    const tables = log.getByRole("table");
    for (const reload of [false, true]) {
      if (reload) await page.reload();
      if (interrupted) {
        await expect(log).toContainText("Portfolio tables unavailable.");
        await expect(tables).toHaveCount(0);
      } else {
        await expect(tables).toHaveCount(2);
        await expect(tables.first().getByRole("columnheader", { name: "Drift" })).toBeVisible();
        await expect(tables.last().getByRole("columnheader", { name: "Weight (% of total AUM)" })).toBeVisible();
        await expect(tables.last().getByRole("cell", { name: "MSFT", exact: true })).toBeVisible();
      }
      await expect(log).not.toContainText("Portfolio tables for");
      await expect(page.getByRole("button", { name: "Stop", exact: true })).toHaveCount(0);
    }
    if (!interrupted) {
      await tables.last().getByRole("button", { name: /Open Computed source computed_review_/ }).first().click();
      await expect(page.getByRole("dialog")).toContainText("Priya Nair");
    }
  });
}

async function upload(page: Page, name: string, content: string) {
  const isEmail = name.endsWith(".eml");
  await page.getByLabel("Upload .txt, .md, or .eml").setInputFiles({
    name, mimeType: isEmail ? "message/rfc822" : "text/plain", buffer: Buffer.from(content),
  });
  await expect(page.getByRole("textbox", { name: isEmail ? "Raw .eml email contents" : "Meeting transcript" })).toHaveValue(content);
  const stored = page.waitForResponse((response) => new URL(response.url()).pathname === "/api/ingest" && response.request().method() === "POST");
  await page.getByRole("button", { name: "Extract & Propose" }).click();
  const response = await stored;
  expect(response.status()).toBe(201);
  const result = await response.json();
  expect(result.document.householdId).toBe("hh_priya_nair");
  expect(result.proposals).toHaveLength(1);
  expect(result.proposals[0]).toMatchObject({ status: "pending", sources: [result.document.docId] });
  return { id: String(result.proposals[0].proposalId), source: String(result.document.docId) };
}

test("upload a transcript and email, edit and approve the CRM change, reject the task, and inspect the audit trail", async ({ page }) => {
  const household = async () => {
    const res = await page.request.get("/api/rows/hh_priya_nair");
    expect(res.ok()).toBeTruthy();
    return (await res.json()).payload;
  };
  const originalPhone = (await household()).phone;
  const editedPhone = originalPhone === "709-555-0155" ? "709-555-0156" : "709-555-0155";
  await page.goto("/");
  await page.getByRole("tab", { name: "Proposals" }).click();
  const note = await upload(page, "priya-contact.txt", "Priya Nair asked to change her phone to 709-555-0154.");
  expect((await household()).phone).toBe(originalPhone);
  const crm = page.getByRole("article", { name: /CRM Update proposal for Priya Nair/i }).filter({ hasText: note.id });
  await crm.getByRole("button", { name: "Edit", exact: true }).click();
  await crm.getByRole("textbox", { name: "phone" }).fill(editedPhone);
  await crm.getByRole("button", { name: "Save & Approve" }).click();
  await expect(crm).toContainText("approved");
  expect((await household()).phone).toBe(editedPhone);

  const email = await upload(page, "priya-bonds.eml", [
    "From: Priya Nair <priya@example.test>", "To: Sarah <sarah@example.test>",
    "Subject: Bond ladder follow-up", "Content-Type: text/plain; charset=UTF-8", "",
    "Review the municipal bond ladder before our next meeting. Thanks, Priya",
  ].join("\n"));
  const task = page.getByRole("article", { name: /New Task proposal for Priya Nair/i }).filter({ hasText: email.id });
  await task.getByRole("button", { name: "Reject", exact: true }).click();
  await expect(task).toContainText("rejected");

  for (const [action,source,excerpt] of [
    ["crm_update_approved", note.source, "709-555-0154"],
    ["create_task_rejected", email.source, "Review the municipal bond ladder"],
  ]) {
    const citation = page.getByRole("row").filter({ hasText: action }).getByRole("button", { name: new RegExp(source) });
    await citation.click();
    await expect(page.getByRole("dialog")).toContainText(excerpt);
    await page.getByRole("button", { name: "Close source" }).click();
  }
});
