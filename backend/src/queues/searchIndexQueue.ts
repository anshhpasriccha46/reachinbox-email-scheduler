import { Queue } from "bullmq";
import { redis } from "../lib/redis.js";

export const SEARCH_INDEX_QUEUE_NAME = "search-index";

const ONE_DAY_SECONDS = 24 * 60 * 60;

// "emails" indexes the listed emails, "campaign" every email of one campaign, "all" rebuilds the index.
export type SearchIndexJobName = "emails" | "campaign" | "all";

export interface SearchIndexJobData {
  emailIds?: string[];
  campaignId?: string;
}

export const searchIndexQueue = new Queue<SearchIndexJobData, void, SearchIndexJobName>(SEARCH_INDEX_QUEUE_NAME, {
  connection: redis,
  defaultJobOptions: {
    attempts: 8,
    backoff: { type: "exponential", delay: 2000 },
    removeOnComplete: { age: ONE_DAY_SECONDS, count: 1000 },
    removeOnFail: { age: 7 * ONE_DAY_SECONDS },
  },
});

searchIndexQueue.on("error", (error) => console.error(`Search index queue error: ${error.message}`));

// Search is a copy of Postgres, so asking for an update must never throw into the caller: a lost
// request only leaves search stale, and the startup rebuild or `npm run es:reindex` repairs it.
async function requestIndex(name: SearchIndexJobName, data: SearchIndexJobData) {
  try {
    if (redis.status !== "ready") throw new Error("Redis is not connected");
    await searchIndexQueue.add(name, data);
  } catch (error) {
    console.error(`Could not request search update (${name}):`, error instanceof Error ? error.message : error);
  }
}

export const requestEmailIndex = (emailIds: string[]) =>
  emailIds.length > 0 ? requestIndex("emails", { emailIds }) : Promise.resolve();
export const requestCampaignIndex = (campaignId: string) => requestIndex("campaign", { campaignId });
export const requestFullReindex = () => requestIndex("all", {});
