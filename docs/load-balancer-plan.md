# TierGate: Large-Scale Design and Phase Plan

**Product:** chatbot with continuous conversations, plus long-running jobs
**Stack:** Node.js 22, Express, Redis, AWS
**Status:** A design for large scale. Only the single-balancer version is built; see the [README](../README.md).

## 1. Requirements

| Requirement | Design answer |
|---|---|
| Worker pools | Priority, standard, overflow (section 4) |
| Pool health tracking | Active and passive checks, health score (section 7) |
| Routing based on tier, load, health, latency | Section 5 |
| Load shedding | Gradual, per tier (section 8) |
| Enterprise stable under extreme load | Reserved pool and held overflow slots |
| Premium degrades more slowly than free | Premium shedding starts later |
| Free degrades gracefully | Smaller responses first, then a rising share of rejections |

## 2. Sizing assumptions

Target: 100M daily active users. These are assumptions to replace with real data.

| Item | Value |
|---|---|
| Messages per user per day | 10 |
| Messages per day | 1 billion |
| Average rate | about 11,600 per second |
| Peak rate (3x average) | about 35,000 per second |
| Average response time (streamed) | 5 s |
| Concurrent streams at peak (35,000 x 5) | about 175,000 |

What follows from this:

- **One balancer process is not enough.** Run a fleet of identical instances in at least three availability zones, with DNS spreading clients across them. At an assumed 10,000 streams per instance, that is about 18 instances at peak, or 25 to 30 with headroom. Measure the real figure in load testing.
- **Worker count depends on streams per worker.** At 100 it is about 1,750 workers at peak; at 20 it is about 8,750.

## 3. Architecture

```
                         Clients
                            |
              DNS (several balancer addresses)
                            |
          Balancer instances (Node/Express, stateless)  <--> Redis
             |                                  |
        chat / API calls                   long jobs
             |                                  |
   +---------+---------+                  durable job queue
   |         |         |                  (one per tier)
Priority  Standard  Overflow                    |
 pool       pool      pool                  job workers
```

**Two paths, because the work is different:**

- **Chat and API calls** are proxied directly and streamed back with Server-Sent Events.
- **Long jobs** are never held on an open request. The balancer returns `202 Accepted` with a job ID, puts the job in a queue, and the client polls or subscribes for the result. Job workers are separate, so jobs cannot use up chat capacity.

## 4. Pools

Capacity is measured in **in-flight requests** per worker, because slow responses fill workers even when few requests arrive.

| Pool | Serves | Sizing rule (starting point) |
|---|---|---|
| Priority | Enterprise | 1.5x enterprise peak |
| Standard | Premium and free | Normal premium and free peak, run at about 70% |
| Overflow | Bursts from all tiers | Keeps warm spare workers, scales to a set maximum |

## 5. Routing

The tier comes from the authenticated API key or login token, never from a client header.

| Tier | First choice | Fallbacks in order | Queue wait limit |
|---|---|---|---|
| Enterprise | Priority | Overflow, Standard | 2 s |
| Premium | Standard | Overflow, borrowed priority slots | 1 s |
| Free | Standard | Overflow (below 85% pressure) | none |

### Borrowing the priority pool

Premium may use idle priority slots only when **all** of these are true:

- Standard and overflow are both full.
- Priority pool usage is below 50%.
- The priority pool is healthy.
- The request is a normal chat or API call, not a job.

Free never borrows. A running stream is not interrupted, so a borrowed slot returns only when its response finishes. The 50% limit is what guarantees room for an enterprise spike.

### Protections

- Free may hold at most 60% of standard slots.
- 25% of overflow slots are held for enterprise.

### Choosing a worker

Pick two healthy workers at random and send the request to the one with the better score. The score combines in-flight count and recent time to first token. This avoids many balancers all choosing the same "least busy" worker.

Conversation history lives in a shared store, so any worker can serve the next message. If workers cache conversation context, prefer the same worker by conversation ID while it is not overloaded.

### Retries

Chat requests are `POST`, so retry once only when the worker certainly did not process the request (connection refused, or an explicit "busy" reply). Never retry after streaming has started. Clients send an idempotency key so a resent message or job is not run twice.

## 6. Shared state across balancer instances

| Data | Where | If unavailable |
|---|---|---|
| In-flight count per worker | Local to each instance (approximate) | Not affected |
| Hard concurrency limit | Enforced by each worker, which replies "busy" when full | Not affected |
| Pool pressure | Each instance reports to Redis every second | Use local view |
| Rate limits | Redis | Fall back to local limits |
| API key to tier | Database, cached in memory | Use cache |

Asking Redis on every routing decision would add delay and make Redis a single point of failure, so counts are allowed to be slightly stale.

## 7. Health tracking

- **Active:** `GET /health` every 5 s, 1 s timeout.
- **Passive:** connection errors, timeouts, 5xx replies, time to first token.

```
HEALTHY --3 failures--> UNHEALTHY --10 s cooldown--> RECOVERING
RECOVERING --2 successes--> HEALTHY
RECOVERING --1 failure----> UNHEALTHY
HEALTHY --scale down or deploy--> DRAINING (finishes streams, takes no new ones)
```

A "busy" reply is not a failure. Unhealthy workers are always removed, even if most of a pool fails, so that traffic moves to another pool instead of to dead workers. Alert when this happens.

Pool health is the share of healthy workers: **healthy** at 70% or more, **degraded** below that, **down** at zero. If the priority pool degrades, borrowing stops and enterprise spills to overflow.

## 8. Load shedding

**Pressure** = in-flight requests / healthy slots, measured over standard and overflow. Priority is excluded so its idle slots do not hide saturation. Queue wait and time to first token above target also raise the level.

| Pressure | Free | Premium | Enterprise |
|---|---|---|---|
| below 70% | Full service | Full service | Full service |
| 70% | Add workers | Full service | Full service |
| 80 to 100% | Shorter replies or a cheaper model; accepted share falls from 100% to 10% | Full service until 92% | Full service |
| 92% and above | As above | Borrows priority slots if the rules in section 5 allow; if not, shorter replies, then accepted share falls gradually, not below 60% | Full service |
| All reachable slots full | Rejected | Queued, then rejected | Queued, rejected only if the wait limit expires |

For graceful behaviour:

- The accepted share changes smoothly with pressure; there is no single cut-off.
- The accept decision is based on a hash of the user ID for a short window, so one user does not see every other message fail.
- Rejections return `503` with `Retry-After` and a clear message. A per-user rate limit returns `429`.
- Levels rise immediately and fall slowly, to avoid flapping.

## 9. Rate limiting

Rate limiting protects against one client using too much. Load shedding (section 8) protects against too much traffic overall. Both are needed.

| Layer | Limits | Where |
|---|---|---|
| Edge | Requests and connections per IP address, blocked addresses | Balancer |
| User or API key | Requests per minute and streams open at once | Balancer, token bucket in Redis |
| Organisation | Total for an enterprise or premium account | Balancer, Redis |

Starting limits per user, to be tuned:

| Tier | Messages per minute | Streams at once | Jobs running at once |
|---|---|---|---|
| Free | 10 | 1 | 1 |
| Premium | 60 | 3 | 5 |
| Enterprise | Set by contract | Set by contract | Set by contract |

- The check and update run as one Redis script, so two balancers cannot both spend the last token.
- This is one Redis call per request, so Redis runs sharded. If it is unreachable, each instance applies local limits.
- A limited request gets `429` with `Retry-After`.
- If workers call a model provider, also limit model tokens per minute, since message count alone does not reflect cost.

## 10. Proxy layer

The load balancer is itself a reverse proxy: clients only talk to it, and workers are never exposed. The proxy is part of our code, built on Node's `http` module behind Express.

It handles:

- Streaming replies to the client as they arrive, slowing down when the client reads slowly
- Cancelling the worker request when the client disconnects, so the slot is freed
- Reusing connections to workers (keep-alive)
- Timeouts for connect, first token, idle stream and total duration
- Removing client-supplied internal headers, then adding request ID and verified tier
- Request size limits and the safe retry rule from section 5

The balancer also ends TLS itself and limits traffic per IP address. No AWS load balancer or firewall sits in front of it.

## 11. AWS setup

| Need | AWS service |
|---|---|
| Balancer servers | EC2 instances, each with a fixed public (Elastic) IP |
| Spreading clients across balancers | Route 53 DNS with health checks |
| Worker containers | ECS on Fargate (GPU workers, if any, need ECS or EKS on EC2) |
| Rate limits and shared pool state | ElastiCache for Redis, sharded with replicas |
| Job queues | SQS, one queue per tier, with a dead-letter queue |
| Conversations, job status, API keys | DynamoDB |
| Metrics, logs, alarms | CloudWatch |
| Secrets | Secrets Manager |
| Infrastructure as code | AWS CDK or Terraform |

- Run in at least three availability zones in one region. Add a second region later if needed.
- ECS on Fargate is chosen over EKS because there is less to operate.
- DNS failover is not instant: clients may keep using a dead balancer's address until their cached answer expires. Use a short TTL and make clients retry.
- DNS does not spread load evenly, so each balancer needs spare room.
- Send a heartbeat on streams so network devices do not close them as idle.
- Raise the open file limit on balancer servers, since each stream holds connections.
- Check AWS service quotas, including the number of Elastic IPs, before large tests or launches.

## 12. Scaling

- Workers run as ECS services and balancers as an EC2 Auto Scaling group. A new balancer must be given an address and added to DNS.
- Scale on in-flight requests and queue depth, not CPU alone.
- New workers may take minutes to be ready, so keep warm spares and scale ahead of known daily peaks.
- Job workers scale on queue depth, with enterprise jobs taken first and a small share reserved for other tiers so they are not starved.
- Scale down by draining.

## 13. Trade-offs

| Choice | Gain | Cost |
|---|---|---|
| Reserved priority pool | Enterprise stays stable | Paid capacity sits idle |
| Premium borrows priority slots | Less waste, fewer premium rejections | Less spare room during a sudden enterprise spike |
| Local approximate counts | Fast, survives Redis failure | Limits are slightly inexact |
| Separate job path | Jobs cannot block chat | A queue to run, and clients must poll or subscribe |
| Warm spare workers | Absorbs spikes | Higher cost |
| Custom balancer in Node | Full control of tier logic | At this scale you own its performance and failures; a mature proxy such as Envoy for forwarding is the usual alternative |

## 14. Production readiness

- TLS at the balancer, authenticated traffic between balancer and workers
- Metrics per tier and pool: success rate, time to first token, queue wait, rejections
- Structured logs, request tracing, alerts on enterprise errors and pool health
- Request size limits, timeouts on every hop, idle-stream timeouts
- Graceful shutdown and rolling or canary deploys
- Runbooks for pool failure, Redis failure and traffic spikes

## 15. Phase plan

Each phase ends with something runnable and an exit check.

| Phase | Build | Exit check |
|---|---|---|
| 0. Setup | Project, config, mock streaming worker, Docker Compose | All pools start with one command |
| 1. Streaming proxy | Forwarding with SSE, timeouts, client cancellation | Streams arrive intact; cancelling frees the slot |
| 2. Tiers and pools | Authentication, routing table, limits, borrowing rules | Every routing and borrowing case passes tests |
| 3. Health | Checks, state machine, scoring, retry | Killed and slow workers stop receiving traffic |
| 4. Queue and shedding | Rate limits, priority queue, gradual shedding | Free degrades first and smoothly; enterprise unaffected |
| 5. Long jobs | Job API, queues, job workers | A job flood leaves chat latency unchanged |
| 6. Many instances | Redis state, several balancers | Stopping one instance or Redis does not stop service |
| 7. Cloud and scaling | EC2, Route 53, ECS, ElastiCache, SQS, autoscaling, draining | Scales up and down with no dropped streams |
| 8. Production hardening | Metrics, alerts, security, load and failure tests | Targets below are met |

The repository holds `src/` (balancer), `workers/` (mock chat and job workers), `test/`, `load/`, `deploy/` and `docs/`.

**Testing:** unit tests for routing and shedding, integration tests with failing workers, `k6` load tests for spikes, free-tier floods, pool failure and job floods. Full scale cannot be tested on one machine: measure one instance's limit, then run a multi-instance test in the cloud.

**Targets during a spike of 3x total capacity** (enterprise within its provisioned peak):

- Enterprise: 99.9% success, balancer adds under 20 ms at p99
- Premium: 95% success or better while demand from premium alone fits its capacity
- Free: may be rejected, quickly and with `Retry-After`
- No crashes and no unbounded memory growth

## 16. Open decisions

1. **What does a worker do?** Run a model on its own GPUs, or call a model provider's API? With a provider, its rate limits become the real capacity limit.
2. **Traffic figures:** is 100M daily users a launch target or a later goal, and what is the tier mix?
