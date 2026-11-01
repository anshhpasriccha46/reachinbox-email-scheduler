import { type Job, Worker } from "bullmq";
import { env } from "./config/env.js";
import { EmailStatus } from "./generated/prisma/client.js";
import { prisma } from "./lib/prisma.js";
import { redis } from "./lib/redis.js";
import { EMAIL_QUEUE_NAME, type EmailJobData } from "./queues/emailQueue.js";
import { sendEmail } from "./services/mailer.js";

async function processEmail(job: Job<EmailJobData>) {
  const email = await prisma.email.findUnique({
    where: { id: job.data.emailId },
    include: { sender: true },
  });
  if (!email || email.status !== EmailStatus.SCHEDULED) {
    return;
  }

  let result: Awaited<ReturnType<typeof sendEmail>>;
  try {
    result = await sendEmail(email, email.sender);
  } catch (error) {
    await prisma.email.update({
      where: { id: email.id },
      data: { status: EmailStatus.FAILED, error: String(error) },
    });
    throw error;
  }

  // Kept outside the try above: a database error here must not mark a delivered email as failed.
  await prisma.email.update({
    where: { id: email.id },
    data: {
      status: EmailStatus.SENT,
      sentAt: new Date(),
      messageId: result.messageId,
      previewUrl: result.previewUrl,
    },
  });
}

const worker = new Worker<EmailJobData>(EMAIL_QUEUE_NAME, processEmail, {
  connection: redis,
  concurrency: env.WORKER_CONCURRENCY,
});

worker.on("ready", () => {
  console.log(`Worker ready, concurrency ${env.WORKER_CONCURRENCY}`);
});
worker.on("completed", (job) => {
  console.log(`Processed email ${job.data.emailId}`);
});
worker.on("failed", (job, error) => {
  console.error(`Failed email ${job?.data.emailId}: ${error.message}`);
});
worker.on("error", (error) => {
  console.error("Worker error:", error);
});

async function shutdown(signal: string) {
  console.log(`${signal} received, shutting down worker`);
  await worker.close();
  await prisma.$disconnect();
  await redis.quit();
  process.exit(0);
}

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
