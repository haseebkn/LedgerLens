import { afterEach, describe, expect, it, vi } from "vitest";
import { randomUuid } from "./uuid.js";

const V4 = /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/;

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("randomUuid", () => {
  it("uses crypto.randomUUID where the browser offers it", () => {
    const native = vi.spyOn(crypto, "randomUUID").mockReturnValue("6fd9d81e-e810-4d69-abf4-d38124a13bb9");
    expect(randomUuid()).toBe("6fd9d81e-e810-4d69-abf4-d38124a13bb9");
    native.mockRestore();
  });

  it("builds a version 4 UUID from random bytes outside a secure context", () => {
    // Over plain HTTP the browser leaves randomUUID undefined.
    const getRandomValues = crypto.getRandomValues.bind(crypto);
    vi.stubGlobal("crypto", { getRandomValues });
    const ids = Array.from({ length: 50 }, randomUuid);
    for (const id of ids) expect(id).toMatch(V4);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("sets the version and variant bits whatever the random bytes are", () => {
    vi.stubGlobal("crypto", { getRandomValues: (array: Uint8Array) => array.fill(0xff) });
    expect(randomUuid()).toBe("ffffffff-ffff-4fff-bfff-ffffffffffff");
    vi.stubGlobal("crypto", { getRandomValues: (array: Uint8Array) => array.fill(0) });
    expect(randomUuid()).toBe("00000000-0000-4000-8000-000000000000");
  });
});
