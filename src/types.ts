export type SupplierId = 'A' | 'B';

/** Shape returned by a supplier API. */
export interface SupplierHotel {
  hotelId: string;
  name: string;
  price: number;
  city: string;
  commissionPct: number;
}

/** Shape returned to API clients. */
export interface HotelOffer {
  name: string;
  price: number;
  supplier: string;
  commissionPct: number;
}

export interface HotelOffersResult {
  hotels: HotelOffer[];
  unavailableSuppliers: string[];
}
