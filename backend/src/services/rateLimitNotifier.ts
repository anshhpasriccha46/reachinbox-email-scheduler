import { env } from "../config/env.js";
import { redis } from "../lib/redis.js";
import type { SendScope } from "./rateLimiter.js";

export interface RateLimitEvent {
  userId: string;
  senderId: string;
  senderEmail: string;
  scope: SendScope;
  limit: number;
  window: number;
}

// Called by the worker when a sender's hourly limit is reached. It must never throw or slow a send.
// Many jobs can hit the same limit at once, so this lets only the first one per sender and window through.
export async function notifyRateLimitReached(event: RateLimitEvent) {
  try {
    const ttlSeconds = Math.ceil((env.RATE_LIMIT_WINDOW_MS * 2) / 1000);
    const first = await redis.set(
      `rate:notified:${event.senderId}:${event.scope}:${event.window}`,
      "1",
      "EX",
      ttlSeconds,
      "NX",
    );
    if (first !== "OK") return;

    console.log(
      `Rate limit reached: ${event.scope} limit of ${event.limit} per window for ${event.senderEmail} (window ${event.window})`,
    );
  } catch (error) {
    console.error("Could not record rate limit notification:", error);
  }
}
