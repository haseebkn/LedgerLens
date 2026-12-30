import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";

const read = name => readFileSync(new URL("../web/portfolio/" + name, import.meta.url), "utf8");
const data = JSON.parse(read("snapshot.json"));
const { lookup, review } = data;
assert.match(lookup.id, /^computed_clients_[a-f0-9]{16}$/);
assert.match(review.id, /^computed_review_[a-f0-9]{16}$/);
const cents = amount => Math.round(amount * 100);
const sum = (rows, key) => rows.reduce((n, r) => n + cents(r[key]), 0);
assert.equal(sum(review.accounts, "value"), cents(review.assets));
assert.equal(sum(review.allocation, "value"), cents(review.assets));
assert.equal(sum(review.rows, "value") + sum(review.accounts, "cash"), cents(review.assets));
assert.equal(lookup.rows.find(r => r.name === review.name).value, review.rows.find(r => r.symbol === "MSFT").value);

// A single document works over file:// and below any hosting subpath.
// Only these four files can contribute to the public artifact.
const parts = {
  DATA: JSON.stringify(data).replaceAll("<", "\\u003c"),
  CSS: read("style.css"),
  JS: read("demo.js"),
};
const html = read("index.html").replace(/%%(DATA|CSS|JS)%%/g, (_, key) => parts[key]);
const out = new URL("../dist/portfolio/", import.meta.url);
mkdirSync(out, { recursive: true });
writeFileSync(new URL("index.html", out), html);
console.log("Built standalone LedgerLens demo at", fileURLToPath(out));
