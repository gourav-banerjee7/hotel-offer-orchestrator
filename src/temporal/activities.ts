import { log } from '@temporalio/activity';
import { config } from '../config';
import { saveHotels } from '../redisStore';
import type { HotelOffer, SupplierHotel, SupplierId } from '../types';

export async function fetchSupplierHotels(supplier: SupplierId, city: string): Promise<SupplierHotel[]> {
  const url = `${config.supplierBaseUrl}/supplier${supplier}/hotels?city=${encodeURIComponent(city)}`;
  const res = await fetch(url, { signal: AbortSignal.timeout(3000) });
  if (!res.ok) {
    // Throwing lets Temporal retry according to the workflow's retry policy.
    throw new Error(`Supplier ${supplier} responded ${res.status}`);
  }
  const body: unknown = await res.json();
  if (!Array.isArray(body)) throw new Error(`Supplier ${supplier} returned a non-array body`);
  // Drop malformed entries rather than letting one bad record break the comparison.
  const hotels = body.filter(
    (h): h is SupplierHotel => typeof h?.name === 'string' && h.name.trim() !== '' && Number.isFinite(h?.price),
  );
  if (hotels.length < body.length) {
    log.warn('Dropped malformed supplier records', { supplier, dropped: body.length - hotels.length });
  }
  log.info('Fetched supplier hotels', { supplier, city, count: hotels.length });
  return hotels;
}

export async function cacheHotels(city: string, hotels: HotelOffer[]): Promise<void> {
  await saveHotels(city, hotels);
  log.info('Cached deduplicated hotels', { city, count: hotels.length });
}
