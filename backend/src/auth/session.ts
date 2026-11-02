import type { CookieOptions, Request, Response } from "express";
import jwt from "jsonwebtoken";
import { env } from "../config/env.js";

// The login is a signed token in a cookie. httpOnly keeps page scripts from reading it; SameSite=Lax
// stops other sites from sending it with their requests (except plain link clicks).
export const SESSION_COOKIE = "session";
export const STATE_COOKIE = "oauth_state";
export const STATE_COOKIE_PATH = "/auth/google";

const DAY_MS = 24 * 60 * 60 * 1000;
const STATE_TTL_MS = 10 * 60 * 1000;

const baseCookie: CookieOptions = {
  httpOnly: true,
  sameSite: "lax",
  secure: env.NODE_ENV === "production",
  path: "/",
};

export function startSession(res: Response, userId: string) {
  const token = jwt.sign({}, env.JWT_SECRET, {
    subject: userId,
    expiresIn: env.SESSION_DAYS * 24 * 60 * 60,
    algorithm: "HS256",
  });
  res.cookie(SESSION_COOKIE, token, { ...baseCookie, maxAge: env.SESSION_DAYS * DAY_MS });
}

export function endSession(res: Response) {
  res.clearCookie(SESSION_COOKIE, baseCookie);
}

// The user id from a valid, unexpired session cookie, or null.
export function sessionUserId(req: Request): string | null {
  const token: unknown = req.cookies?.[SESSION_COOKIE];
  if (typeof token !== "string") return null;
  try {
    const payload = jwt.verify(token, env.JWT_SECRET, { algorithms: ["HS256"] });
    return typeof payload === "object" && typeof payload.sub === "string" ? payload.sub : null;
  } catch {
    return null;
  }
}

// The OAuth `state` lives in a short-lived cookie only sent to the Google routes, so the callback
// can check it came from a login this browser started.
export function setOAuthState(res: Response, state: string) {
  res.cookie(STATE_COOKIE, state, { ...baseCookie, path: STATE_COOKIE_PATH, maxAge: STATE_TTL_MS });
}

export function takeOAuthState(req: Request, res: Response): string | null {
  const state: unknown = req.cookies?.[STATE_COOKIE];
  res.clearCookie(STATE_COOKIE, { ...baseCookie, path: STATE_COOKIE_PATH });
  return typeof state === "string" ? state : null;
}
