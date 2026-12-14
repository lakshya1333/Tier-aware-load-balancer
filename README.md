# TierGate

**A tier-aware load balancer for chatbot traffic, written from scratch in Node.js.**

When there is not enough capacity for everyone, TierGate decides who gets served, who waits and who is asked to come back later. Enterprise users are protected first, premium users degrade slowly, and free users degrade gradually instead of being cut off at once.

This is a learning project. It runs on one machine with fake chatbot workers. Express handles the incoming requests; the routing, health checks, rate limiting, queueing, load shedding, scaling and proxying are written here.

## Contents

- [Features](#features)
- [Architecture](#architecture)
- [Quick start](#quick-start)
- [API](#api)
- [How it decides](#how-it-decides)
- [Testing](#testing)
- [Load test results](#load-test-results)
- [Project layout](#project-layout)
- [Limitations](#limitations)

## Features

| Feature | What it does |
|---|---|
| Tier routing | Three pools (priority, standard, overflow), with rules for who may use which |
| Health tracking | Active `/health` checks and passive checks on real traffic |
| Load shedding | Shorter replies first, then a rising share of rejections |
| Priority queue | A short, bounded wait when all slots are busy, highest tier first |
| Rate limiting | Token buckets per IP address, user and organisation, plus a limit on open streams |
| Streaming proxy | Server-Sent Events, backpressure, timeouts and one safe retry |
| Overflow scaling | Starts extra worker processes under load and drains them afterwards |
| Long jobs | Accepted at once, run on separate workers, collected later |
| Graceful shutdown | Active replies finish before the process exits |

## Architecture

```mermaid
flowchart TD
    C[Clients: free, premium, enterprise] --> G

    subgraph LB[TierGate]
        G[Identify tier and rate limit] --> A{Too busy for this tier?}
        A -- yes --> X[503 retry later]
        A -- no --> R[Router]
        R -- all busy --> Q[Priority queue]
        Q --> R
        R --> P[Streaming proxy]
    end

    P --> P1[(Priority pool)]
    P --> P2[(Standard pool)]
    P --> P3[(Overflow pool)]

    G -- long job --> J[Job queue] --> W[(Job workers)]

    H[Health checker] -.-> P1 & P2 & P3 & W
    S[Autoscaler] -.-> P3
```

Each worker handles up to 20 requests at once. Capacity is counted as requests **in progress**, not requests per second, because a slow worker fills up even when few requests arrive.

| Pool | Workers | Used by |
|---|---|---|
| Priority | 3 | Enterprise, and premium when borrowing |
| Standard | 4 | All tiers |
| Overflow | 2, growing to 6 | All tiers, with part held for enterprise |

## Quick start

Requires [Node.js](https://nodejs.org) 22 or newer.

```bash
git clone <your-repo-url> tiergate
cd tiergate
npm install
```

Run these in two terminals:

```bash
npm run workers    # terminal 1: 11 fake workers
npm start          # terminal 2: load balancer on http://127.0.0.1:8080
```

Send a message:

```bash
curl -N -i -X POST http://127.0.0.1:8080/v1/chat \
  -H "authorization: Bearer ent-1" \
  -d "hello"
```

On Windows PowerShell, use `curl.exe` and put the command on one line.

The reply streams back, and the `x-pool` header shows which pool served it:

```
HTTP/1.1 200 OK
x-pool: priority

data: {"worker":"priority-1","chunk":1}
...
data: [DONE]
```

Set the `PORT` environment variable to use another port. Press Ctrl+C to let active replies finish (up to 30 seconds), or twice to quit at once.

### Demo API keys

| Tier | Keys | Messages per minute | Streams at once | Jobs at once |
|---|---|---|---|---|
| Free | `free-1` to `free-300` | 10 | 1 | 1 |
| Premium | `premium-1` to `premium-200` | 60 | 3 | 5 |
| Enterprise | `ent-1` to `ent-100` | 600 | 20 | 50 |

These keys are public and predictable. They are for local use only.

## API

| Request | Description |
|---|---|
| `POST /v1/chat` | Send a message, get a streamed reply |
| `POST /v1/jobs` | Start a long job; returns `202` and a job ID. Send an `Idempotency-Key` header so a resend does not run it twice |
| `GET /v1/jobs/:id` | Job state (`queued`, `running`, `done`, `failed`) and result |
| `GET /status` | Pools, workers, pressure and queue lengths |
| `GET /metrics` | Request counts per tier |

| Status | Meaning |
|---|---|
| `401` | Missing or unknown API key |
| `403` | Blocked address |
| `413` | Message larger than 64 KB |
| `429` | You are sending too fast; see `Retry-After` |
| `502` | The worker failed |
| `503` | The system is busy or shutting down; see `Retry-After` |
| `504` | The worker did not answer in time |

## How it decides

### Which pool

| Tier | Tries, in order | Waits up to |
|---|---|---|
| Enterprise | Priority, overflow, standard | 2 s |
| Premium | Standard, overflow, priority (borrowed) | 1 s |
| Free | Standard, overflow | No waiting |

- Premium borrows priority slots only while that pool is healthy and less than half used.
- Free can fill at most 60% of standard slots, and stays out of overflow above 85% pressure.
- 25% of overflow slots are held for enterprise.

Within a pool, TierGate picks two healthy workers at random and uses the less loaded one.

### What happens under load

**Pressure** is the share of standard and overflow slots in use.

| Pressure | Free | Premium | Enterprise |
|---|---|---|---|
| Below 70% | Normal | Normal | Normal |
| From 70% | More overflow workers are started | Normal | Normal |
| From 80% | Shorter replies; accepted share slides from 100% down to 10% | Normal | Normal |
| From 92% | As above | Borrows priority slots; if it cannot, shorter replies and the share slides down to 60% | Normal |

The decision is based on a hash of the user ID, so one user gets the same answer for 30 seconds instead of every other message failing.

### Worker health

```mermaid
stateDiagram-v2
    [*] --> Healthy
    Healthy --> Unhealthy: 3 failures in a row
    Unhealthy --> Recovering: after 10 s
    Recovering --> Healthy: 2 successes
    Recovering --> Unhealthy: 1 failure
    Healthy --> Draining: scale down
    Draining --> [*]: last request done
```

A request is retried once, and only when the worker certainly did not process it (connection refused, or a "busy" reply).

All numbers above are in [src/config.js](src/config.js).

## Testing

```bash
npm test                 # 32 tests: each component, plus failure cases
npm run load             # 20 s traffic spike, about 3x capacity
npm run load -- 15 0.1   # light load: a tenth of the spike for 15 s
```

## Load test results

Measured on one Windows laptop, which also ran the workers and the traffic generator. "Wait" is the median time until the reply starts. The fake worker itself takes 100 ms to start replying.

| Load | Tier | Success | Wait |
|---|---|---|---|
| Light | All tiers | 100% | 0.11 s |
| Spike | Enterprise | 100% | 4.0 s |
| Spike | Premium | 91.7% | 2.9 s |
| Spike | Free | 5.5% | 0.3 s |

These are from a single run, and spike results vary a lot: earlier runs gave enterprise 95–99.7% and premium 55–68%. The long waits under spike load are far from production quality, and some connections are refused before they reach the balancer.

## Project layout

```
src/
  server.js              request flow: ties everything together
  config.js              every limit and threshold
  middleware/
    rateLimit.js         token buckets
    admission.js         load shedding
  core/
    router.js            which pool may serve which tier
    workerPool.js        workers, slots and health states
    healthChecker.js     active checks
    priorityQueue.js     bounded wait line
    proxy.js             forwarding and streaming
    autoscaler.js        overflow workers
    jobs.js              long jobs
workers/                 fake chatbot workers
test/                    tests
load/                    load test
docs/                    design documents
```

To read the code, start with [src/server.js](src/server.js), then [router.js](src/core/router.js) and [proxy.js](src/core/proxy.js).

## Limitations

- **One balancer only.** It is a single point of failure, and all state is in its memory.
- **Jobs are not saved.** A restart loses the queue and results.
- **Chat messages can run twice** if a client resends them.
- **No TLS**, and `/status` and `/metrics` have no authentication. Keep it on `127.0.0.1`.
- **Workers are fake.** No language model is involved.

Possible next steps: save jobs in SQLite, add duplicate protection for chat, and run several balancers sharing state through Redis.

## Documentation

- [Architecture and flow](docs/architecture.md): diagrams and a step-by-step explanation
- [Large-scale design](docs/load-balancer-plan.md): how this could grow on AWS (a plan, not built)
