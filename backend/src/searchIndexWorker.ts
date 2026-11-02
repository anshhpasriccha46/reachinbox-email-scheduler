import { type Job, Worker } from "bullmq";
import { createWorkerConnection } from "./lib/redis.js";
import {
  SEARCH_INDEX_QUEUE_NAME,
  type SearchIndexJobData,
  type SearchIndexJobName,
} from "./queues/searchIndexQueue.js";
import { ensureSearchIndex, indexCampaign, indexEmails, reindexAll } from "./services/searchIndex.js";

// Runs beside the email worker on its own queue, so a slow or broken Elasticsearch can only delay
// search updates, never an email.
async function processIndexJob(job: Job<SearchIndexJobData, void, SearchIndexJobName>) {
  // An index created here (Elasticsearch was empty or lost its data) is filled from Postgres first.
  if (await ensureSearchIndex()) {
    console.log(`Search index created, rebuilt ${await reindexAll()} emails from Postgres`);
    return;
  }
  if (job.name === "all") {
    console.log(`Search index rebuilt: ${await reindexAll()} emails`);
  } else if (job.name === "campaign" && job.data.campaignId) {
    await indexCampaign(job.data.campaignId);
  } else if (job.name === "emails" && job.data.emailIds) {
    await indexEmails(job.data.emailIds);
  }
}

export function startSearchIndexWorker() {
  const connection = createWorkerConnection();
  const worker = new Worker<SearchIndexJobData, void, SearchIndexJobName>(SEARCH_INDEX_QUEUE_NAME, processIndexJob, {
    connection,
    concurrency: 2,
  });
  worker.on("failed", (job, error) => {
    console.error(`Search update ${job?.name} failed (attempt ${job?.attemptsMade} of ${job?.opts.attempts}): ${error.message}`);
  });
  worker.on("error", (error) => console.error("Search index worker error:", error.message));

  return {
    async close() {
      await worker.close();
      await connection.quit();
    },
  };
}
