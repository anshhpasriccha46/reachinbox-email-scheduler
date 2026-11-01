import { Router } from "express";
import { elasticsearch } from "../lib/elasticsearch.js";
import { prisma } from "../lib/prisma.js";
import { redis } from "../lib/redis.js";

export const healthRouter = Router();

async function check(probe: () => Promise<unknown>): Promise<"up" | "down"> {
  try {
    await probe();
    return "up";
  } catch {
    return "down";
  }
}

healthRouter.get("/", async (_req, res) => {
  const [postgres, redisStatus, es] = await Promise.all([
    check(() => prisma.$queryRaw`SELECT 1`),
    check(() => redis.ping()),
    check(() => elasticsearch.ping()),
  ]);

  const services = { postgres, redis: redisStatus, elasticsearch: es };
  const healthy = Object.values(services).every((status) => status === "up");

  res.status(healthy ? 200 : 503).json({ status: healthy ? "ok" : "degraded", services });
});
