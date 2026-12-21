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

it("distinguishes missing latency, zero aborts and rare warnings in the advisor window", async () => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({
    turns: 4000, meanIterations: 2, repairRate: 0.3, errorRate: 0.2, totalCostUsd: 4,
    p50DurationMs: 200, p95DurationMs: 500, cacheHitRate: 0.7, toolCallDistribution: [], turnsPerDay: [],
    abortRate: 0, citationWarningRate: 1 / 4000, p50FirstTokenMs: null,
  })));
  render(<MetricsView advisorMode />);
  expect(await screen.findByRole("region", {name:"Advisor reliability"})).toHaveTextContent("4000 recorded turns");
  expect(screen.getByText("0%")).toBeVisible();
  expect(screen.getByText("<0.1%")).toBeVisible();
  expect(screen.getAllByText("Unavailable")).toHaveLength(2);
  expect(screen.getByText("Turns per day (UTC)")).toBeVisible();
});

it("shows missing measurements as unavailable while preserving true zero rates", async()=>{
  vi.stubGlobal("fetch",vi.fn().mockResolvedValue(Response.json({turns:1,repairRate:0,errorRate:0,
    meanIterations:null,totalCostUsd:null,p50DurationMs:null,p95DurationMs:null,cacheHitRate:null,
    toolCallDistribution:[],turnsPerDay:[]})));
  render(<MetricsView advisorMode />);
  expect(await screen.findByText("Turns")).toBeVisible();
  expect(screen.getAllByText("Unavailable")).toHaveLength(9);
  expect(screen.getAllByText("0%")).toHaveLength(2);
});
