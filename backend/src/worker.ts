import { DelayedError, type Job, UnrecoverableError, Worker } from "bullmq";
import { env } from "./config/env.js";
import { EmailStatus } from "./generated/prisma/client.js";
import { prisma } from "./lib/prisma.js";
import { createWorkerConnection, redis } from "./lib/redis.js";
import { EMAIL_QUEUE_NAME, type EmailJobData, emailQueue } from "./queues/emailQueue.js";
import { requestEmailIndex, requestFullReindex, searchIndexQueue } from "./queues/searchIndexQueue.js";
import { startSearchIndexWorker } from "./searchIndexWorker.js";
import { isRetryableSendError, sendEmail } from "./services/mailer.js";
import { notifyRateLimitReached } from "./services/rateLimitNotifier.js";
import { createRateLimiter, type SendScope } from "./services/rateLimiter.js";
import { INTERRUPTED_ERROR, reconcileEmails } from "./services/reconcile.js";
import { ensureSearchIndex } from "./services/searchIndex.js";

const connection = createWorkerConnection();
// Uses the worker's own connection, which waits through a Redis outage instead of failing.
const limiter = createRateLimiter(connection);

async function processEmail(job: Job<EmailJobData>, token?: string) {
  const email = await prisma.email.findUnique({
    where: { id: job.data.emailId },
    include: { sender: true, campaign: { select: { hourlyLimit: true, delayMs: true } } },
  });
  if (!email) {
    return;
  }

  const slotRequest = {
    senderId: email.senderId,
    campaignId: email.campaignId,
    emailId: email.id,
    campaignLimit: email.campaign.hourlyLimit,
    campaignDelayMs: email.campaign.delayMs,
  };

  const reportLimit = (scope: SendScope, window: number) =>
    notifyRateLimitReached({
      userId: email.userId,
      senderId: email.senderId,
      senderEmail: email.sender.email,
      scope,
      limit: scope === "sender" ? env.MAX_EMAILS_PER_HOUR_PER_SENDER : email.campaign.hourlyLimit,
      window,
    });

  // A send slot is only needed for an email that is still waiting. Anything else goes straight to
  // the claim below, which skips it or fails an interrupted send.
  let slotWindow: number | null = null;
  if (email.status === EmailStatus.SCHEDULED) {
    const slot = await limiter.acquire(slotRequest);
    if (slot.fullScope) void reportLimit(slot.fullScope, slot.currentWindow);

    if (slot.status === "WAIT") {
      // Not dropped and not failed: the email is booked into a later slot, possibly a later window.
      if (!token) throw new Error("Job has no lock token");
      const retryAt = new Date(Date.now() + slot.delayMs);
      await prisma.email.update({ where: { id: email.id }, data: { scheduledAt: retryAt } });
      void requestEmailIndex([email.id]);
      await job.moveToDelayed(retryAt.getTime(), token);
      throw new DelayedError();
    }

    slotWindow = slot.window;
  } else {
    // Already handled by another run, so a slot this email booked earlier is no longer needed.
    await limiter.cancel(slotRequest);
  }

  // Only one caller can move a row out of SCHEDULED, so only one can go on to send it.
  const claim = await prisma.email.updateMany({
    where: { id: email.id, status: EmailStatus.SCHEDULED },
    data: { status: EmailStatus.SENDING },
  });

  if (claim.count === 0) {
    if (slotWindow !== null) await limiter.release(slotRequest, slotWindow);
    // Each email has one job, so a row already in SENDING means this job's last run died mid-send.
    // That email may have gone out, so it is failed rather than resent.
    await prisma.email.updateMany({
      where: { id: email.id, status: EmailStatus.SENDING },
      data: { status: EmailStatus.FAILED, error: INTERRUPTED_ERROR },
    });
    void requestEmailIndex([email.id]);
    console.log(`Skipped email ${email.id}, already ${email.status}`);
    return;
  }

  let result: Awaited<ReturnType<typeof sendEmail>>;
  try {
    result = await sendEmail(email, email.sender);
  } catch (error) {
    const retryable = isRetryableSendError(error);
    const willRetry = retryable && job.attemptsMade + 1 < (job.opts.attempts ?? 1);
    // The server never accepted it, so it shouldn't use up the hour's allowance.
    if (retryable && slotWindow !== null) await limiter.release(slotRequest, slotWindow);
    await prisma.email.update({
      where: { id: email.id },
      data: { status: willRetry ? EmailStatus.SCHEDULED : EmailStatus.FAILED, error: String(error) },
    });
    void requestEmailIndex([email.id]);
    throw willRetry ? error : new UnrecoverableError(String(error));
  }

  // Kept outside the try above: a database error here must not mark a delivered email as failed.
  await prisma.email.update({
    where: { id: email.id },
    data: {
      status: EmailStatus.SENT,
      sentAt: new Date(),
      messageId: result.messageId,
      previewUrl: result.previewUrl,
      error: null,
    },
  });
  void requestEmailIndex([email.id]);
  console.log(`Sent email ${email.id} to ${email.recipient}`);
}

const worker = new Worker<EmailJobData>(EMAIL_QUEUE_NAME, processEmail, {
  connection,
  concurrency: env.WORKER_CONCURRENCY,
});

worker.on("ready", () => {
  console.log(`Worker ready, concurrency ${env.WORKER_CONCURRENCY}`);
});
worker.on("failed", (job, error) => {
  console.error(
    `Failed email ${job?.data.emailId} (attempt ${job?.attemptsMade} of ${job?.opts.attempts}): ${error.message}`,
  );
});
worker.on("error", (error) => {
  console.error("Worker error:", error);
});

// Fires on startup and every time Redis comes back, so lost jobs are restored without polling.
redis.on("ready", () => void reconcileEmails());

const searchIndexWorker = startSearchIndexWorker();

// A missing index (first run, or Elasticsearch lost its data) is created and filled from Postgres.
// If Elasticsearch is down now, the first search update does this instead.
async function prepareSearchIndex() {
  try {
    if (await ensureSearchIndex()) await requestFullReindex();
  } catch (error) {
    console.error("Search index not ready yet:", error instanceof Error ? error.message : error);
  }
}
void prepareSearchIndex();

async function shutdown(signal: string) {
  console.log(`${signal} received, shutting down worker`);
  // Waits for sends in progress to finish, so a normal stop never interrupts an email.
  await worker.close();
  await searchIndexWorker.close();
  await emailQueue.close();
  await searchIndexQueue.close();
  await prisma.$disconnect();
  await connection.quit();
  await redis.quit();
  process.exit(0);
}

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
