/** Socket.IO contract shared by api, worker and web. */
export const WS = {
  /** client → server */
  subscribeEvent: 'event:subscribe',
  unsubscribeEvent: 'event:unsubscribe',
  subscribeAdmin: 'admin:subscribe',
  /** server → client */
  seats: 'seats:changed',
  seatsResync: 'seats:resync',
  queue: 'queue:update',
  order: 'order:update',
  notification: 'notify',
  cancelProgress: 'cancel:progress',
} as const;

export const rooms = {
  event: (eventId: string) => `event:${eventId}`,
  eventAdmin: (eventId: string) => `event-admin:${eventId}`,
  user: (userId: string) => `user:${userId}`,
};

/** One batch of seat status changes; `seq` is monotonic per event (Postgres bigserial). */
export type SeatChange = {
  seq: number;
  eventId: string;
  seats: { id: number; status: 'free' | 'held' | 'sold' | 'unavailable'; holdExpiresAt: string | null }[];
};

export type QueueUpdate = {
  eventId: string;
  status: 'waiting' | 'admitted' | 'expired' | 'done';
  position: number | null;
  etaSeconds: number | null;
  admittedUntil: string | null;
  serverNow: string;
};

export type CancelProgress = {
  eventId: string;
  total: number;
  refunded: number;
  status: 'running' | 'completed';
};
