import { app } from "./app.js";
import { env } from "./config/env.js";
import { prisma } from "./lib/prisma.js";
import { redis } from "./lib/redis.js";
import { emailQueue } from "./queues/emailQueue.js";
import { searchIndexQueue } from "./queues/searchIndexQueue.js";
import { reconcileEmails } from "./services/reconcile.js";

// Fires on startup and every time Redis comes back, so lost jobs are restored without polling.
redis.on("ready", () => void reconcileEmails());

const server = app.listen(env.PORT, () => {
  console.log(`API listening on http://localhost:${env.PORT}`);
});

async function shutdown(signal: string) {
  console.log(`${signal} received, shutting down`);
  server.close();
  await emailQueue.close();
  await searchIndexQueue.close();
  await prisma.$disconnect();
  await redis.quit();
  process.exit(0);
}

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
