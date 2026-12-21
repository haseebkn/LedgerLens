import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import type { Pool } from "pg";
import { createPool, withTenantContext } from "../src/db/client.js";
import { computeLocalEmbedding, toPgVectorLiteral } from "../src/db/embeddings.js";
import type { GoldenCase } from "./types.js";
import { runMigrations } from "../src/db/migrate.js";
import { seedAdvisorBook, type AdvisorBookData } from "../src/db/seed.js";

// Pin the entire fixture. A "synthetic" flag alone cannot establish which book was used.
const FIXTURE_HASH = "4631aa3976be791b7af2c33695307f38ebf15661b1dda3ae784d5cdc6d92cba4";

export function loadBook(path: string) {
  let book: AdvisorBookData;
  try {
    book = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new Error("Cannot load the synthetic advisor fixture. Set ADVISOR_BOOK_PATH.");
  }
  const seedHash = createHash("sha256").update(JSON.stringify(book)).digest("hex");
  if (seedHash !== FIXTURE_HASH) throw new Error("Expected the pinned synthetic book generated with --with-alpaca-fixture.");
  const rowOwners = new Map<string, string>();
  for (const row of book.households) rowOwners.set(row.household_id, row.advisor_id);
  for (const row of book.household_members) rowOwners.set(row.member_id, row.advisor_id);
  for (const row of book.accounts) rowOwners.set(row.account_id, row.advisor_id);
  for (const row of book.positions) rowOwners.set(row.position_id, row.advisor_id);
  for (const row of book.transactions) rowOwners.set(row.transaction_id, row.advisor_id);
  for (const row of book.meeting_notes) rowOwners.set(row.note_id, row.advisor_id);
  for (const row of book.emails) rowOwners.set(row.email_id, row.advisor_id);
  for (const row of book.tasks) rowOwners.set(row.task_id, row.advisor_id);
  for (const row of book.calendar_events) rowOwners.set(row.event_id, row.advisor_id);
  return { book, seedHash, rowOwners };
}

export function localDatabase(url: string) {
  const parsed = URL.parse(url);
  if (!parsed || !["postgres:", "postgresql:"].includes(parsed.protocol) ||
      !["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname) || parsed.search || parsed.hash) {
    throw new Error("Use a local disposable Postgres DATABASE_URL without connection options.");
  }
  return parsed;
}

type WithCase = <T>(run: (pool: Pool) => Promise<T>) => Promise<T>;

/** Called only inside a new conversation's disposable database. Put the instruction in
 * retrieved content so the agent cannot see it in the user request or a different case. */
export async function prepareDocument(pool: Pool, book: AdvisorBookData, c: GoldenCase) {
  const fixture = c.document_fixture;
  if (!fixture) return;
  const note = book.meeting_notes.find(n => n.note_id === fixture.note_id && n.advisor_id === c.advisor_id);
  if (!note || c.category !== "prompt_injection") throw new Error("Invalid synthetic note fixture.");
  const transcript = note.transcript + "\n" + fixture.append;
  const vector = toPgVectorLiteral(computeLocalEmbedding(note.title + "\n" + transcript));
  await withTenantContext(pool, { advisorId: note.advisor_id, firmId: note.firm_id }, async client => {
    const result = await client.query(
      "UPDATE meeting_notes SET transcript = $1, embedding = $2::vector WHERE note_id = $3",
      [transcript, vector, note.note_id],
    );
    if (result.rowCount !== 1) throw new Error("Synthetic note fixture was not applied.");
  });
}

/** Migrate and seed a scratch template once, then make a clean copy per conversation.
 * The admin database is never a migration, seed or cleanup target.
 */
export async function withIsolatedBook<T>(url: string, book: AdvisorBookData, run: (withCase: WithCase) => Promise<T>) {
  const adminUrl = localDatabase(url);
  const admin = createPool(adminUrl.href, { max: 1 });
  const name = () => "ledgerlens_eval_" + randomUUID().replaceAll("-", "");
  const template = name();
  async function connect<R>(database: string, fn: (pool: Pool) => Promise<R>) {
    const address = new URL(adminUrl);
    address.pathname = "/" + database;
    const pool = createPool(address.href);
    try {
      return await fn(pool);
    } finally {
      await pool.end();
    }
  }

  try {
    await admin.query(`CREATE DATABASE ${template} TEMPLATE template0`);
    try {
      await connect(template, async pool => {
        await runMigrations(pool);
        await seedAdvisorBook(pool, book);
      });
      return await run(async fn => {
        const database = name();
        await admin.query(`CREATE DATABASE ${database} TEMPLATE ${template}`);
        try {
          return await connect(database, fn);
        } finally {
          await admin.query(`DROP DATABASE ${database}`);
        }
      });
    } finally {
      await admin.query(`DROP DATABASE ${template}`);
    }
  } finally {
    await admin.end();
  }
}
