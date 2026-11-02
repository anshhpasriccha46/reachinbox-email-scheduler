import cookieParser from "cookie-parser";
import cors from "cors";
import express from "express";
import { env } from "./config/env.js";
import { currentUser } from "./middleware/currentUser.js";
import { errorHandler } from "./middleware/errorHandler.js";
import { campaignsRouter } from "./routes/campaigns.js";
import { emailsRouter } from "./routes/emails.js";
import { healthRouter } from "./routes/health.js";
import { QUEUE_DASHBOARD_PATH, queueDashboardRouter, requireDashboardLogin } from "./routes/queueDashboard.js";

export const app = express();

app.use(cors({ origin: env.FRONTEND_URL, credentials: true }));
// Large enough for a campaign at the maximum recipient count.
app.use(express.json({ limit: "2mb" }));
app.use(cookieParser());

app.use("/health", healthRouter);
app.use("/campaigns", currentUser, campaignsRouter);
app.use("/emails", currentUser, emailsRouter);
app.use(QUEUE_DASHBOARD_PATH, requireDashboardLogin, queueDashboardRouter());

app.use(errorHandler);
