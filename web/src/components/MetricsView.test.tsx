import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MetricsView } from "./MetricsView.js";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it("distinguishes a failed metrics request from an empty advisor book and refreshes after a turn", async () => {
  const fetchMock = vi.fn()
    .mockResolvedValueOnce(Response.json({ error: "Metrics are unavailable right now." }, { status: 503 }))
    .mockResolvedValueOnce(Response.json({ turns: 0 }))
    .mockResolvedValueOnce(Response.json({
      turns: 1, meanIterations: 2, repairRate: 0, errorRate: 0, totalCostUsd: 0.01,
      p50DurationMs: 80, p95DurationMs: 80, cacheHitRate: 0, toolCallDistribution: [], turnsPerDay: [],
    }));
  vi.stubGlobal("fetch", fetchMock);
  render(<MetricsView advisorMode />);
  expect(await screen.findByRole("alert")).toHaveTextContent("Metrics are unavailable right now.");
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  expect(await screen.findByRole("status")).toHaveTextContent("No advisor turns recorded in the last 30 days");
  expect(screen.queryByText("dbt build")).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
  expect(await screen.findByText("Turns")).toBeVisible();
  expect(screen.getByText("$0.01")).toBeVisible();
  expect(fetchMock).toHaveBeenCalledTimes(3);
});
