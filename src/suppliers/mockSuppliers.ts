import { Router } from 'express';
import type { SupplierHotel, SupplierId } from '../types';

// Hardcoded data with overlapping names across suppliers so the comparison is meaningful.
const data: Record<SupplierId, SupplierHotel[]> = {
  A: [
    { hotelId: 'a1', name: 'Holtin', price: 6000, city: 'delhi', commissionPct: 10 },
    { hotelId: 'a2', name: 'Radison', price: 5900, city: 'delhi', commissionPct: 13 },
    { hotelId: 'a3', name: 'Taj Palace', price: 12000, city: 'delhi', commissionPct: 15 },
    { hotelId: 'a4', name: 'Lemon Tree', price: 3500, city: 'delhi', commissionPct: 8 },
    { hotelId: 'a5', name: 'Trident', price: 9800, city: 'mumbai', commissionPct: 12 },
    { hotelId: 'a6', name: 'Sea Breeze', price: 4200, city: 'mumbai', commissionPct: 9 },
  ],
  B: [
    { hotelId: 'b1', name: 'Holtin', price: 5340, city: 'delhi', commissionPct: 20 },
    { hotelId: 'b2', name: 'Radison', price: 6100, city: 'delhi', commissionPct: 18 },
    { hotelId: 'b3', name: 'Taj Palace', price: 11500, city: 'delhi', commissionPct: 14 },
    { hotelId: 'b4', name: 'The Oberoi', price: 15000, city: 'delhi', commissionPct: 11 },
    { hotelId: 'b5', name: 'Trident', price: 10200, city: 'mumbai', commissionPct: 16 },
  ],
};

// In-memory "down" switch so a supplier outage can be simulated from Postman.
const down: Record<SupplierId, boolean> = { A: false, B: false };

export function mockSuppliersRouter(): Router {
  const router = Router();

  for (const id of ['A', 'B'] as const) {
    router.get(`/supplier${id}/hotels`, (req, res) => {
      if (down[id]) {
        res.status(503).json({ error: `Supplier ${id} is unavailable (simulated)` });
        return;
      }
      const city = typeof req.query.city === 'string' ? req.query.city.trim().toLowerCase() : undefined;
      res.json(city ? data[id].filter((h) => h.city === city) : data[id]);
    });

    router.post(`/supplier${id}/simulate-down`, (_req, res) => {
      down[id] = true;
      res.json({ supplier: id, down: true });
    });

    router.post(`/supplier${id}/simulate-up`, (_req, res) => {
      down[id] = false;
      res.json({ supplier: id, down: false });
    });
  }

  return router;
}
