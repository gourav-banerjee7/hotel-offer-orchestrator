# Hotel Offer Orchestrator

[![CI](https://github.com/gourav-banerjee7/hotel-offer-orchestrator/actions/workflows/ci.yml/badge.svg)](https://github.com/gourav-banerjee7/hotel-offer-orchestrator/actions/workflows/ci.yml)

Aggregates hotel offers from two suppliers, dedupes hotels by name, keeps the best price per hotel, and filters by price range in Redis.

**Stack:** Node.js 20 (TypeScript) · Express 5 · Temporal · Redis · Docker Compose

- [Quick start](#quick-start)
- [How a request flows (animated)](#how-a-request-flows)
- [Architecture](#architecture)
- [Flows: happy, sad and edge cases](#flows)
- [Key decisions and trade-offs](#key-decisions-and-trade-offs)
- [API](#api)
- [Testing](#testing)
- [What I'd do before production](#what-id-do-before-production)
- [Questions I'd raise with the product owner](#questions-id-raise-with-the-product-owner)

## Quick start

```bash
docker compose up --build
```

```bash
curl "localhost:3000/api/hotels?city=delhi"
curl "localhost:3000/api/hotels?city=delhi&minPrice=5000&maxPrice=7000"
curl "localhost:3000/health"
```

| Service | URL |
|---|---|
| API | http://localhost:3000 |
| Temporal Web UI (every workflow run, its inputs, retries and result) | http://localhost:8233 |

Then import [`postman/hotel-offer-orchestrator.postman_collection.json`](postman/hotel-offer-orchestrator.postman_collection.json) into Postman and run the collection.

## How a request flows

**Happy path, then a price-filtered request served from Redis**

![Animated happy path: client request fans out to both suppliers through Temporal, the cheapest offer wins, the result is cached in Redis, then a filtered request is answered from Redis alone](docs/flow-happy-path.svg)

**Sad path: Supplier B is down**

![Animated sad path: Supplier B returns 503 three times while Temporal retries, the workflow continues with Supplier A only and returns 200 with an X-Unavailable-Suppliers header](docs/flow-supplier-down.svg)

## Architecture

```mermaid
flowchart LR
    client([Client / Postman])

    subgraph compose[Docker Compose]
        subgraph app[app image]
            api["<b>api</b><br/>Express<br/>/api/hotels · /health<br/>mock /supplierA · /supplierB"]
            worker["<b>worker</b><br/>Temporal worker<br/>workflow + activities"]
        end
        temporal[("Temporal server<br/>:7233 · UI :8233")]
        redis[("Redis<br/>ZSET per city")]
    end

    client -- HTTP --> api
    api -- "start workflow,<br/>await result" --> temporal
    temporal -- "tasks (task queue:<br/>hotel-offers)" --> worker
    worker -- "fetchSupplierHotels<br/>(HTTP)" --> api
    worker -- "cacheHotels<br/>(MULTI DEL/ZADD/EXPIRE)" --> redis
    api -- "ZRANGEBYSCORE<br/>(price filter)" --> redis
```

| Piece | Responsibility | Code |
|---|---|---|
| API | Validates input, starts the workflow, serves filtered reads from Redis, health check | [`src/server.ts`](src/server.ts) |
| Workflow | Orchestration only: parallel fan-out, partial-failure handling, dedupe, cache write | [`src/temporal/workflows.ts`](src/temporal/workflows.ts) |
| Activities | All I/O: supplier HTTP calls, Redis write | [`src/temporal/activities.ts`](src/temporal/activities.ts) |
| Dedupe | Pure function, no I/O, deterministic | [`src/lib/selectBestOffers.ts`](src/lib/selectBestOffers.ts) |
| Redis store | Sorted set per city, price filter | [`src/redisStore.ts`](src/redisStore.ts) |
| Mock suppliers | Static data with overlapping names, plus an outage switch | [`src/suppliers/mockSuppliers.ts`](src/suppliers/mockSuppliers.ts) |

## Flows

### Every path through `GET /api/hotels`

```mermaid
flowchart TD
    start([GET /api/hotels]) --> v1{city present?}
    v1 -- no --> e400a[400 city is required]
    v1 -- yes --> v2{"city a plain name?<br/>(trimmed, lowercased)"}
    v2 -- no --> e400b[400 invalid city]
    v2 -- yes --> v3{"minPrice / maxPrice<br/>valid numbers ≥ 0,<br/>min ≤ max?"}
    v3 -- no --> e400c[400 invalid price]
    v3 -- yes --> f{price filter given?}

    f -- no --> wf[Run workflow]
    f -- yes --> c{"city cached<br/>in Redis?"}
    c -- yes --> z[ZRANGEBYSCORE min max]
    c -- "no (first request<br/>or TTL expired)" --> wf2[Run workflow] --> z
    z --> ok2[200 filtered list]

    wf --> s{suppliers that answered<br/>after up to 3 attempts}
    s -- both --> ok[200 deduped list]
    s -- one --> partial["200 deduped list<br/>+ X-Unavailable-Suppliers"]
    s -- none --> e502[502 All suppliers are unavailable]
```

### Happy path: fresh search

```mermaid
sequenceDiagram
    autonumber
    actor C as Client
    participant API as Express API
    participant T as Temporal
    participant W as Worker (workflow)
    participant A as Supplier A
    participant B as Supplier B
    participant R as Redis

    C->>API: GET /api/hotels?city=delhi
    API->>T: execute hotelOffersWorkflow("delhi")
    T->>W: workflow task
    par in parallel
        W->>A: fetchSupplierHotels(A)
        A-->>W: [Holtin 6000, Radison 5900, ...]
    and
        W->>B: fetchSupplierHotels(B)
        B-->>W: [Holtin 5340, Radison 6100, ...]
    end
    W->>W: selectBestOffers(): dedupe by name, cheapest wins
    W->>R: MULTI DEL, ZADD (score = price), EXPIRE 300, EXEC
    W-->>T: { hotels, unavailableSuppliers: [] }
    T-->>API: result
    API-->>C: 200 [{Holtin 5340 B}, {Radison 5900 A}, ...]
```

### Happy path: price filter (cache hit and cache miss)

```mermaid
sequenceDiagram
    autonumber
    actor C as Client
    participant API as Express API
    participant R as Redis
    participant T as Temporal workflow

    C->>API: GET /api/hotels?city=delhi&minPrice=5000&maxPrice=7000
    API->>R: EXISTS hotels:delhi
    alt cache hit
        R-->>API: 1
    else cache miss (first request or TTL expired)
        R-->>API: 0
        API->>T: run hotelOffersWorkflow (fills the cache)
        T-->>API: done
    end
    API->>R: ZRANGEBYSCORE hotels:delhi 5000 7000
    R-->>API: [Holtin 5340, Radison 5900]
    API-->>C: 200 filtered list
```

### Sad paths: supplier failures

```mermaid
sequenceDiagram
    autonumber
    participant API as Express API
    participant W as Workflow
    participant A as Supplier A
    participant B as Supplier B

    API->>W: hotelOffersWorkflow("delhi")
    par
        W->>A: fetch
    and
        W->>B: fetch (attempt 1)
    end
    alt only Supplier B down
        A-->>W: 200 [hotels]
        B-->>W: 503
        Note over W,B: Temporal retries: 300 ms, then 600 ms backoff
        W->>B: attempt 2 → 503
        W->>B: attempt 3 → 503
        W->>W: Promise.allSettled: continue with A only
        W-->>API: { hotels: A's, unavailableSuppliers: ["Supplier B"] }
        Note over API: 200 + X-Unavailable-Suppliers: Supplier B
    else both down
        A-->>W: 503 ×3
        B-->>W: 503 ×3
        W-->>API: ApplicationFailure (non-retryable) AllSuppliersDown
        Note over API: 502 All suppliers are unavailable<br/>(nothing written to Redis)
    else supplier hangs
        Note over W,B: fetch aborts after 3 s, activity times out after 5 s,<br/>worst case ≈ 3 × 3 s + backoff ≈ 10 s, then same as "down"
    end
```

### Edge cases

| Case | Behaviour |
|---|---|
| `city` missing or blank | `400` |
| `city=Delhi`, `city=%20delhi%20` | Trimmed and lowercased, so they share the `delhi` result and cache |
| `city` with odd characters (`delhi:*`, very long) | `400`: the city ends up in a Redis key and a workflow ID |
| City with no hotels (`paris`) | `200 []`. Nothing is cached, so a filtered request re-checks the suppliers |
| Only `minPrice` or only `maxPrice` | Open-ended range (`-inf` / `+inf`) |
| `minPrice > maxPrice`, negative, or not a number | `400` |
| Same hotel name with different case or spacing across suppliers | Treated as the same hotel |
| Price tie between suppliers | Supplier A wins (deterministic) |
| Hotel only at one supplier | Included as is |
| Supplier returns malformed records | Bad records are dropped and logged; the rest are used |
| Supplier returns a non-array body | Activity fails, so it is retried and then treated as down |
| Temporal or Redis unreachable | `500` from the API; `/health` reports Redis |

## Key decisions and trade-offs

Each one records what I chose, why, and what it costs.

**1. Temporal owns orchestration; the workflow holds no I/O.**
The workflow only coordinates: fan-out, partial-failure handling, dedupe, cache write. Supplier calls and Redis writes are activities, and dedupe is a pure function. That keeps the workflow deterministic (a Temporal requirement), makes dedupe unit-testable without Temporal, and gives retries, timeouts and a full execution history in the Temporal UI for free.
*Trade-off:* Temporal is heavy for two HTTP calls and adds a few ms of scheduling latency per request. It earns its place once retries, partial failure and visibility matter, which is what the brief asks for.

**2. Partial results over failing fast (`Promise.allSettled`).**
If one supplier is down, users still get hotels from the other. The response body keeps the agreed contract (a plain array), and an `X-Unavailable-Suppliers` header signals the degradation without breaking clients. Only if every supplier fails does the API return `502`; the workflow throws a *non-retryable* failure, since retrying the whole workflow would just repeat the retries.
*Trade-off:* a client that ignores headers can't tell a complete list from a partial one. If the contract can change, I'd move to `{ hotels, meta: { unavailableSuppliers } }`.

**3. A bounded retry policy: 3 attempts, 300 ms initial backoff, 3 s HTTP timeout, 5 s activity timeout.**
A synchronous HTTP API can't wait for Temporal's default of retrying forever. These numbers cap a hanging supplier at about 10 s, and a fast `503` at under 1 s of extra latency.
*Trade-off:* a supplier that recovers after the third attempt is missed for that request.

**4. Redis sorted set per city: score = price, member = offer JSON.**
Price filtering is then a single `ZRANGEBYSCORE` (O(log N + M)) inside Redis, as the brief asks. The whole list is replaced atomically with `MULTI` (`DEL` + `ZADD` + `EXPIRE`), so readers never see a half-written list.
*Trade-off:* one hotel can't be updated in place, and the JSON duplicates data. That's fine because the list is always rewritten as a whole. A hash per hotel plus a score-only index would scale better if supplier lists got large.

**5. Unfiltered requests always run the workflow; filtered requests read Redis (read-through on a miss).**
The brief says the deduped list is "saved in Redis" and filtering is done "inside Redis". Searching is the moment fresh prices matter, while filtering refines a list the user has just seen. The 5-minute TTL bounds staleness.
*Trade-off:* concurrent unfiltered requests for the same city each fan out to the suppliers. See request coalescing under [What I'd do before production](#what-id-do-before-production).

**6. Partial results are cached too.**
Read literally, the brief caches whatever list was produced. Skipping the write would leave a filtered read on a cache miss with nothing to read.
*Trade-off:* during an outage, filtered requests can miss the cheaper offers from the supplier that was down, for up to 5 minutes. The fix I'd make next is to keep the last complete list and only replace it with a partial one when it has expired (stale-while-revalidate).

**7. Hotels are matched by normalised name (trimmed, lowercased); ties go to Supplier A.**
The brief says "dedupe by name". Normalising avoids `Holtin` vs `holtin ` appearing twice. Breaking ties by supplier order keeps results deterministic, and the workflow must be deterministic anyway.
*Trade-off:* name matching is fragile in real hotel data. See the questions below.

**8. One image, two processes (`api` and `worker`).**
The API and worker scale independently: the worker is where supplier latency sits. One Dockerfile keeps the build simple. The image is Debian-slim, not Alpine, because the Temporal worker's native Rust core needs glibc. It is a multi-stage build that runs as the non-root `node` user.

**9. The mock suppliers live in the API and have an outage switch.**
`POST /supplierB/simulate-down` lets Postman (and CI) test the sad path without restarting containers or setting env vars.
*Trade-off:* test-only endpoints shouldn't ship to production. In a real system the suppliers are external and these routes go away.

**10. The Temporal dev server (single binary, in-memory).**
One container with a UI and zero setup suits an assessment.
*Trade-off:* workflow history is lost on restart. Production would use Temporal Cloud or a self-hosted cluster backed by Postgres or Cassandra.

**11. Kept deliberately small.**
There is no DI framework, no ORM, no schema library and no layered folders. The codebase is small enough that each file has one clear job, and the dependency list is six runtime packages.

## API

| Method | Path | Notes |
|---|---|---|
| GET | `/api/hotels?city=delhi` | Best offer per hotel, cheapest first. Runs the workflow. |
| GET | `/api/hotels?city=delhi&minPrice=5000&maxPrice=7000` | Either bound optional. Filtered inside Redis. |
| GET | `/health` | `200` when Supplier A, Supplier B and Redis are all up, else `503` with per-dependency status |
| GET | `/supplierA/hotels`, `/supplierB/hotels` | Mock suppliers, optional `?city=` |
| POST | `/supplierA/simulate-down` · `/simulate-up` (same for B) | Mock outage switch, for testing only |

```json
[
  { "name": "Holtin", "price": 5340, "supplier": "Supplier B", "commissionPct": 20 },
  { "name": "Radison", "price": 5900, "supplier": "Supplier A", "commissionPct": 13 }
]
```

```jsonc
// GET /health while Supplier B is down → 503
{ "status": "degraded", "dependencies": { "supplierA": "up", "supplierB": "down", "redis": "up" } }
```

Mock data covers `delhi` (overlapping names across both suppliers) and `mumbai`. Any other city returns `[]`.

## Testing

| Layer | What it proves | Run |
|---|---|---|
| Unit ([`selectBestOffers.test.ts`](src/lib/selectBestOffers.test.ts)) | Dedupe, cheapest wins, name normalisation, ties, empty input | `npm test` |
| Workflow ([`workflows.test.ts`](src/temporal/workflows.test.ts)) | The real workflow on a local Temporal test server with stubbed activities: both up, one down (asserts exactly 3 attempts and the partial result), both down (fails, nothing cached) | `npm test` |
| API ([Postman collection](postman/hotel-offer-orchestrator.postman_collection.json)) | 28 requests in 6 folders against the full Docker stack: health, search (`delhi` overlaps, `mumbai`, case-insensitive city, no results), price filters (range, min only, max only, no matches), bad requests, supplier outage (one down → partial `200` with the header, both down → `502`, recovery) and the raw mock suppliers. Every request has a saved example response | `npx newman run postman/hotel-offer-orchestrator.postman_collection.json` |

CI ([`.github/workflows/ci.yml`](.github/workflows/ci.yml)) runs all three on every push and pull request: type-check and tests, then `docker compose up` plus Newman against the real stack.

### Run without Docker for the app

```bash
npm install
docker compose up -d redis temporal
npm run dev:worker   # terminal 1
npm run dev:api      # terminal 2
```

Redis isn't published to the host in Compose (to avoid clashing with a local Redis), so for this mode either add `ports: ["6379:6379"]` to the `redis` service or point `REDIS_URL` at your own Redis.

| Env var | Default |
|---|---|
| `PORT` | `3000` |
| `REDIS_URL` | `redis://localhost:6379` |
| `TEMPORAL_ADDRESS` | `localhost:7233` |
| `TEMPORAL_NAMESPACE` | `default` |
| `SUPPLIER_BASE_URL` | `http://localhost:3000` (where the worker reaches the suppliers) |
| `CACHE_TTL_SECONDS` | `300` |

## What I'd do before production

In rough priority order:

1. **Request coalescing.** Use a deterministic workflow ID per city (`hotel-offers-delhi`) with Temporal's `WorkflowIdConflictPolicy.USE_EXISTING`, so concurrent searches for the same city share one supplier fan-out instead of stampeding the suppliers.
2. **Stale-while-revalidate cache.** Never overwrite a complete list with a partial one while the complete one is still fresh, and serve stale data with a background refresh instead of blocking on the suppliers.
3. **Circuit breaker per supplier.** Skip a supplier that is known to be down instead of paying the retry latency on every request.
4. **Observability.** Structured JSON logs with a request ID propagated into the workflow, OpenTelemetry interceptors for Temporal, and metrics for supplier latency and error rate, cache hit ratio, and the rate of partial responses. Alert on the partial-response rate.
5. **Contract validation at the boundary.** Use a schema (e.g. zod) for supplier responses, with versioning, instead of the current minimal checks.
6. **Real infrastructure.** Temporal Cloud or a persistent cluster, Redis with auth, TLS and memory limits, secrets from a secret manager, and readiness and liveness probes split (`/health` today calls the suppliers, which is right for a dashboard but wrong for a liveness probe).
7. **API hygiene.** Auth, rate limiting, pagination, and an OpenAPI spec.

## Questions I'd raise with the product owner

The brief leaves these open. They change the design, so I'd settle them before building further:

- **Is matching hotels by name good enough?** "Radison" vs "Radisson Blu Connaught Place" would not match, and two different hotels with the same name in one city would wrongly merge. Real aggregators map supplier IDs to a canonical hotel ID.
- **What does "best" mean?** I used the lowest price for the customer. The data also carries `commissionPct`, so is the goal lowest price, or highest margin for us at a comparable price?
- **Are the prices comparable?** There is no currency, check-in date, room type, occupancy or tax treatment. Comparing prices across suppliers is only meaningful if those match.
- **How fresh must prices be?** That decides the cache TTL, and whether a filtered request may serve cached prices at all.
- **Should a partial response be visible to users** (e.g. "some results may be missing"), or is the header enough?
