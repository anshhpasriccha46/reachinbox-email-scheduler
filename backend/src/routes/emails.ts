import { Router } from "express";
import { z } from "zod";
import { EmailStatus, type Prisma } from "../generated/prisma/client.js";
import { prisma } from "../lib/prisma.js";
import { HttpError } from "../middleware/errorHandler.js";
import { searchEmails } from "../services/searchIndex.js";

const pagination = {
  page: z.coerce.number().int().positive().max(1000).default(1),
  limit: z.coerce.number().int().positive().max(100).default(20),
};

const listEmailsSchema = z.object({
  status: z.enum(["scheduled", "sent"]),
  ...pagination,
});

const searchEmailsSchema = z.object({
  q: z.string().trim().min(1).max(200),
  status: z.enum(["scheduled", "sent"]).optional(),
  ...pagination,
});

// The Scheduled tab reads soonest first, and the Sent tab reads most recent first.
const TABS = {
  scheduled: {
    statuses: [EmailStatus.SCHEDULED, EmailStatus.SENDING],
    orderBy: { scheduledAt: "asc" },
  },
  sent: {
    statuses: [EmailStatus.SENT, EmailStatus.FAILED],
    orderBy: { updatedAt: "desc" },
  },
} satisfies Record<string, { statuses: EmailStatus[]; orderBy: Prisma.EmailOrderByWithRelationInput }>;

export const emailsRouter = Router();

// Full-text search over subject, recipient and body, served by Elasticsearch.
emailsRouter.get("/search", async (req, res) => {
  const { q, status, page, limit } = searchEmailsSchema.parse(req.query);
  try {
    const result = await searchEmails(res.locals.userId, {
      query: q,
      statuses: status ? TABS[status].statuses : undefined,
      page,
      limit,
    });
    res.json({ ...result, page, limit });
  } catch (error) {
    console.error("Search failed:", error instanceof Error ? error.message : error);
    throw new HttpError(503, "Search is unavailable right now. The email lists still work.");
  }
});

emailsRouter.get("/", async (req, res) => {
  const { status, page, limit } = listEmailsSchema.parse(req.query);
  const tab = TABS[status];
  const where = { userId: res.locals.userId, status: { in: tab.statuses } };

  const [items, total] = await Promise.all([
    prisma.email.findMany({
      where,
      orderBy: tab.orderBy,
      skip: (page - 1) * limit,
      take: limit,
      select: {
        id: true,
        recipient: true,
        subject: true,
        status: true,
        scheduledAt: true,
        sentAt: true,
        previewUrl: true,
        error: true,
      },
    }),
    prisma.email.count({ where }),
  ]);

  res.json({ items, total, page, limit });
});
