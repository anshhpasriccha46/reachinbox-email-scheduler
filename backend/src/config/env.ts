import "dotenv/config";
import { z } from "zod";

const schema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().int().positive().default(4000),
  FRONTEND_URL: z.url().default("http://localhost:5173"),

  DATABASE_URL: z.string().min(1),
  REDIS_URL: z.string().min(1),
  ELASTICSEARCH_URL: z.url(),
  ELASTICSEARCH_INDEX: z.string().regex(/^[a-z0-9_-]+$/).default("emails"),

  JWT_SECRET: z.string().min(32),

  WORKER_CONCURRENCY: z.coerce.number().int().positive().default(5),
  SEND_MAX_ATTEMPTS: z.coerce.number().int().positive().default(5),
  RETRY_BACKOFF_MS: z.coerce.number().int().positive().default(5000),
  MIN_DELAY_MS: z.coerce.number().int().nonnegative().default(2000),
  MAX_EMAILS_PER_HOUR_PER_SENDER: z.coerce.number().int().positive().default(200),
  // The length of the window the hourly limit counts over. One hour in production; shorter only in tests.
  RATE_LIMIT_WINDOW_MS: z.coerce.number().int().positive().default(3_600_000),

  // Login for the queue dashboard at /admin/queues. Required in production; optional in development.
  BULL_BOARD_USER: z.string().min(1).optional(),
  BULL_BOARD_PASSWORD: z.string().min(8).optional(),

  // Not needed until Google login (Phase 6) and Slack (Phase 8) are built.
  GOOGLE_CLIENT_ID: z.string().optional(),
  GOOGLE_CLIENT_SECRET: z.string().optional(),
  SLACK_CLIENT_ID: z.string().optional(),
  SLACK_CLIENT_SECRET: z.string().optional(),
});

const parsed = schema.safeParse(process.env);

if (!parsed.success) {
  console.error("Invalid environment configuration:");
  console.error(z.prettifyError(parsed.error));
  process.exit(1);
}

export const env = parsed.data;
