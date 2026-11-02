import { type Job, UnrecoverableError, Worker } from "bullmq";
import { env } from "./config/env.js";
import { EmailStatus } from "./generated/prisma/client.js";
import { prisma } from "./lib/prisma.js";
import { createWorkerConnection, redis } from "./lib/redis.js";
import { EMAIL_QUEUE_NAME, type EmailJobData, emailQueue } from "./queues/emailQueue.js";
import { isRetryableSendError, sendEmail } from "./services/mailer.js";
import { INTERRUPTED_ERROR, reconcileEmails } from "./services/reconcile.js";

async function processEmail(job: Job<EmailJobData>) {
  const email = await prisma.email.findUnique({
    where: { id: job.data.emailId },
    include: { sender: true },
  });
  if (!email) {
    return;
  }

  // Only one caller can move a row out of SCHEDULED, so only one can go on to send it.
  const claim = await prisma.email.updateMany({
    where: { id: email.id, status: EmailStatus.SCHEDULED },
    data: { status: EmailStatus.SENDING },
  });

  if (claim.count === 0) {
    // Each email has one job, so a row already in SENDING means this job's last run died mid-send.
    // That email may have gone out, so it is failed rather than resent.
    await prisma.email.updateMany({
      where: { id: email.id, status: EmailStatus.SENDING },
      data: { status: EmailStatus.FAILED, error: INTERRUPTED_ERROR },
    });
    console.log(`Skipped email ${email.id}, already ${email.status}`);
    return;
  }

  let result: Awaited<ReturnType<typeof sendEmail>>;
  try {
    result = await sendEmail(email, email.sender);
  } catch (error) {
    const willRetry = isRetryableSendError(error) && job.attemptsMade + 1 < (job.opts.attempts ?? 1);
    await prisma.email.update({
      where: { id: email.id },
      data: { status: willRetry ? EmailStatus.SCHEDULED : EmailStatus.FAILED, error: String(error) },
    });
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
  console.log(`Sent email ${email.id} to ${email.recipient}`);
}

const connection = createWorkerConnection();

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

async function shutdown(signal: string) {
  console.log(`${signal} received, shutting down worker`);
  // Waits for sends in progress to finish, so a normal stop never interrupts an email.
  await worker.close();
  await emailQueue.close();
  await prisma.$disconnect();
  await connection.quit();
  await redis.quit();
  process.exit(0);
}

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
