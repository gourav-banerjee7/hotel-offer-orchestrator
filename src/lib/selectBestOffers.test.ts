import { test } from 'node:test';
import assert from 'node:assert/strict';
import { selectBestOffers } from './selectBestOffers';

const hotel = (name: string, price: number, commissionPct = 10) => ({
  hotelId: name,
  name,
  price,
  city: 'delhi',
  commissionPct,
});

test('keeps the cheaper offer when both suppliers list a hotel', () => {
  const result = selectBestOffers([
    { supplier: 'Supplier A', hotels: [hotel('Holtin', 6000, 10)] },
    { supplier: 'Supplier B', hotels: [hotel('Holtin', 5340, 20)] },
  ]);
  assert.deepEqual(result, [{ name: 'Holtin', price: 5340, supplier: 'Supplier B', commissionPct: 20 }]);
});

test('keeps hotels that only one supplier returns', () => {
  const result = selectBestOffers([
    { supplier: 'Supplier A', hotels: [hotel('Radison', 5900, 13)] },
    { supplier: 'Supplier B', hotels: [hotel('Taj', 9000)] },
  ]);
  assert.deepEqual(
    result.map((h) => [h.name, h.supplier]),
    [
      ['Radison', 'Supplier A'],
      ['Taj', 'Supplier B'],
    ],
  );
});

test('matches names regardless of case and surrounding whitespace', () => {
  const result = selectBestOffers([
    { supplier: 'Supplier A', hotels: [hotel('Holtin', 6000)] },
    { supplier: 'Supplier B', hotels: [hotel(' holtin ', 5000)] },
  ]);
  assert.equal(result.length, 1);
  assert.equal(result[0].supplier, 'Supplier B');
});

test('on a price tie the first supplier wins', () => {
  const result = selectBestOffers([
    { supplier: 'Supplier A', hotels: [hotel('Lemon Tree', 4000)] },
    { supplier: 'Supplier B', hotels: [hotel('Lemon Tree', 4000)] },
  ]);
  assert.equal(result[0].supplier, 'Supplier A');
});

test('returns an empty list when no supplier has hotels', () => {
  assert.deepEqual(selectBestOffers([{ supplier: 'Supplier A', hotels: [] }]), []);
});
