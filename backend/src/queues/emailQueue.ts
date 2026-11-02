import { Queue } from "bullmq";
import { env } from "../config/env.js";
import { chunk } from "../lib/chunk.js";
import { redis } from "../lib/redis.js";

export const EMAIL_QUEUE_NAME = "emails";

const ENQUEUE_BATCH_SIZE = 500;
const ONE_DAY_SECONDS = 24 * 60 * 60;

// The job only carries the id. The worker reads everything else from Postgres.
export interface EmailJobData {
  emailId: string;
}

export const emailQueue = new Queue<EmailJobData>(EMAIL_QUEUE_NAME, {
  connection: redis,
  defaultJobOptions: {
    attempts: env.SEND_MAX_ATTEMPTS,
    backoff: { type: "exponential", delay: env.RETRY_BACKOFF_MS },
    removeOnComplete: { age: ONE_DAY_SECONDS, count: 1000 },
    removeOnFail: { age: 7 * ONE_DAY_SECONDS },
  },
});

emailQueue.on("error", (error) => console.error(`Queue error: ${error.message}`));

export async function enqueueEmails(emails: { id: string; scheduledAt: Date }[]) {
  for (const batch of chunk(emails, ENQUEUE_BATCH_SIZE)) {
    await emailQueue.addBulk(
      batch.map((email) => ({
        name: "send-email",
        data: { emailId: email.id },
        // Using the email id as the job id means adding the same email twice creates one job.
        opts: {
          jobId: email.id,
          delay: Math.max(0, email.scheduledAt.getTime() - Date.now()),
        },
      })),
    );
  }
}
