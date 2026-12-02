# Hotel Offer Orchestrator

Aggregates hotel offers from two mock suppliers, dedupes hotels by name, keeps the best price per hotel, and supports price-range filtering from Redis.

**Stack:** Node.js 20 (TypeScript) · Express · Temporal · Redis · Docker Compose

## How it works

```
GET /api/hotels?city=delhi
        │
        ▼
   Express API ──start──▶ Temporal: hotelOffersWorkflow(city)
                              ├─ fetchSupplierHotels(A) ┐ in parallel,
                              ├─ fetchSupplierHotels(B) ┘ 3 attempts each
                              ├─ selectBestOffers()  (dedupe by name, cheapest wins)
                              └─ cacheHotels()       (Redis sorted set, score = price)

GET /api/hotels?city=delhi&minPrice=5000&maxPrice=7000
        └─▶ ZRANGEBYSCORE hotels:delhi 5000 7000   (runs the workflow first if the city isn't cached)
```

- **Dedupe:** hotel names are matched ignoring case and surrounding whitespace. The cheaper offer wins; on a tie, Supplier A wins. Results are sorted by price.
- **Supplier failure:** if one supplier still fails after retries, the workflow returns the other supplier's hotels and the API adds the `X-Unavailable-Suppliers` header. If both fail, the API returns `502`.
- **Redis:** one sorted set per city (`hotels:<city>`), member = offer JSON, score = price, TTL 5 minutes (`CACHE_TTL_SECONDS`). The price filter runs inside Redis.
- An unfiltered request always runs the workflow (fresh prices) and refreshes the cache.

## Run with Docker

```bash
docker compose up --build
```

| Service | URL |
|---|---|
| API | http://localhost:3000 |
| Temporal Web UI | http://localhost:8233 |

Redis is only reachable inside the compose network.

## Run locally (without Docker for the app)

```bash
npm install
docker compose up -d redis temporal   # or your own Redis + `temporal server start-dev`
npm run dev:worker                    # terminal 1
npm run dev:api                       # terminal 2
```

If you run Redis yourself, set `REDIS_URL` (default `redis://localhost:6379`).

## API

| Method | Path | Notes |
|---|---|---|
| GET | `/api/hotels?city=delhi` | Best offer per hotel. `city` is required. |
| GET | `/api/hotels?city=delhi&minPrice=5000&maxPrice=7000` | Either bound is optional. Filtered in Redis. |
| GET | `/supplierA/hotels`, `/supplierB/hotels` | Mock suppliers. Optional `?city=`. |
| POST | `/supplierA/simulate-down` · `/simulate-up` (same for B) | Makes a mock supplier return `503` (for testing). |
| GET | `/health` | Status of Supplier A, Supplier B and Redis. `200` when all are up, `503` otherwise. |

Example response:

```json
[
  { "name": "Holtin", "price": 5340, "supplier": "Supplier B", "commissionPct": 20 },
  { "name": "Radison", "price": 5900, "supplier": "Supplier A", "commissionPct": 13 }
]
```

Mock data covers `delhi` (overlapping names across both suppliers) and `mumbai`. Any other city returns `[]`.

## Tests

```bash
npm test                                                                  # unit tests (dedupe logic)
npx newman run postman/hotel-offer-orchestrator.postman_collection.json   # API tests, stack must be running
```

The Postman collection (`postman/`) covers: a valid city with overlaps, price filtering, a city with no results, validation errors, and Supplier B being down.

## Configuration

| Env var | Default |
|---|---|
| `PORT` | `3000` |
| `REDIS_URL` | `redis://localhost:6379` |
| `TEMPORAL_ADDRESS` | `localhost:7233` |
| `TEMPORAL_NAMESPACE` | `default` |
| `SUPPLIER_BASE_URL` | `http://localhost:3000` (where the worker reaches the mock suppliers) |
| `CACHE_TTL_SECONDS` | `300` |

## Assumptions

- The supplier endpoints in the brief take no city parameter, but the sample data has a `city` field, so the mocks accept an optional `?city=` filter.
- "Deploy" is taken to mean Docker Compose, since the DevOps section only asks for containerisation.
- The Temporal server is the single-binary dev server (in-memory). That is fine for this exercise but not for production.
- If a supplier is down, the partial list is still cached, so filtered requests return it until the next unfiltered request or the TTL expires.
