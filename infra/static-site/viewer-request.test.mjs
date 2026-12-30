import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { test } from "node:test";
import assert from "node:assert/strict";

const source = readFileSync(new URL("./viewer-request.js", import.meta.url), "utf8");
const handle = runInNewContext(source + "\nhandler");

test("one object and no forwarded cache-busting input", () => {
  for (const uri of ["/", "/index.html"]) {
    const result = handle({ request: { uri, headers: { range: { value: "bytes=10-20" } },
      querystring: { v: { value: "123" } } } });
    assert.equal(result.uri, "/index.html");
    assert.equal(result.headers.range, undefined);
    assert.equal(Object.keys(result.querystring).length, 0);
  }
});

test("other paths return an edge response instead of contacting S3", () => {
  for (const uri of ["/api/health", "/api/chat", "/favicon.ico", "/snapshot.json", "/other.html"]) {
    assert.equal(handle({ request: { uri } }).statusCode, 404);
  }
});
