import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, rmdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PoolConfig } from "pg";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { runMigrations } from "../src/db/migrate.js";
import { seedAdvisorBook, type AdvisorBookData } from "../src/db/seed.js";
import { loadBook, localDatabase, withIsolatedBook } from "./isolated-book.js";

const pools: { options: PoolConfig; end: ReturnType<typeof vi.fn> }[] = [];
const query = vi.fn(async (_sql: string) => ({ rows: [] }));
vi.mock("pg", () => ({
  Client: vi.fn(),
  Pool: class {
    constructor(readonly options: PoolConfig) { pools.push(this); }
    query(sql: string) {
      if (this !== pools[0]) throw new Error("Only the admin pool should handle database DDL");
      return query(sql);
    }
    end = vi.fn(async () => {});
  },
}));
vi.mock("../src/db/migrate.js", () => ({ runMigrations: vi.fn() }));
vi.mock("../src/db/seed.js", () => ({ seedAdvisorBook: vi.fn() }));

const url = "postgresql://operator@localhost:5433/existing_book";
const book = {} as AdvisorBookData;
const statements = () => query.mock.calls.map(([sql]) => sql);
const databaseAt = (index: number) => new URL(pools[index]!.options.connectionString!).pathname.slice(1);

beforeEach(() => {
  pools.length = 0;
  vi.clearAllMocks();
});

describe("local evaluation isolation", () => {
  it.each(["localhost", "127.0.0.1", "[::1]"])("accepts a loopback Postgres URL on %s", host => {
    expect(localDatabase(`postgres://${host}/postgres`).hostname).toBe(host);
  });

  it.each([
    "not a URL", "https://localhost/book", "postgres://localhost.example.org/book",
    "postgres://localhost@db.example.org/book", "postgres://localhost/book?host=db.example.org",
    "postgres://localhost/book#fragment",
  ])("rejects %s before opening any pool", async address => {
    await expect(withIsolatedBook(address, book, vi.fn())).rejects.toThrow(/local disposable/);
    expect(pools).toHaveLength(0);
  });

  it("seeds a scratch template once, serves two separate conversations and closes before dropping", async () => {
    const result = await withIsolatedBook(url, book, async withCase => {
      const first = await withCase(async pool => pool);
      const second = await withCase(async pool => pool);
      return [first, second];
    });
    expect(pools).toHaveLength(4);
    expect(pools[0]!.options).toMatchObject({ connectionString: url, max: 1 });
    expect(runMigrations).toHaveBeenCalledExactlyOnceWith(pools[1]);
    expect(seedAdvisorBook).toHaveBeenCalledExactlyOnceWith(pools[1], book);
    expect(runMigrations).toHaveBeenCalledBefore(vi.mocked(seedAdvisorBook));
    expect(result[0]).toBe(pools[2]);
    expect(result[1]).toBe(pools[3]);
    const template = databaseAt(1), first = databaseAt(2), second = databaseAt(3);
    expect(new Set([template, first, second]).size).toBe(3);
    for (const name of [template, first, second]) expect(name).toMatch(/^ledgerlens_eval_[a-f0-9]{32}$/);
    expect(statements()).toEqual([
      `CREATE DATABASE ${template} TEMPLATE template0`,
      `CREATE DATABASE ${first} TEMPLATE ${template}`, `DROP DATABASE ${first}`,
      `CREATE DATABASE ${second} TEMPLATE ${template}`, `DROP DATABASE ${second}`,
      `DROP DATABASE ${template}`,
    ]);
    for (const pool of pools) expect(pool.end).toHaveBeenCalledOnce();
    const ddl = query.mock.invocationCallOrder;
    expect(pools[1]!.end.mock.invocationCallOrder[0]).toBeLessThan(ddl[1]!);
    expect(pools[2]!.end.mock.invocationCallOrder[0]).toBeLessThan(ddl[2]!);
    expect(pools[3]!.end.mock.invocationCallOrder[0]).toBeLessThan(ddl[4]!);
    expect(pools[0]!.end.mock.invocationCallOrder[0]).toBeGreaterThan(ddl[5]!);
  });

  it("does not drop an existing database if template creation fails", async () => {
    query.mockRejectedValueOnce(new Error("template already exists"));
    await expect(withIsolatedBook(url, book, vi.fn())).rejects.toThrow("template already exists");
    expect(statements()).toEqual([expect.stringMatching(/^CREATE DATABASE /)]);
    expect(runMigrations).not.toHaveBeenCalled();
    expect(pools).toHaveLength(1);
    expect(pools[0]!.end).toHaveBeenCalledOnce();
  });

  it("drops only the template if clone creation fails", async () => {
    query.mockResolvedValueOnce({ rows: [] }).mockRejectedValueOnce(new Error("clone already exists"));
    const run = vi.fn();
    await expect(withIsolatedBook(url, book, withCase => withCase(run))).rejects.toThrow("clone already exists");
    expect(run).not.toHaveBeenCalled();
    expect(pools).toHaveLength(2);
    expect(statements().filter(sql => sql.startsWith("DROP"))).toEqual([`DROP DATABASE ${databaseAt(1)}`]);
    for (const pool of pools) expect(pool.end).toHaveBeenCalledOnce();
  });

  it.each(["migrate", "seed", "conversation"])("cleans up after a %s error", async stage => {
    const failure = new Error(stage);
    if (stage === "migrate") vi.mocked(runMigrations).mockRejectedValueOnce(failure);
    if (stage === "seed") vi.mocked(seedAdvisorBook).mockRejectedValueOnce(failure);
    const run = vi.fn(async () => { throw failure; });
    await expect(withIsolatedBook(url, book, withCase => withCase(run))).rejects.toBe(failure);
    expect(run).toHaveBeenCalledTimes(stage === "conversation" ? 1 : 0);
    const expected = [`DROP DATABASE ${databaseAt(1)}`];
    if (stage === "conversation") expected.unshift(`DROP DATABASE ${databaseAt(2)}`);
    expect(statements().filter(sql => sql.startsWith("DROP"))).toEqual(expected);
    for (const pool of pools) expect(pool.end).toHaveBeenCalledOnce();
  });
});

it("pins the full synthetic fixture and resolves evidence owners in both books", () => {
  const dir = mkdtempSync(join(tmpdir(), "ledgerlens-eval-fixture-"));
  const file = join(dir, "book.json");
  try {
    expect(() => loadBook(file)).toThrow(/ADVISOR_BOOK_PATH/);
    execFileSync(process.platform === "win32" ? "python" : "python3", [
      "-B", "scripts/seed/generate_advisor_book.py", "--with-alpaca-fixture", "--out", file,
    ], { cwd: join(import.meta.dirname, "../..") });
    const { book, rowOwners } = loadBook(file);
    expect(rowOwners.get("hh_priya_nair")).toBe("adv_sarah");
    expect(rowOwners.get("acct_priya_tfsa")).toBe("adv_sarah");
    expect(rowOwners.get("email_marcus_owen")).toBe("adv_marcus");
    expect(rowOwners.get("note_marcus_owen")).toBe("adv_marcus");
    book.accounts[0]!.market_value += 1;
    writeFileSync(file, JSON.stringify(book));
    expect(() => loadBook(file)).toThrow(/pinned synthetic book/);
  } finally {
    rmSync(file, { force: true });
    rmdirSync(dir);
  }
});
