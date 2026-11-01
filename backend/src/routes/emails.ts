import { Router } from "express";
import { z } from "zod";
import { EmailStatus, type Prisma } from "../generated/prisma/client.js";
import { prisma } from "../lib/prisma.js";

const listEmailsSchema = z.object({
  status: z.enum(["scheduled", "sent"]),
  page: z.coerce.number().int().positive().default(1),
  limit: z.coerce.number().int().positive().max(100).default(20),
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
