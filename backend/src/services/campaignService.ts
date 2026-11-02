import { randomUUID } from "node:crypto";
import { env } from "../config/env.js";
import { chunk } from "../lib/chunk.js";
import { prisma } from "../lib/prisma.js";
import { redis } from "../lib/redis.js";
import { HttpError } from "../middleware/errorHandler.js";
import { enqueueEmails } from "../queues/emailQueue.js";

const INSERT_BATCH_SIZE = 1000;

export interface CreateCampaignInput {
  subject: string;
  body: string;
  recipients: string[];
  startAt: Date;
  delayMs: number;
  hourlyLimit: number;
}

export async function createCampaign(userId: string, input: CreateCampaignInput) {
  const senders = await prisma.sender.findMany({ orderBy: { createdAt: "asc" } });
  if (senders.length === 0) {
    throw new HttpError(503, "No senders configured. Run npm run db:seed.");
  }

  const recipients = [...new Set(input.recipients)];
  const delayMs = Math.max(input.delayMs, env.MIN_DELAY_MS);
  const campaignId = randomUUID();

  const emails = recipients.map((recipient, index) => ({
    id: randomUUID(),
    campaignId,
    userId,
    senderId: senders[index % senders.length].id,
    recipient,
    subject: input.subject,
    body: input.body,
    scheduledAt: new Date(input.startAt.getTime() + index * delayMs),
  }));

  // All rows are saved or none are, so a failure can't leave a half-created campaign.
  await prisma.$transaction(
    async (tx) => {
      await tx.campaign.create({
        data: {
          id: campaignId,
          userId,
          subject: input.subject,
          body: input.body,
          startAt: input.startAt,
          delayMs,
          hourlyLimit: input.hourlyLimit,
        },
      });
      for (const batch of chunk(emails, INSERT_BATCH_SIZE)) {
        await tx.email.createMany({ data: batch });
      }
    },
    { timeout: 60_000 },
  );

  // The rows are already saved, so a Redis failure isn't an error for the caller: retrying would
  // create a second campaign. Reconcile queues these emails as soon as Redis is back.
  try {
    // BullMQ would otherwise wait indefinitely if Redis has been down since startup.
    if (redis.status !== "ready") {
      throw new Error("Redis is not connected");
    }
    await enqueueEmails(emails);
  } catch (error) {
    console.error(`Could not queue campaign ${campaignId} yet:`, error);
  }

  return {
    campaignId,
    scheduled: emails.length,
    duplicatesRemoved: input.recipients.length - recipients.length,
    delayMs,
    firstSendAt: emails[0].scheduledAt,
    lastSendAt: emails[emails.length - 1].scheduledAt,
  };
}
