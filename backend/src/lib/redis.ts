import { Redis } from "ioredis";
import { env } from "../config/env.js";

// BullMQ workers require maxRetriesPerRequest: null on their connection.
export const redis = new Redis(env.REDIS_URL, { maxRetriesPerRequest: null });
