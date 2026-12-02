import Redis from 'ioredis';
import { config } from './config';
import type { HotelOffer } from './types';

export const redis = new Redis(config.redisUrl, { maxRetriesPerRequest: 2 });

// One sorted set per city: score = price, member = the offer as JSON.
// That makes price filtering a single ZRANGEBYSCORE inside Redis.
const key = (city: string) => `hotels:${city}`;

export async function saveHotels(city: string, hotels: HotelOffer[]): Promise<void> {
  const tx = redis.multi().del(key(city));
  if (hotels.length > 0) {
    tx.zadd(key(city), ...hotels.flatMap((h) => [h.price, JSON.stringify(h)]));
    tx.expire(key(city), config.cacheTtlSeconds);
  }
  await tx.exec();
}

export async function hasHotels(city: string): Promise<boolean> {
  return (await redis.exists(key(city))) === 1;
}

export async function findHotelsByPrice(city: string, min?: number, max?: number): Promise<HotelOffer[]> {
  const members = await redis.zrangebyscore(key(city), min ?? '-inf', max ?? '+inf');
  return members.map((m) => JSON.parse(m) as HotelOffer);
}
