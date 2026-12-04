# Advisor chat stream benchmark

GitHub-hosted runner, scripted fake model: measures LedgerLens's own overhead, not Anthropic model latency.

Runner: Ubuntu 24.04.5 LTS, 4 logical CPUs, 16078388 KiB RAM. [Workflow run](https://github.com/haseebkn/LedgerLens/actions/runs/47329282730)

Before: `7f55294dc87426abee4168826db1fbf118396b8a`. After: `74de5e56ace716121c6535958ae7eac6e45d9124`.

Both images were built first. Each seeded stack received one discarded 20-stream warm-up. Five measured pairs followed in before/after order. The inactive stack was paused. Every request asked which clients hold MSFT through nginx. Each revision used the same scripted model and a 150-turn hourly limit.

Timings are client-observed milliseconds from request start to the first nonempty text delta and to stream completion. Pooled medians use the midpoint of the two middle observations when needed. P95 uses nearest rank across successful streams. The error denominator includes every attempted stream. Raw per-request samples are in the workflow artifact.

| Revision | TTFT median (ms) | TTFT p95 (ms) | Total median (ms) | Total p95 (ms) | Errors |
|---|---:|---:|---:|---:|---:|
| before | 204 | 255 | 504 | 557 | 0/100 (0%) |
| after | 241 | 281 | 540 | 582 | 0/100 (0%) |

Report timings are rounded to the nearest millisecond after aggregation. The original workflow artifact retains the unrounded samples.

## Round spread

| Round | Revision | TTFT median (ms) | TTFT p95 (ms) | Total median (ms) | Total p95 (ms) | Errors |
|---:|---|---:|---:|---:|---:|---:|
| 1 | before | 234 | 266 | 535 | 570 | 0/20 (0%) |
| 1 | after | 262 | 294 | 562 | 595 | 0/20 (0%) |
| 2 | before | 213 | 238 | 511 | 540 | 0/20 (0%) |
| 2 | after | 239 | 267 | 540 | 569 | 0/20 (0%) |
| 3 | before | 218 | 244 | 519 | 545 | 0/20 (0%) |
| 3 | after | 247 | 274 | 545 | 575 | 0/20 (0%) |
| 4 | before | 214 | 243 | 514 | 544 | 0/20 (0%) |
| 4 | after | 228 | 255 | 527 | 556 | 0/20 (0%) |
| 5 | before | 170 | 190 | 471 | 491 | 0/20 (0%) |
| 5 | after | 236 | 262 | 536 | 563 | 0/20 (0%) |

## Interpretation

On the scripted MSFT household lookup, the Phase 5 revision was slower on both latency measures at the median and p95 in every paired round. The pooled median first-token time rose by 37 ms and the pooled median total turn time rose by 36 ms. The ranges across rounds overlap. Both revisions completed all 100 measured requests. This single-run comparison cannot isolate the cause of the additional time or establish how other tools or the hosted Anthropic service perform. The workload exercises `find_clients` and does not measure `summarize_spend` or `query_warehouse` directly.

## Profiling the original Phase 5 regression

Before sending the first model request, the original Phase 5 code built nine advisor tools twice. Each build constructed Zod validators and converted all nine schemas to JSON Schema synchronously. Twenty simultaneous turns therefore performed 360 schema conversions on the Node event loop before the model could answer. The candidate compiles the schemas once at module load and binds each handler to the current advisor, trace, and model. Fallback still receives its own model attribution.

Local diagnostic on Windows with Node v26.13.0: one discarded warm-up followed by 21 batches of 20, using the real SDK, an in-memory scripted response and a stub database. The table reports the median elapsed time for a whole batch, rounded to whole milliseconds. The agent-turn probe runs one model response without database tool execution. These measurements isolate setup work; they do not measure hosted end-to-end latency.

| Operation, 20 calls per batch | Original Phase 5 (ms) | Candidate (ms) |
|---|---:|---:|
| Bind the nine advisor tools once per turn | 17 | 0 |
| Agent turns with one scripted response | 40 | 6 |
| Direct Anthropic SDK streams | 2 | 2 |
| Configured model-client streams | 2 | 2 |
| Pino info writes / silent control | 0 / 0 | 0 / 0 |
| OTLP export without a collector | 0 | 0 |

A displayed zero means the batch median rounded to zero. With both OTLP endpoints unset the exporter made zero fetches and never read the trace. The normal completion log and OTLP call occur after the answer has streamed. No logging, tracing, timeout or retry behavior was disabled for the candidate. To repeat the probes, run `npm run build --workspace agent` and `node scripts/smoke/profile-turn.mjs` from the repository root, redirecting stdout to a file for Pino. The profiler writes its summary to stderr and accepts a compiled agent directory as its first argument.
