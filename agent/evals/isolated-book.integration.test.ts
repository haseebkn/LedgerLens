import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { expect, it } from "vitest";
import { createPool } from "../src/db/client.js";
import { loadBook, localDatabase, withIsolatedBook } from "./isolated-book.js";

const url = process.env.DATABASE_URL?.trim();
const path = resolve(process.env.ADVISOR_BOOK_PATH ?? "../.demo/advisor_book/book.json");

it.skipIf(!url || !existsSync(path))("isolates two seeded cases and cleans up after a failed case", async () => {
  const {book} = loadBook(path);
  const admin = createPool(localDatabase(url!).href);
  const names = async () => (await admin.query(
    "SELECT datname FROM pg_database WHERE datname ~ '^ledgerlens_eval_[a-f0-9]{32}$' ORDER BY datname",
  )).rows;
  try {
    const before = await names();
    await withIsolatedBook(url!,book,async withCase => {
      const first = await withCase(async pool => {
        const result = await pool.query("SELECT current_database() AS name, count(*) AS n FROM households");
        expect(Number(result.rows[0].n)).toBe(book.households.length);
        await pool.query("CREATE TABLE public.eval_case_marker (id integer)");
        return result.rows[0].name;
      });
      await expect(withCase(async pool => {
        const result = await pool.query("SELECT current_database() AS name, to_regclass('public.eval_case_marker') AS marker");
        expect(result.rows[0].name).not.toBe(first);
        expect(result.rows[0].marker).toBeNull();
        throw new Error("synthetic case interruption");
      })).rejects.toThrow("synthetic case interruption");
    });
    expect(await names()).toEqual(before);
  } finally {
    await admin.end();
  }
}, 90000);
