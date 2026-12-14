# TierGate: Architecture and Flow

A learning project: our own tier-aware load balancer for a chatbot, built with Node.js and Express. This file shows how it works. The [design plan](load-balancer-plan.md) holds the full detail, including the large-scale AWS version.

## 1. The idea in one paragraph

Many users send messages to a chatbot. The servers that answer them (**workers**) can only handle so many at once. The **load balancer** stands in front, decides which worker gets each request, and decides who has to wait or be turned away when there is not enough room. Paying users matter most, so they are protected first.

## 2. Architecture (what we build first, on one machine)

```
   +----------+        +----------+        +------------+
   |   Free   |        | Premium  |        | Enterprise |
   +----+-----+        +----+-----+        +-----+------+
        |                   |                    |
        +-------------------+--------------------+
                            |
                            v
  +------------------------------------------------------+
  |                  OUR LOAD BALANCER                   |
  |                                                      |
  |   1. Identify tier      (API key -> tier)            |
  |   2. Rate limit         (is this user too fast?)     |
  |   3. Admission control  (is the system too busy?)    |
  |   4. Router             (which pool, which worker?)  |
  |   5. Queue              (wait if all are busy)       |
  |   6. Proxy              (forward and stream back)    |
  |                                                      |
  |   Health checker | Autoscaler | Metrics              |
  +-------------+--------------------------+-------------+
                |                          |
          chat requests                long jobs
                |                          |
      +---------+---------+                v
      |         |         |           +----------+
      v         v         v           | Job queue|
 +---------+ +---------+ +---------+  +----+-----+
 |PRIORITY | |STANDARD | |OVERFLOW |       |
 | 3 workers| |4 workers| |2 to 6   |       v
 | 60 slots| |80 slots | |40 to 120|  +-----------+
 +---------+ +---------+ +---------+  |Job workers|
                                      +-----------+
```

A **slot** is one request being processed. Each worker has 20.

## 3. The parts

| Part | Its job | Idea you learn |
|---|---|---|
| Identify tier | Look up the API key | Never trust what the client claims |
| Rate limit | Stop one user taking too much | Token bucket |
| Admission control | Turn away work when overloaded | Load shedding |
| Router | Choose pool and worker | Balancing algorithms |
| Queue | Hold requests briefly, important ones first | Priority queue, timeouts |
| Proxy | Pass the request on and stream the reply | Reverse proxy, streaming |
| Health checker | Find broken workers | Health state machine |
| Autoscaler | Add or remove overflow workers | Scaling with cooldowns |
| Metrics | Show what is happening | Observability |

## 4. Flow of one chat message

```
Request arrives
      |
      v
Valid API key? ------------ no ----> 401 Unauthorized
      | yes
      v
Within rate limit? -------- no ----> 429 Too Many Requests
      | yes
      v
Shed because busy? -------- yes ---> 503 Retry Later
      | no
      v
Free slot in an allowed pool? -- no --> Wait in queue --- too long --> 503
      | yes                               (free does not wait)
      |<------------------------------------ slot opens
      v
Pick two healthy workers, use the better one
      |
      v
Forward request --> worker streams reply --> user
      |
      v
Release the slot and record the result
```

## 5. Which pool a request goes to

```
ENTERPRISE:  Priority ---> Overflow ---> Standard ---> short queue

PREMIUM:     Standard ---> Overflow ---> Priority (borrowed) ---> short queue

FREE:        Standard ---> Overflow (only if below 85% busy) ---> rejected
```

Premium may borrow a priority slot only if standard and overflow are full, the priority pool is healthy and less than half used, and the request is not a long job. Free never borrows.

Two more limits protect higher tiers:

- Free can use at most 60% of standard slots.
- 25% of overflow slots are held for enterprise.

## 6. What happens as traffic grows

**Pressure** is the share of standard and overflow slots that are busy.

```
 0% ---------- 70% ---------- 80% ------------ 92% ------------ 100%
   all normal    add overflow   free: shorter    premium: borrows  all full
                 workers        replies, more    or slows down
                                rejections
```

| Tier | How it degrades |
|---|---|
| Enterprise | Stays on its own reserved pool |
| Premium | Late and gently: borrows first, never below 60% accepted |
| Free | Early and gradually: accepted share slides from 100% down to 10% |

Example: 100 requests are busy on 120 slots, which is 83%. The autoscaler adds an overflow worker, giving 140 slots and 71%. Meanwhile free users get shorter replies.

## 7. Worker health

```
              3 failures in a row
   HEALTHY -----------------------> UNHEALTHY
      ^                                 |
      |                                 | wait 10 s
      |          2 successes            v
      +----------------------------- RECOVERING
                                        |
                                        +-- 1 failure --> UNHEALTHY

   HEALTHY -- scale down --> DRAINING (finishes its work, takes nothing new)
```

The balancer calls `GET /health` on each worker every 5 seconds, and also watches real requests for errors and timeouts.

## 8. Flow of a long job

```
User sends job --> balancer replies "accepted, here is your job ID"
                         |
                         v
                  Job queue (enterprise first)
                         |
                         v
                  Job worker runs it --> result is saved
                         |
User asks with job ID <--+
```

Jobs have their own workers, so they cannot fill the slots that chat needs.

## 9. Learning version and large-scale version

| Part | Learning version | Large scale |
|---|---|---|
| Balancers | One Node process | Many, reached through DNS |
| Workers | Fake workers on your machine | Containers on AWS |
| Rate limits and counts | Memory | Redis |
| Job queue | Memory | SQS |
| Scaling | Start and stop local processes | Start and stop containers |

The routing, health, shedding and proxy ideas are the same in both.

## 10. Build order

| Step | Build | What you can see working |
|---|---|---|
| 0 | Fake workers | Servers that answer slowly or fail on demand |
| 1 | Streaming proxy | A reply streams through the balancer |
| 2 | Tiers and pools | Each tier reaches its pool |
| 3 | Health checks | Stop a worker and traffic moves away |
| 4 | Rate limit, queue, shedding, overflow scaling | Flood it and watch free degrade first |
| 5 | Long jobs | A job flood does not slow chat |
| 6 | Load testing | Numbers for success rate and delay per tier |

Running many balancers and deploying to AWS come afterwards, if you want them.
