import type { NextFunction, Request, Response } from "express";
import { prisma } from "../lib/prisma.js";
import { HttpError } from "./errorHandler.js";

// Temporary: every request acts as the seeded dev user. Google login replaces this in Phase 6.
export async function currentUser(_req: Request, res: Response, next: NextFunction) {
  const user = await prisma.user.findUnique({ where: { email: "dev@example.com" } });
  if (!user) {
    throw new HttpError(503, "Dev user not found. Run npm run db:seed.");
  }
  res.locals.userId = user.id;
  next();
}
