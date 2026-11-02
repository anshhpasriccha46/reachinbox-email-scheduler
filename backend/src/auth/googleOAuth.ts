import { z } from "zod";
import { env } from "../config/env.js";

// The OAuth 2.0 authorization code flow with Google, written out instead of hidden behind a library:
//   1. send the browser to Google with our client id and a random `state`
//   2. Google sends it back to our callback with a one-time `code`
//   3. we swap the code for an access token (server to server, using the client secret)
//   4. we use the access token to read the user's verified profile

const GOOGLE_TIMEOUT_MS = 10_000;

const tokenSchema = z.object({ access_token: z.string().min(1) });
const userInfoSchema = z.object({
  sub: z.string().min(1),
  email: z.email(),
  email_verified: z.boolean(),
  name: z.string().optional(),
  picture: z.url().optional(),
});

export interface GoogleProfile {
  googleId: string;
  email: string;
  name: string;
  avatarUrl: string | null;
}

export function googleAuthUrl(state: string) {
  const url = new URL(env.GOOGLE_AUTH_URL);
  url.search = new URLSearchParams({
    client_id: env.GOOGLE_CLIENT_ID,
    redirect_uri: env.GOOGLE_CALLBACK_URL,
    response_type: "code",
    scope: "openid email profile",
    state,
    prompt: "select_account",
  }).toString();
  return url.toString();
}

// Errors here never include the code, token or secret, so they are safe to log.
export async function fetchGoogleProfile(code: string): Promise<GoogleProfile> {
  const tokenResponse = await fetch(env.GOOGLE_TOKEN_URL, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      code,
      client_id: env.GOOGLE_CLIENT_ID,
      client_secret: env.GOOGLE_CLIENT_SECRET,
      redirect_uri: env.GOOGLE_CALLBACK_URL,
      grant_type: "authorization_code",
    }),
    signal: AbortSignal.timeout(GOOGLE_TIMEOUT_MS),
  });
  if (!tokenResponse.ok) throw new Error(`Google rejected the login code (HTTP ${tokenResponse.status})`);
  const { access_token } = tokenSchema.parse(await tokenResponse.json());

  const profileResponse = await fetch(env.GOOGLE_USERINFO_URL, {
    headers: { authorization: `Bearer ${access_token}` },
    signal: AbortSignal.timeout(GOOGLE_TIMEOUT_MS),
  });
  if (!profileResponse.ok) throw new Error(`Google profile request failed (HTTP ${profileResponse.status})`);
  const profile = userInfoSchema.parse(await profileResponse.json());
  if (!profile.email_verified) throw new Error("Google account email is not verified");

  return {
    googleId: profile.sub,
    email: profile.email.toLowerCase(),
    name: profile.name ?? profile.email,
    avatarUrl: profile.picture ?? null,
  };
}
