import { timingSafeEqual } from "node:crypto";
import { createBullBoard } from "@bull-board/api";
import { BullMQAdapter } from "@bull-board/api/bullMQAdapter";
import { ExpressAdapter } from "@bull-board/express";
import type { NextFunction, Request, Response } from "express";
import { env } from "../config/env.js";
import { emailQueue } from "../queues/emailQueue.js";
import { searchIndexQueue } from "../queues/searchIndexQueue.js";

export const QUEUE_DASHBOARD_PATH = "/admin/queues";

export function queueDashboardRouter() {
  const serverAdapter = new ExpressAdapter();
  serverAdapter.setBasePath(QUEUE_DASHBOARD_PATH);
  createBullBoard({
    queues: [new BullMQAdapter(emailQueue), new BullMQAdapter(searchIndexQueue)],
    serverAdapter,
  });
  return serverAdapter.getRouter();
}

const sameText = (a: string, b: string) => {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
};

// Basic auth when BULL_BOARD_USER and BULL_BOARD_PASSWORD are set. Without them the dashboard is
// open in development and closed in production, so it is never exposed by accident.
export function requireDashboardLogin(req: Request, res: Response, next: NextFunction) {
  const user = env.BULL_BOARD_USER;
  const password = env.BULL_BOARD_PASSWORD;
  if (!user || !password) {
    if (env.NODE_ENV === "production") {
      res.status(503).send("Queue dashboard is disabled: set BULL_BOARD_USER and BULL_BOARD_PASSWORD.");
      return;
    }
    next();
    return;
  }

  const [scheme, encoded] = (req.headers.authorization ?? "").split(" ");
  const [givenUser = "", givenPassword = ""] =
    scheme === "Basic" && encoded ? Buffer.from(encoded, "base64").toString().split(/:(.*)/s) : [];
  if (sameText(givenUser, user) && sameText(givenPassword, password)) {
    next();
    return;
  }
  res.set("WWW-Authenticate", 'Basic realm="Queue dashboard"').status(401).send("Login required");
}
