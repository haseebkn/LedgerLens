import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

const handler = vm.runInNewContext(readFileSync(new URL("viewer-request.js", import.meta.url), "utf8") + "\nhandler");
function request(uri, method = "GET", headers = {}) {
  return handler({ request: { uri, method, querystring: { probe: "1" }, headers } });
}

test("only the guided app, cited rows and public checks are reachable", () => {
  assert.equal(request("/live/").uri, "/live/index.html");
  assert.equal(request("/live/assets/index-aB_C-42.js").method, "GET");
  assert.equal(request("/api/rows/computed_clients_0123456789abcdef").method, "GET");
  for (const path of ["/api/threads", "/live/../private", "/api/rows/demo", "/api/chat", "/live/.env"]) {
    assert.equal(request(path).statusCode, 404);
  }
  assert.equal(Object.keys(request("/api/health").querystring).length, 0);
});

test("only signed, short POST requests can reach the origin", () => {
  const hash = { "x-amz-content-sha256": { value: "a".repeat(64) } };
  const post = n => request("/api/chat", "POST", { ...hash, "content-length": { value: String(n) } });
  assert.equal(request("/api/auth/demo", "POST", hash).method, "POST");
  assert.equal(request("/api/chat", "POST").statusCode, 400);
  assert.equal(post(1024).method, "POST");
  assert.equal(post(1025).statusCode, 400);
  assert.equal(request("/api/chat", "DELETE").statusCode, 404);
});
