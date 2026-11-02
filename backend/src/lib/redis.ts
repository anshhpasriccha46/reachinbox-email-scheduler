import { Redis } from "ioredis";
import { env } from "../config/env.js";

function logErrors(connection: Redis) {
  connection.on("error", (error) => console.error(`Redis error: ${error.message}`));
  return connection;
}

// Fails fast while Redis is down, so API requests and health checks don't hang.
export const redis = logErrors(
  new Redis(env.REDIS_URL, { maxRetriesPerRequest: 1, enableOfflineQueue: false }),
);

// BullMQ workers block on Redis and require maxRetriesPerRequest: null.
export function createWorkerConnection() {
  return logErrors(new Redis(env.REDIS_URL, { maxRetriesPerRequest: null }));
}
