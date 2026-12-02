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
  const hotels = (await res.json()) as SupplierHotel[];
  log.info('Fetched supplier hotels', { supplier, city, count: hotels.length });
  return hotels;
}

export async function cacheHotels(city: string, hotels: HotelOffer[]): Promise<void> {
  await saveHotels(city, hotels);
  log.info('Cached deduplicated hotels', { city, count: hotels.length });
}
