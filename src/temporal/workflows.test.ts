import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { TestWorkflowEnvironment } from '@temporalio/testing';
import { Worker } from '@temporalio/worker';
import { WorkflowFailedError } from '@temporalio/client';
import type { HotelOffer, SupplierHotel, SupplierId } from '../types';
import type { hotelOffersWorkflow } from './workflows';

// Runs the real workflow on a local Temporal test server with stubbed activities,
// so retries and partial-failure handling are exercised for real.

let env: TestWorkflowEnvironment;

before(async () => {
  env = await TestWorkflowEnvironment.createLocal();
});

after(async () => {
  await env?.teardown();
});

const hotel = (name: string, price: number): SupplierHotel => ({
  hotelId: name,
  name,
  price,
  city: 'delhi',
  commissionPct: 10,
});

async function run(suppliers: Partial<Record<SupplierId, SupplierHotel[] | 'down'>>) {
  const calls: Record<SupplierId, number> = { A: 0, B: 0 };
  const cached: HotelOffer[][] = [];
  const taskQueue = `test-${randomUUID()}`;

  const worker = await Worker.create({
    connection: env.nativeConnection,
    taskQueue,
    workflowsPath: require.resolve('./workflows'),
    activities: {
      async fetchSupplierHotels(id: SupplierId) {
        calls[id]++;
        const result = suppliers[id];
        if (result === 'down' || result === undefined) throw new Error(`Supplier ${id} responded 503`);
        return result;
      },
      async cacheHotels(_city: string, hotels: HotelOffer[]) {
        cached.push(hotels);
      },
    },
  });

  const exec = () =>
    env.client.workflow.execute<typeof hotelOffersWorkflow>('hotelOffersWorkflow', {
      taskQueue,
      workflowId: randomUUID(),
      args: ['delhi'],
    });

  const outcome = await worker.runUntil(exec().then((r) => ({ ok: true as const, r }), (e) => ({ ok: false as const, e })));
  return { outcome, calls, cached };
}

test('both suppliers up: dedupes, picks cheapest, caches the result', async () => {
  const { outcome, cached } = await run({
    A: [hotel('Holtin', 6000), hotel('Radison', 5900)],
    B: [hotel('Holtin', 5340)],
  });
  assert.ok(outcome.ok);
  assert.deepEqual(outcome.r.unavailableSuppliers, []);
  assert.deepEqual(
    outcome.r.hotels.map((h) => [h.name, h.price, h.supplier]),
    [
      ['Holtin', 5340, 'Supplier B'],
      ['Radison', 5900, 'Supplier A'],
    ],
  );
  assert.deepEqual(cached, [outcome.r.hotels]);
});

test('one supplier down: retries it 3 times, returns the other supplier, reports the outage', async () => {
  const { outcome, calls } = await run({ A: [hotel('Holtin', 6000)], B: 'down' });
  assert.ok(outcome.ok);
  assert.equal(calls.B, 3);
  assert.deepEqual(outcome.r.unavailableSuppliers, ['Supplier B']);
  assert.deepEqual(
    outcome.r.hotels.map((h) => h.supplier),
    ['Supplier A'],
  );
});

test('both suppliers down: workflow fails without caching anything', async () => {
  const { outcome, cached } = await run({ A: 'down', B: 'down' });
  assert.ok(!outcome.ok);
  assert.ok(outcome.e instanceof WorkflowFailedError);
  assert.match(String(outcome.e.cause?.message), /All suppliers are unavailable/);
  assert.equal(cached.length, 0);
});
