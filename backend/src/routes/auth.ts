import { randomBytes, timingSafeEqual } from "node:crypto";
import { type Response, Router } from "express";
import { fetchGoogleProfile, googleAuthUrl } from "../auth/googleOAuth.js";
import { endSession, setOAuthState, startSession, takeOAuthState } from "../auth/session.js";
import { env } from "../config/env.js";
import { requireUser } from "../middleware/requireUser.js";
import { findOrCreateGoogleUser } from "../services/userService.js";

export const authRouter = Router();

// Failures go back to the frontend's login page with a short reason it can show.
function backToLogin(res: Response, reason: string) {
  res.redirect(`${env.FRONTEND_URL}/login?error=${encodeURIComponent(reason)}`);
}

function sameText(a: string, b: string) {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

authRouter.get("/google", (_req, res) => {
  const state = randomBytes(24).toString("base64url");
  setOAuthState(res, state);
  res.redirect(googleAuthUrl(state));
});

authRouter.get("/google/callback", async (req, res) => {
  const expectedState = takeOAuthState(req, res);
  const { code, state, error } = req.query;

  if (typeof error === "string") {
    backToLogin(res, error === "access_denied" ? "access_denied" : "google_error");
    return;
  }
  // Rejects callbacks this browser didn't start, such as a forged link carrying someone else's code.
  if (typeof state !== "string" || !expectedState || !sameText(state, expectedState)) {
    backToLogin(res, "invalid_state");
    return;
  }
  if (typeof code !== "string" || code.length === 0) {
    backToLogin(res, "missing_code");
    return;
  }

  try {
    const user = await findOrCreateGoogleUser(await fetchGoogleProfile(code));
    startSession(res, user.id);
    res.redirect(`${env.FRONTEND_URL}/`);
  } catch (failure) {
    console.error("Google login failed:", failure instanceof Error ? failure.message : failure);
    backToLogin(res, "login_failed");
  }
});

authRouter.get("/me", requireUser, (_req, res) => {
  res.json(res.locals.user);
});

authRouter.post("/logout", (_req, res) => {
  endSession(res);
  res.status(204).end();
});
