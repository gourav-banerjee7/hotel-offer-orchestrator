import type { HotelOffer, SupplierHotel } from '../types';

export interface SupplierListing {
  supplier: string;
  hotels: SupplierHotel[];
}

/**
 * Dedupes hotels by name (case- and whitespace-insensitive) and keeps the cheapest
 * offer for each. On a price tie the earlier supplier in `listings` wins.
 * Result is sorted by price ascending.
 *
 * Pure and deterministic, so it is safe to call from Temporal workflow code.
 */
export function selectBestOffers(listings: SupplierListing[]): HotelOffer[] {
  const best = new Map<string, HotelOffer>();

  for (const { supplier, hotels } of listings) {
    for (const hotel of hotels) {
      const key = hotel.name.trim().toLowerCase();
      const current = best.get(key);
      if (!current || hotel.price < current.price) {
        best.set(key, {
          name: hotel.name.trim(),
          price: hotel.price,
          supplier,
          commissionPct: hotel.commissionPct,
        });
      }
    }
  }

  return [...best.values()].sort((a, b) => a.price - b.price || a.name.localeCompare(b.name));
}
