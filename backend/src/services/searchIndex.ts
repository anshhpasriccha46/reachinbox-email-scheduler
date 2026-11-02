import { env } from "../config/env.js";
import type { EmailStatus, Prisma } from "../generated/prisma/client.js";
import { elasticsearch } from "../lib/elasticsearch.js";
import { prisma } from "../lib/prisma.js";

const INDEX = env.ELASTICSEARCH_INDEX;
const BATCH_SIZE = 500;

const MAPPINGS = {
  properties: {
    userId: { type: "keyword" },
    campaignId: { type: "keyword" },
    senderEmail: { type: "keyword" },
    // The standard analyzer splits "alice@example.com" into "alice" and "example.com".
    recipient: { type: "text", fields: { keyword: { type: "keyword" } } },
    subject: { type: "text" },
    body: { type: "text" },
    status: { type: "keyword" },
    error: { type: "text" },
    previewUrl: { type: "keyword", index: false },
    scheduledAt: { type: "date" },
    sentAt: { type: "date" },
    createdAt: { type: "date" },
  },
} as const;

const WITH_SENDER = { sender: { select: { email: true } } } as const;
type EmailWithSender = Prisma.EmailGetPayload<{ include: typeof WITH_SENDER }>;

export interface EmailDocument {
  userId: string;
  campaignId: string;
  senderEmail: string;
  recipient: string;
  subject: string;
  body: string;
  status: EmailStatus;
  error: string | null;
  previewUrl: string | null;
  scheduledAt: string;
  sentAt: string | null;
  createdAt: string;
}

function toDocument(email: EmailWithSender): EmailDocument {
  return {
    userId: email.userId,
    campaignId: email.campaignId,
    senderEmail: email.sender.email,
    recipient: email.recipient,
    subject: email.subject,
    body: email.body,
    status: email.status,
    error: email.error,
    previewUrl: email.previewUrl,
    scheduledAt: email.scheduledAt.toISOString(),
    sentAt: email.sentAt?.toISOString() ?? null,
    createdAt: email.createdAt.toISOString(),
  };
}

const errorType = (error: unknown) =>
  (error as { meta?: { body?: { error?: { type?: string } } } }).meta?.body?.error?.type;

// Returns true when this call created the index, so the caller knows to fill it from Postgres.
export async function ensureSearchIndex() {
  if (await elasticsearch.indices.exists({ index: INDEX })) return false;
  try {
    await elasticsearch.indices.create({ index: INDEX, mappings: MAPPINGS });
    return true;
  } catch (error) {
    if (errorType(error) === "resource_already_exists_exception") return false;
    throw error;
  }
}

// Each document's version is its row's updatedAt, and Elasticsearch keeps the newest. So when two
// updates of one email are indexed out of order, the older one is rejected instead of winning.
async function indexRows(rows: EmailWithSender[]) {
  if (rows.length === 0) return;
  const operations = rows.flatMap((row) => [
    { index: { _index: INDEX, _id: row.id, version: row.updatedAt.getTime(), version_type: "external_gte" as const } },
    toDocument(row),
  ]);
  const result = await elasticsearch.bulk({ operations });
  if (!result.errors) return;
  const failed = result.items.filter((item) => item.index?.error && item.index.status !== 409);
  if (failed.length > 0) {
    throw new Error(`${failed.length} emails failed to index: ${failed[0].index?.error?.reason}`);
  }
}

async function indexWhere(where: Prisma.EmailWhereInput) {
  let cursor: string | undefined;
  let total = 0;
  for (;;) {
    const rows = await prisma.email.findMany({
      where,
      include: WITH_SENDER,
      orderBy: { id: "asc" },
      take: BATCH_SIZE,
      ...(cursor ? { skip: 1, cursor: { id: cursor } } : {}),
    });
    if (rows.length === 0) return total;
    await indexRows(rows);
    total += rows.length;
    cursor = rows[rows.length - 1].id;
  }
}

export const indexEmails = (emailIds: string[]) => indexWhere({ id: { in: emailIds } });
export const indexCampaign = (campaignId: string) => indexWhere({ campaignId });
export const indexUserEmails = (userId: string) => indexWhere({ userId });
export const reindexAll = () => indexWhere({});

export interface SearchOptions {
  query: string;
  statuses?: EmailStatus[];
  page: number;
  limit: number;
}

export async function searchEmails(userId: string, { query, statuses, page, limit }: SearchOptions) {
  try {
    const result = await elasticsearch.search<EmailDocument>({
      index: INDEX,
      from: (page - 1) * limit,
      size: limit,
      track_total_hits: true,
      query: {
        bool: {
          // A user only ever sees their own emails.
          filter: [{ term: { userId } }, ...(statuses ? [{ terms: { status: statuses } }] : [])],
          // bool_prefix treats the last word as a prefix, so results appear while typing.
          must: [{ multi_match: { query, type: "bool_prefix", operator: "and", fields: ["subject^2", "recipient", "body"] } }],
        },
      },
      sort: ["_score", { createdAt: "desc" }],
    });
    const total = result.hits.total;
    return {
      items: result.hits.hits.map((hit) => {
        const doc = hit._source as EmailDocument;
        return {
          id: hit._id,
          recipient: doc.recipient,
          subject: doc.subject,
          status: doc.status,
          scheduledAt: doc.scheduledAt,
          sentAt: doc.sentAt,
          previewUrl: doc.previewUrl,
          error: doc.error,
        };
      }),
      total: typeof total === "number" ? total : (total?.value ?? 0),
    };
  } catch (error) {
    // Nothing has been indexed yet.
    if (errorType(error) === "index_not_found_exception") return { items: [], total: 0 };
    throw error;
  }
}
