import { EmailStatus } from "../generated/prisma/client.js";
import { chunk } from "../lib/chunk.js";
import { prisma } from "../lib/prisma.js";
import { emailQueue, enqueueEmails } from "../queues/emailQueue.js";
import { requestEmailIndex } from "../queues/searchIndexQueue.js";

const BATCH_SIZE = 500;
const FINISHED_STATES = ["completed", "failed"];

export const INTERRUPTED_ERROR = "Interrupted during send. Delivery unknown, so it was not resent.";

let running = false;

// Postgres is the source of truth, so Redis is repaired to match it.
// Safe to run at any time and from any process: job ids stop a re-queued email becoming two jobs,
// and the worker's atomic claim stops one being sent twice.
export async function reconcileEmails() {
  if (running) return;
  running = true;

  try {
    const emails = await prisma.email.findMany({
      where: { status: { in: [EmailStatus.SCHEDULED, EmailStatus.SENDING] } },
      select: { id: true, status: true, scheduledAt: true },
    });

    const toQueue: typeof emails = [];
    const interrupted: string[] = [];

    for (const batch of chunk(emails, BATCH_SIZE)) {
      await Promise.all(
        batch.map(async (email) => {
          const state = await emailQueue.getJobState(email.id);
          const hasLiveJob = state !== "unknown" && !FINISHED_STATES.includes(state);
          if (hasLiveJob) return;

          if (email.status === EmailStatus.SENDING) {
            interrupted.push(email.id);
            return;
          }
          // A finished job would block a new one with the same id.
          if (state !== "unknown") await emailQueue.remove(email.id);
          toQueue.push(email);
        }),
      );
    }

    await enqueueEmails(toQueue);
    await prisma.email.updateMany({
      where: { id: { in: interrupted }, status: EmailStatus.SENDING },
      data: { status: EmailStatus.FAILED, error: INTERRUPTED_ERROR },
    });
    // Emails missing from Redis may also have missed their search update.
    for (const batch of chunk([...toQueue.map((e) => e.id), ...interrupted], BATCH_SIZE)) {
      await requestEmailIndex(batch);
    }

    console.log(
      `Reconcile checked ${emails.length} emails: ${toQueue.length} re-queued, ${interrupted.length} marked interrupted`,
    );
  } catch (error) {
    console.error("Reconcile failed:", error);
  } finally {
    running = false;
  }
}
