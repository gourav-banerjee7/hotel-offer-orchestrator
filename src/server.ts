import { randomUUID } from 'node:crypto';
import express, { type NextFunction, type Request, type Response } from 'express';
import { Client, Connection, WorkflowFailedError } from '@temporalio/client';
import { config } from './config';
import { findHotelsByPrice, hasHotels, redis } from './redisStore';
import { mockSuppliersRouter } from './suppliers/mockSuppliers';
import type { hotelOffersWorkflow } from './temporal/workflows';
import type { HotelOffersResult } from './types';

class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

function parsePrice(value: unknown, name: string): number | undefined {
  if (value === undefined || value === '') return undefined;
  const n = Number(value);
  if (typeof value !== 'string' || !Number.isFinite(n) || n < 0) {
    throw new HttpError(400, `${name} must be a non-negative number`);
  }
  return n;
}

async function main() {
  const connection = await Connection.connect({ address: config.temporalAddress });
  const temporal = new Client({ connection, namespace: config.temporalNamespace });

  async function runHotelOffersWorkflow(city: string): Promise<HotelOffersResult> {
    try {
      return await temporal.workflow.execute<typeof hotelOffersWorkflow>('hotelOffersWorkflow', {
        taskQueue: config.taskQueue,
        workflowId: `hotel-offers-${city}-${randomUUID()}`,
        args: [city],
        workflowExecutionTimeout: '30 seconds',
      });
    } catch (err) {
      if (err instanceof WorkflowFailedError) throw new HttpError(502, err.cause?.message ?? err.message);
      throw err;
    }
  }

  const app = express();
  app.use(mockSuppliersRouter());

  app.get('/api/hotels', async (req, res) => {
    const city = typeof req.query.city === 'string' ? req.query.city.trim().toLowerCase() : '';
    if (!city) throw new HttpError(400, 'city query parameter is required');
    // City ends up in a Redis key and a workflow ID, so keep it to plain names.
    if (!/^[a-z][a-z .-]{0,63}$/.test(city)) throw new HttpError(400, 'city must be a plain city name');

    const minPrice = parsePrice(req.query.minPrice, 'minPrice');
    const maxPrice = parsePrice(req.query.maxPrice, 'maxPrice');
    if (minPrice !== undefined && maxPrice !== undefined && minPrice > maxPrice) {
      throw new HttpError(400, 'minPrice cannot be greater than maxPrice');
    }

    // No price filter: always run the workflow so results are fresh (it also refreshes the cache).
    if (minPrice === undefined && maxPrice === undefined) {
      const result = await runHotelOffersWorkflow(city);
      if (result.unavailableSuppliers.length) {
        res.set('X-Unavailable-Suppliers', result.unavailableSuppliers.join(', '));
      }
      res.json(result.hotels);
      return;
    }

    // Price filter: served from Redis. Populate it first if this city isn't cached yet.
    if (!(await hasHotels(city))) {
      const result = await runHotelOffersWorkflow(city);
      if (result.unavailableSuppliers.length) {
        res.set('X-Unavailable-Suppliers', result.unavailableSuppliers.join(', '));
      }
    }
    res.json(await findHotelsByPrice(city, minPrice, maxPrice));
  });

  app.get('/health', async (_req, res) => {
    const check = async (fn: () => Promise<unknown>) => {
      try {
        await fn();
        return 'up';
      } catch {
        return 'down';
      }
    };
    const supplier = (id: string) => async () => {
      const r = await fetch(`${config.supplierBaseUrl}/supplier${id}/hotels`, { signal: AbortSignal.timeout(2000) });
      if (!r.ok) throw new Error(String(r.status));
    };

    const [supplierA, supplierB, redisStatus] = await Promise.all([
      check(supplier('A')),
      check(supplier('B')),
      check(() => redis.ping()),
    ]);
    const dependencies = { supplierA, supplierB, redis: redisStatus };
    const healthy = Object.values(dependencies).every((s) => s === 'up');
    res.status(healthy ? 200 : 503).json({ status: healthy ? 'ok' : 'degraded', dependencies });
  });

  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof HttpError) {
      res.status(err.status).json({ error: err.message });
      return;
    }
    console.error('Unhandled error', err);
    res.status(500).json({ error: 'Internal server error' });
  });

  const server = app.listen(config.port, () => console.log(`API listening on :${config.port}`));

  // Graceful shutdown: stop taking requests, let in-flight ones finish, then close clients.
  const shutdown = (signal: string) => {
    console.log(`${signal} received, shutting down`);
    server.close(async () => {
      await Promise.allSettled([redis.quit(), connection.close()]);
      process.exit(0);
    });
  };
  process.once('SIGTERM', () => shutdown('SIGTERM'));
  process.once('SIGINT', () => shutdown('SIGINT'));
}

main().catch((err) => {
  console.error('API failed to start', err);
  process.exit(1);
});
