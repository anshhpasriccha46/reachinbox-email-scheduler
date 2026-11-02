import type { NextFunction, Request, Response } from "express";
import { sessionUserId } from "../auth/session.js";
import { prisma } from "../lib/prisma.js";
import { HttpError } from "./errorHandler.js";

export interface CurrentUser {
  id: string;
  email: string;
  name: string;
  avatarUrl: string | null;
}

// Every user-facing route sits behind this. It also checks the user still exists, so a session for
// a deleted account stops working at once.
export async function requireUser(req: Request, res: Response, next: NextFunction) {
  const userId = sessionUserId(req);
  const user: CurrentUser | null = userId
    ? await prisma.user.findUnique({
        where: { id: userId },
        select: { id: true, email: true, name: true, avatarUrl: true },
      })
    : null;
  if (!user) throw new HttpError(401, "Not logged in");
  res.locals.userId = user.id;
  res.locals.user = user;
  next();
}
