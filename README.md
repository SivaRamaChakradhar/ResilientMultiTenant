# Resilient Multi-Tenant API (TypeScript)

This project implements a resilient multi-tenant REST API using the **bulkhead pattern**.

It isolates resources per tenant tier (`free`, `pro`, `enterprise`) with:

- Separate PostgreSQL connection pools per tier.
- Separate request worker pools per tier.
- Tier-specific rate limiting (`free`, `pro`) and no limit for `enterprise`.
- Independent circuit breakers per tier.

## Architecture

### Bulkheads by Tier

- **DB Pools**
  - `free`: max 5
  - `pro`: max 20
  - `enterprise`: max 50
- **Worker Pools**
  - `free`: pool size 10
  - `pro`: pool size 30
  - `enterprise`: pool size 60
- **Rate Limits**
  - `free`: 100 req/min
  - `pro`: 1000 req/min
  - `enterprise`: unlimited
- **Circuit Breakers**
  - One per tier
  - Opens after configurable consecutive failures (`CB_FAILURE_THRESHOLD`, default 5)
  - Auto transitions to `HALF_OPEN` after `CB_RESET_TIMEOUT_MS`

## Endpoints

- `GET /health`
  - Response: `{ "status": "healthy" }`
- `GET /api/data`
  - Header required: `X-Tenant-Tier: free|pro|enterprise`
  - Query option for testing breakers: `?force_error=true`
- `GET /metrics/bulkheads`
  - Returns connection pool, worker pool, and breaker status for each tier.

## Project Files

- `Dockerfile`
- `docker-compose.yml`
- `init-db.sql`
- `.env.example`
- `load-test.sh`
- `src/server.ts`

## Run Locally with Docker Compose

1. Create environment file:

   ```bash
   cp .env.example .env
   ```

2. Start services:

   ```bash
   docker-compose up --build
   ```

3. Validate health:

   ```bash
   curl -s http://localhost:8080/health
   ```

## Verification Commands

### Data endpoint by tier

```bash
curl -s -H "X-Tenant-Tier: free" http://localhost:8080/api/data
curl -s -H "X-Tenant-Tier: pro" http://localhost:8080/api/data
curl -s -H "X-Tenant-Tier: enterprise" http://localhost:8080/api/data
```

### Missing header check (expects 400)

```bash
curl -i http://localhost:8080/api/data
```

### Metrics

```bash
curl -s http://localhost:8080/metrics/bulkheads
```

### Circuit breaker isolation test

Trip `free` breaker:

```bash
for i in $(seq 1 6); do
  curl -i -H "X-Tenant-Tier: free" "http://localhost:8080/api/data?force_error=true"
done
```

Check metrics and confirm only `free` breaker opens:

```bash
curl -s http://localhost:8080/metrics/bulkheads
```

Verify `pro` still works:

```bash
curl -i -H "X-Tenant-Tier: pro" http://localhost:8080/api/data
```

## Load Test Script

Run:

```bash
bash load-test.sh
```

What it does:

- Generates heavy concurrent load on `free`.
- Generates low steady load on `pro` and `enterprise`.
- Prints periodic `/metrics/bulkheads` snapshots.
- Prints summary including status code counts and average latency per tier.

Expected behavior:

- `free` should show throttling (`429`) and potentially `503` under failure pressure.
- `pro` and `enterprise` should remain mostly successful (`200`) with low latency.

## Notes

- This project uses in-memory rate limiting and circuit breaker state for demonstration.
- In production, you would externalize this state (e.g., Redis) and enforce authenticated tier mapping.