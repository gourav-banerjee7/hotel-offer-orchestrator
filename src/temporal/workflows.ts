import { ApplicationFailure, log, proxyActivities } from '@temporalio/workflow';
import type * as activities from './activities';
import { selectBestOffers, type SupplierListing } from '../lib/selectBestOffers';
import type { HotelOffersResult, SupplierId } from '../types';

const { fetchSupplierHotels, cacheHotels } = proxyActivities<typeof activities>({
  startToCloseTimeout: '5 seconds',
  retry: { maximumAttempts: 3, initialInterval: '300 milliseconds' },
});

const SUPPLIERS: SupplierId[] = ['A', 'B'];

export async function hotelOffersWorkflow(city: string): Promise<HotelOffersResult> {
  // Call both suppliers in parallel; one failing should not sink the whole request.
  const results = await Promise.allSettled(SUPPLIERS.map((id) => fetchSupplierHotels(id, city)));

  const listings: SupplierListing[] = [];
  const unavailableSuppliers: string[] = [];
  results.forEach((result, i) => {
    const supplier = `Supplier ${SUPPLIERS[i]}`;
    if (result.status === 'fulfilled') {
      listings.push({ supplier, hotels: result.value });
    } else {
      unavailableSuppliers.push(supplier);
      log.warn('Supplier failed after retries', { supplier, city, error: String(result.reason) });
    }
  });

  if (listings.length === 0) {
    throw ApplicationFailure.nonRetryable('All suppliers are unavailable', 'AllSuppliersDown');
  }

  const hotels = selectBestOffers(listings);
  await cacheHotels(city, hotels);
  return { hotels, unavailableSuppliers };
}
