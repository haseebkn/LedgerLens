import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import { ThreadedChat } from "./ThreadedChat.js";

const THREAD = "5b0c2a52-5d1e-4d8e-9f6a-0d4f1c2e7a11";

const turn = (n: number) => [
  { role: "user", content: `Question ${n}`, traceId: null },
  { role: "assistant", content: `Answer ${n}`, traceId: `t${n}` },
];

/** Moves the address bar the way Back/Forward does, then fires popstate. */
function travel(url: string) {
  act(() => {
    window.history.replaceState(null, "", url);
    window.dispatchEvent(new PopStateEvent("popstate"));
  });
}

let detailCalls = 0;

beforeEach(() => {
  Element.prototype.scrollIntoView = vi.fn();
  detailCalls = 0;
  vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
    const path = String(input);
    const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { "Content-Type": "application/json" } });
    if (path === "/api/threads") return json({ threads: [{ id: THREAD, title: "Priya review" }] });
    if (path === `/api/threads/${THREAD}`) {
      detailCalls += 1;
      // The second load includes the turn the advisor completed after the first.
      return json({ id: THREAD, title: "Priya review", messages: detailCalls === 1 ? turn(1) : [...turn(1), ...turn(2)] });
    }
    return new Response("{}", { status: 404 });
  }));
  window.history.replaceState(null, "", `/?thread=${THREAD}`);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.history.replaceState(null, "", "/");
});

describe("ThreadedChat history navigation", () => {
  it("reloads a conversation after Back then Forward instead of reusing the stale copy", async () => {
    render(<ThreadedChat />);
    expect(await screen.findByText("Answer 1")).toBeInTheDocument();

    travel("/");
    expect(screen.queryByText("Answer 1")).not.toBeInTheDocument();
    expect(screen.getByText("Start a conversation to ask about your clients.")).toBeInTheDocument();

    travel(`/?thread=${THREAD}`);
    expect(await screen.findByText("Answer 2")).toBeInTheDocument();
    expect(screen.getByText("Answer 1")).toBeInTheDocument();
    expect(detailCalls).toBe(2);
  });

  it("does not refetch or blank the conversation for a popstate that keeps the same thread", async () => {
    render(<ThreadedChat />);
    expect(await screen.findByText("Answer 1")).toBeInTheDocument();

    travel(`/?thread=${THREAD}#details`);
    expect(screen.getByText("Answer 1")).toBeInTheDocument();
    expect(detailCalls).toBe(1);
  });
});
