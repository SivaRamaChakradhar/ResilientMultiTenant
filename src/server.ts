import dotenv from 'dotenv';
import express, { Request, Response } from 'express';
import { Pool } from 'pg';

dotenv.config();

type Tier = 'free' | 'pro' | 'enterprise';
type BreakerState = 'CLOSED' | 'OPEN' | 'HALF_OPEN';

const TIERS: Tier[] = ['free', 'pro', 'enterprise'];

const API_PORT = Number(process.env.API_PORT ?? 8080);
const DATABASE_URL = process.env.DATABASE_URL;

if (!DATABASE_URL) {
  throw new Error('DATABASE_URL is required');
}

const poolMaxByTier: Record<Tier, number> = {
  free: Number(process.env.FREE_DB_POOL_MAX ?? 5),
  pro: Number(process.env.PRO_DB_POOL_MAX ?? 20),
  enterprise: Number(process.env.ENTERPRISE_DB_POOL_MAX ?? 50),
};

const threadPoolSizeByTier: Record<Tier, number> = {
  free: Number(process.env.FREE_THREAD_POOL_SIZE ?? 10),
  pro: Number(process.env.PRO_THREAD_POOL_SIZE ?? 30),
  enterprise: Number(process.env.ENTERPRISE_THREAD_POOL_SIZE ?? 60),
};

const rateLimitsPerMinute: Partial<Record<Tier, number>> = {
  free: Number(process.env.FREE_RATE_LIMIT_PER_MIN ?? 100),
  pro: Number(process.env.PRO_RATE_LIMIT_PER_MIN ?? 1000),
};

const breakerFailureThreshold = Number(process.env.CB_FAILURE_THRESHOLD ?? 5);
const breakerResetTimeoutMs = Number(process.env.CB_RESET_TIMEOUT_MS ?? 30000);

class CircuitOpenError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CircuitOpenError';
  }
}

class CircuitBreaker {
  private state: BreakerState = 'CLOSED';
  private consecutiveFailures = 0;
  private openedAt = 0;

  constructor(
    private readonly failureThreshold: number,
    private readonly resetTimeoutMs: number,
  ) {}

  getMetrics() {
    return {
      state: this.state,
      failures: this.consecutiveFailures,
    };
  }

  private isResetTimeoutElapsed(): boolean {
    if (this.openedAt === 0) {
      return false;
    }
    return Date.now() - this.openedAt >= this.resetTimeoutMs;
  }

  private canProceed(): boolean {
    if (this.state === 'OPEN') {
      if (this.isResetTimeoutElapsed()) {
        this.state = 'HALF_OPEN';
        return true;
      }
      return false;
    }
    return true;
  }

  private onSuccess() {
    this.consecutiveFailures = 0;
    this.state = 'CLOSED';
    this.openedAt = 0;
  }

  private onFailure() {
    if (this.state === 'HALF_OPEN') {
      this.state = 'OPEN';
      this.openedAt = Date.now();
      this.consecutiveFailures = this.failureThreshold;
      return;
    }

    this.consecutiveFailures += 1;
    if (this.consecutiveFailures >= this.failureThreshold) {
      this.state = 'OPEN';
      this.openedAt = Date.now();
    }
  }

  async execute<T>(operation: () => Promise<T>): Promise<T> {
    if (!this.canProceed()) {
      throw new CircuitOpenError('Circuit breaker is OPEN for this tier');
    }

    try {
      const result = await operation();
      this.onSuccess();
      return result;
    } catch (error) {
      this.onFailure();
      throw error;
    }
  }
}

type QueuedTask<T> = {
  fn: () => Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
};

class WorkerPool {
  private activeCount = 0;
  private queue: Array<QueuedTask<unknown>> = [];

  constructor(private readonly concurrency: number) {}

  getMetrics() {
    return {
      active: this.activeCount,
      queued: this.queue.length,
      poolSize: this.concurrency,
    };
  }

  submit<T>(fn: () => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      this.queue.push({ fn, resolve, reject } as QueuedTask<unknown>);
      this.processQueue();
    });
  }

  private processQueue() {
    while (this.activeCount < this.concurrency && this.queue.length > 0) {
      const task = this.queue.shift() as QueuedTask<unknown>;
      this.activeCount += 1;

      Promise.resolve()
        .then(task.fn)
        .then(task.resolve)
        .catch(task.reject)
        .finally(() => {
          this.activeCount -= 1;
          this.processQueue();
        });
    }
  }
}

class FixedWindowRateLimiter {
  private currentWindowStart = Date.now();
  private count = 0;

  constructor(private readonly maxPerMinute: number) {}

  allow(): boolean {
    const now = Date.now();
    if (now - this.currentWindowStart >= 60_000) {
      this.currentWindowStart = now;
      this.count = 0;
    }

    if (this.count >= this.maxPerMinute) {
      return false;
    }

    this.count += 1;
    return true;
  }
}

const dbPools: Record<Tier, Pool> = {
  free: new Pool({ connectionString: DATABASE_URL, max: poolMaxByTier.free }),
  pro: new Pool({ connectionString: DATABASE_URL, max: poolMaxByTier.pro }),
  enterprise: new Pool({ connectionString: DATABASE_URL, max: poolMaxByTier.enterprise }),
};

const workerPools: Record<Tier, WorkerPool> = {
  free: new WorkerPool(threadPoolSizeByTier.free),
  pro: new WorkerPool(threadPoolSizeByTier.pro),
  enterprise: new WorkerPool(threadPoolSizeByTier.enterprise),
};

const circuitBreakers: Record<Tier, CircuitBreaker> = {
  free: new CircuitBreaker(breakerFailureThreshold, breakerResetTimeoutMs),
  pro: new CircuitBreaker(breakerFailureThreshold, breakerResetTimeoutMs),
  enterprise: new CircuitBreaker(breakerFailureThreshold, breakerResetTimeoutMs),
};

const rateLimiters: Partial<Record<Tier, FixedWindowRateLimiter>> = {
  free: new FixedWindowRateLimiter(rateLimitsPerMinute.free ?? 100),
  pro: new FixedWindowRateLimiter(rateLimitsPerMinute.pro ?? 1000),
};

function toTier(value: string | undefined): Tier | null {
  if (!value) {
    return null;
  }

  const normalized = value.toLowerCase().trim();
  return TIERS.includes(normalized as Tier) ? (normalized as Tier) : null;
}

const app = express();

app.get('/health', (_req: Request, res: Response) => {
  res.status(200).json({ status: 'healthy' });
});

app.get('/api/data', async (req: Request, res: Response) => {
  const tier = toTier(req.header('X-Tenant-Tier'));
  if (!tier) {
    res.status(400).json({ error: 'Missing or invalid X-Tenant-Tier header. Use free, pro, or enterprise.' });
    return;
  }

  const limiter = rateLimiters[tier];
  if (limiter && !limiter.allow()) {
    res.status(429).json({ error: `Rate limit exceeded for ${tier} tier` });
    return;
  }

  const breaker = circuitBreakers[tier];
  const workerPool = workerPools[tier];
  const dbPool = dbPools[tier];
  const forceError = String(req.query.force_error ?? 'false').toLowerCase() === 'true';

  try {
    const rows = await workerPool.submit(async () => {
      const result = await breaker.execute(async () => {
        if (forceError) {
          throw new Error(`Forced downstream failure for ${tier}`);
        }

        const queryResult = await dbPool.query(
          'SELECT id, tier, payload, created_at FROM tenant_data WHERE tier = $1 ORDER BY id',
          [tier],
        );
        return queryResult.rows;
      });

      return result;
    });

    res.status(200).json(rows);
  } catch (error) {
    if (error instanceof CircuitOpenError) {
      res.status(503).json({ error: `Circuit breaker is OPEN for ${tier} tier` });
      return;
    }

    if (forceError) {
      res.status(503).json({ error: `Simulated database failure for ${tier} tier` });
      return;
    }

    res.status(500).json({ error: 'Internal server error' });
  }
});

app.get('/metrics/bulkheads', (_req: Request, res: Response) => {
  const metrics = {
    free: {
      connectionPool: {
        active: dbPools.free.totalCount - dbPools.free.idleCount,
        idle: dbPools.free.idleCount,
        pending: dbPools.free.waitingCount,
        max: poolMaxByTier.free,
      },
      threadPool: workerPools.free.getMetrics(),
      circuitBreaker: circuitBreakers.free.getMetrics(),
    },
    pro: {
      connectionPool: {
        active: dbPools.pro.totalCount - dbPools.pro.idleCount,
        idle: dbPools.pro.idleCount,
        pending: dbPools.pro.waitingCount,
        max: poolMaxByTier.pro,
      },
      threadPool: workerPools.pro.getMetrics(),
      circuitBreaker: circuitBreakers.pro.getMetrics(),
    },
    enterprise: {
      connectionPool: {
        active: dbPools.enterprise.totalCount - dbPools.enterprise.idleCount,
        idle: dbPools.enterprise.idleCount,
        pending: dbPools.enterprise.waitingCount,
        max: poolMaxByTier.enterprise,
      },
      threadPool: workerPools.enterprise.getMetrics(),
      circuitBreaker: circuitBreakers.enterprise.getMetrics(),
    },
  };

  res.status(200).json(metrics);
});

const server = app.listen(API_PORT, () => {
  console.log(`API listening on port ${API_PORT}`);
});

async function shutdown() {
  server.close();
  await Promise.all(Object.values(dbPools).map((pool) => pool.end()));
  process.exit(0);
}

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
