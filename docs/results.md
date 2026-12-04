# Advisor chat stream benchmark

GitHub-hosted runner, scripted fake model: measures LedgerLens's own overhead, not Anthropic model latency.

Runner: Ubuntu 24.04.5 LTS, 4 logical CPUs, 16078388 KiB RAM. [Workflow run](https://github.com/haseebkn/LedgerLens/actions/runs/47329282730)

Before: `7f55294dc87426abee4168826db1fbf118396b8a`. After: `74de5e56ace716121c6535958ae7eac6e45d9124`.

Both images were built first. Each seeded stack received one discarded 20-stream warm-up. Five measured pairs followed in before/after order. The inactive stack was paused. Every request asked which clients hold MSFT through nginx. Each revision used the same scripted model and a 150-turn hourly limit.

Timings are client-observed milliseconds from request start to the first nonempty text delta and to stream completion. Pooled medians use the midpoint of the two middle observations when needed. P95 uses nearest rank across successful streams. The error denominator includes every attempted stream. Raw per-request samples are in the workflow artifact.

| Revision | TTFT median (ms) | TTFT p95 (ms) | Total median (ms) | Total p95 (ms) | Errors |
|---|---:|---:|---:|---:|---:|
| before | 203.94455349999998 | 255.28062500000001 | 504.4840905 | 556.623098 | 0/100 (0%) |
| after | 240.90333300000003 | 280.549413 | 540.2836195 | 581.941968 | 0/100 (0%) |

## Round spread

| Round | Revision | TTFT median (ms) | TTFT p95 (ms) | Total median (ms) | Total p95 (ms) | Errors |
|---:|---|---:|---:|---:|---:|---:|
| 1 | before | 233.5757855 | 265.96455399999996 | 534.7456895 | 570.0001870000001 | 0/20 (0%) |
| 1 | after | 262.183084 | 293.937041 | 562.202042 | 594.605956 | 0/20 (0%) |
| 2 | before | 212.69224300000002 | 238.055751 | 510.908259 | 540.014596 | 0/20 (0%) |
| 2 | after | 238.803113 | 267.00185300000004 | 540.0995375 | 568.62324 | 0/20 (0%) |
| 3 | before | 217.51981999999998 | 243.59933099999998 | 519.193194 | 544.775698 | 0/20 (0%) |
| 3 | after | 246.89086300000002 | 274.462636 | 545.3765735 | 575.4765140000001 | 0/20 (0%) |
| 4 | before | 213.6563145 | 243.34321699999998 | 513.7288030000001 | 543.9386189999999 | 0/20 (0%) |
| 4 | after | 227.5612015 | 255.187187 | 527.4774005 | 556.385882 | 0/20 (0%) |
| 5 | before | 169.809284 | 189.63969400000002 | 471.398045 | 490.90703199999996 | 0/20 (0%) |
| 5 | after | 236.37285049999997 | 261.52881399999995 | 535.64588 | 562.56738 | 0/20 (0%) |

## Interpretation

On the scripted MSFT household lookup, the Phase 5 revision was slower on both latency measures at the median and p95 in every paired round. The pooled median first-token time rose by 36.959 ms and the pooled median total turn time rose by 35.800 ms. The ranges across rounds overlap. Both revisions completed all 100 measured requests. This single-run comparison cannot isolate the cause of the additional time or establish how other tools or the hosted Anthropic service perform. The workload exercises `find_clients` and does not measure `summarize_spend` or `query_warehouse` directly.
