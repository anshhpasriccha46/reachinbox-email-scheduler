// Phase 6 test suite: Google login, sessions and per-user scoping.
// The API talks to a fake Google server here (via GOOGLE_AUTH_URL / GOOGLE_TOKEN_URL /
// GOOGLE_USERINFO_URL), so the whole callback runs for real without a Google account. The real
// consent screen is the one thing only a person can test.
// Uses the shared sandbox from scripts/test-phase4/lib.mjs; real data and the real .env are untouched.
// Usage: node scripts/test-phase6/run.mjs [A1 A2 ...]
import http from "node:http";
import {
  API,
  apiFetch,
  boot,
  campaign,
  check,
  createSandbox,
  db,
  destroySandbox,
  killAll,
  note,
  realDataCounts,
  reset,
  results,
  runScript,
  sessionCookie,
  startStub,
  waitFor,
} from "../test-phase4/lib.mjs";

const FAKE_GOOGLE_PORT = 2527;
const FAKE_GOOGLE = `http://127.0.0.1:${FAKE_GOOGLE_PORT}`;
const FRONTEND = "http://localhost:5173";
const CLIENT_ID = "sandbox-client.apps.googleusercontent.com";
const CLIENT_SECRET = "sandbox-client-secret";
const CALLBACK = "http://localhost:4002/auth/google/callback";
const GOOGLE_ENV = {
  GOOGLE_AUTH_URL: `${FAKE_GOOGLE}/o/oauth2/v2/auth`,
  GOOGLE_TOKEN_URL: `${FAKE_GOOGLE}/token`,
  GOOGLE_USERINFO_URL: `${FAKE_GOOGLE}/userinfo`,
  GOOGLE_CALLBACK_URL: CALLBACK,
  FRONTEND_URL: FRONTEND,
};

// ---------------------------------------------------------------- fake Google
// Each login code maps to a profile. The token endpoint checks the client id, secret, redirect URI
// and grant type exactly as Google does, so a wrong value in the API would fail here too.
const profiles = {
  "code-alice": { sub: "g-alice", email: "Alice@Gmail.test", email_verified: true, name: "Alice A", picture: "https://avatars.test/alice.png" },
  "code-alice-again": { sub: "g-alice", email: "alice@gmail.test", email_verified: true, name: "Alice Renamed", picture: "https://avatars.test/alice-2.png" },
  "code-bob": { sub: "g-bob", email: "bob@gmail.test", email_verified: true, name: "Bob B", picture: "https://avatars.test/bob.png" },
  "code-unverified": { sub: "g-eve", email: "eve@gmail.test", email_verified: false, name: "Eve" },
  "code-takeover": { sub: "g-other", email: "alice@gmail.test", email_verified: true, name: "Not Alice" },
  "code-linked": { sub: "g-carol", email: "carol@gmail.test", email_verified: true, name: "Carol" },
};
const tokenRequests = [];

function startFakeGoogle() {
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, FAKE_GOOGLE);
    let body = "";
    for await (const chunk of req) body += chunk;
    const send = (status, payload) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(payload));

    if (url.pathname === "/token" && req.method === "POST") {
      const form = new URLSearchParams(body);
      tokenRequests.push(Object.fromEntries(form));
      const valid =
        form.get("client_id") === CLIENT_ID &&
        form.get("client_secret") === CLIENT_SECRET &&
        form.get("redirect_uri") === CALLBACK &&
        form.get("grant_type") === "authorization_code" &&
        profiles[form.get("code")];
      return valid ? send(200, { access_token: `token-${form.get("code")}`, token_type: "Bearer" }) : send(400, { error: "invalid_grant" });
    }
    if (url.pathname === "/userinfo") {
      const code = (req.headers.authorization ?? "").replace("Bearer token-", "");
      return profiles[code] ? send(200, profiles[code]) : send(401, { error: "invalid_token" });
    }
    send(404, {});
  });
  return new Promise((resolve) => server.listen(FAKE_GOOGLE_PORT, "127.0.0.1", () => resolve(server)));
}

// ---------------------------------------------------------------- browser-like helpers
const cookieValue = (setCookies, name) => setCookies.find((c) => c.startsWith(`${name}=`))?.split(";")[0].slice(name.length + 1);
const cookieLine = (setCookies, name) => setCookies.find((c) => c.startsWith(`${name}=`)) ?? "";

async function startLogin() {
  const response = await fetch(`${API}/auth/google`, { redirect: "manual" });
  const setCookies = response.headers.getSetCookie();
  return { response, location: new URL(response.headers.get("location")), state: cookieValue(setCookies, "oauth_state"), setCookies };
}

async function callback(params, stateCookie) {
  const response = await fetch(`${API}/auth/google/callback?${new URLSearchParams(params)}`, {
    redirect: "manual",
    headers: stateCookie ? { cookie: `oauth_state=${stateCookie}` } : {},
  });
  const setCookies = response.headers.getSetCookie();
  return { response, location: response.headers.get("location"), session: cookieValue(setCookies, "session"), setCookies };
}

// A full login as the browser would do it. Returns the session cookie header.
async function login(code) {
  const { state } = await startLogin();
  const result = await callback({ code, state }, state);
  return { ...result, cookie: result.session ? `session=${result.session}` : null };
}

const TESTS = {};
const test = (id, title, fn) => (TESTS[id] = { title, fn });
const json = (o) => JSON.stringify(o);

// The shared reset clears campaigns and emails; Phase 6 also needs each test to start with no
// Google users. The sandbox's own dev user ("dev-user") is kept for the other suites.
async function fresh() {
  await reset(1);
  await db.query(`DELETE FROM "User" WHERE id <> 'dev-user'`);
  await db.query(`INSERT INTO "User" (id, email, name) VALUES ('dev-user', 'dev@example.com', 'Dev User') ON CONFLICT DO NOTHING`);
  tokenRequests.length = 0;
}

test("A1", "starting a login sends the browser to Google correctly", async () => {
  await fresh();
  await boot(GOOGLE_ENV, { workers: 0 });
  const { response, location, state, setCookies } = await startLogin();
  const stateLine = cookieLine(setCookies, "oauth_state");
  check("A1", "redirects (302) to Google's authorize URL", response.status === 302 && location.origin + location.pathname === GOOGLE_ENV.GOOGLE_AUTH_URL, `${response.status} ${location.origin}${location.pathname}`);
  check("A1", "sends our client id, callback, code flow and profile scopes", location.searchParams.get("client_id") === CLIENT_ID && location.searchParams.get("redirect_uri") === CALLBACK && location.searchParams.get("response_type") === "code" && location.searchParams.get("scope") === "openid email profile", location.search.slice(0, 120));
  check("A1", "state is random, long, and matches the state cookie", state?.length >= 32 && location.searchParams.get("state") === state, `${state?.length} characters`);
  check("A1", "state cookie is httpOnly, SameSite=Lax, short-lived and only sent to the Google routes", /HttpOnly/i.test(stateLine) && /SameSite=Lax/i.test(stateLine) && /Path=\/auth\/google/i.test(stateLine) && /Max-Age=600/i.test(stateLine), stateLine.replace(/=[^;]+;/, "=…;"));
  const second = await startLogin();
  check("A1", "each login gets a new state", second.state !== state);
  check("A1", "the client secret never appears in the redirect", !location.toString().includes(CLIENT_SECRET));
});

test("A2", "a full login creates the user, sets the session and shows them in /auth/me", async () => {
  await fresh();
  await boot(GOOGLE_ENV, { workers: 0 });
  const result = await login("code-alice");
  const sessionLine = cookieLine(result.setCookies, "session");
  check("A2", "callback redirects to the dashboard", result.response.status === 302 && result.location === `${FRONTEND}/`, `${result.response.status} ${result.location}`);
  check("A2", "session cookie is httpOnly, SameSite=Lax, path / and lasts 7 days", /HttpOnly/i.test(sessionLine) && /SameSite=Lax/i.test(sessionLine) && /Path=\//.test(sessionLine) && /Max-Age=604800/.test(sessionLine), sessionLine.replace(/=[^;]+;/, "=…;"));
  check("A2", "session cookie is not marked Secure on plain http in development", !/;\s*Secure/i.test(sessionLine));
  const me = await apiFetch("/auth/me", { cookie: result.cookie });
  const body = await me.json();
  check("A2", "/auth/me returns name, email and avatar", me.status === 200 && body.name === "Alice A" && body.email === "alice@gmail.test" && body.avatarUrl === "https://avatars.test/alice.png", json(body));
  const { rows } = await db.query(`SELECT email, "googleId" FROM "User" WHERE "googleId" = 'g-alice'`);
  check("A2", "user stored with Google's id and a lower-cased email", rows.length === 1 && rows[0].email === "alice@gmail.test", json(rows));
  check("A2", "the token request carried the real client secret, server to server", tokenRequests.at(-1)?.client_secret === CLIENT_SECRET);
});

test("A3", "logging in again or by email never creates a second account", async () => {
  await fresh();
  await boot(GOOGLE_ENV, { workers: 0 });
  await login("code-alice");
  const again = await login("code-alice-again");
  const me = await (await apiFetch("/auth/me", { cookie: again.cookie })).json();
  const count = (await db.query(`SELECT count(*)::int AS n FROM "User" WHERE email = 'alice@gmail.test'`)).rows[0].n;
  check("A3", "second login reuses the account", count === 1, `${count} accounts`);
  check("A3", "name and avatar refresh from Google", me.name === "Alice Renamed" && me.avatarUrl === "https://avatars.test/alice-2.png", json(me));

  await db.query(`INSERT INTO "User" (id, email, name) VALUES ('pre-carol', 'carol@gmail.test', 'Carol (no Google yet)')`);
  const carol = await login("code-linked");
  const carolRow = (await db.query(`SELECT id, "googleId" FROM "User" WHERE email = 'carol@gmail.test'`)).rows;
  check("A3", "an existing account with the same email is linked, not duplicated", carol.cookie && carolRow.length === 1 && carolRow[0].id === "pre-carol" && carolRow[0].googleId === "g-carol", json(carolRow));

  const takeover = await login("code-takeover");
  check("A3", "a different Google account can't take over an email already linked to another", !takeover.session && takeover.location === `${FRONTEND}/login?error=login_failed`, takeover.location);
});

test("A4", "failed and forged logins are refused", async () => {
  await fresh();
  await boot(GOOGLE_ENV, { workers: 0 });
  const { state } = await startLogin();
  const cases = [
    ["user pressed Cancel on Google", { error: "access_denied", state }, state, "access_denied"],
    ["Google returned another error", { error: "server_error", state }, state, "google_error"],
    ["no state cookie (callback not started by this browser)", { code: "code-alice", state }, null, "invalid_state"],
    ["state does not match the cookie", { code: "code-alice", state: "forged-state" }, state, "invalid_state"],
    ["no code", { state }, state, "missing_code"],
    ["code Google doesn't accept", { code: "code-bogus", state }, state, "login_failed"],
    ["Google account email not verified", { code: "code-unverified", state }, state, "login_failed"],
  ];
  for (const [label, params, cookie, reason] of cases) {
    const result = await callback(params, cookie);
    check("A4", `${label} -> login page with "${reason}", no session`, result.location === `${FRONTEND}/login?error=${reason}` && !result.session, `${result.location}`);
  }
  const users = (await db.query(`SELECT count(*)::int AS n FROM "User" WHERE "googleId" IS NOT NULL`)).rows[0].n;
  check("A4", "no account was created by any of them", users === 0, `${users} accounts`);
  const reused = await startLogin();
  await callback({ code: "code-alice", state: reused.state }, reused.state);
  const replay = await callback({ code: "code-alice", state: reused.state }, null);
  check("A4", "a state can't be reused once its cookie is consumed", !replay.session && replay.location.endsWith("invalid_state"), replay.location);
});

test("A5", "protected routes need a valid session", async () => {
  await fresh();
  await boot(GOOGLE_ENV, { workers: 0 });
  const alice = await login("code-alice");
  const aliceId = (await db.query(`SELECT id FROM "User" WHERE "googleId" = 'g-alice'`)).rows[0].id;
  const routes = ["/auth/me", "/emails?status=scheduled", "/emails/search?q=x"];
  const tries = [
    ["no cookie", null],
    ["garbage cookie", "session=not-a-token"],
    ["tampered token", `${alice.cookie.slice(0, -4)}AAAA`],
    ["token signed with another secret", sessionCookie(aliceId, { secret: "x".repeat(64) })],
    ["expired token", sessionCookie(aliceId, { expiresIn: -10 })],
    ["token for a user that no longer exists", sessionCookie("deleted-user")],
  ];
  for (const [label, cookie] of tries) {
    const statuses = await Promise.all(routes.map(async (r) => (await apiFetch(r, { cookie })).status));
    const post = await apiFetch("/campaigns", { cookie, method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    check("A5", `${label} -> 401 everywhere`, [...statuses, post.status].every((s) => s === 401), json([...statuses, post.status]));
  }
  const ok = await Promise.all(routes.map(async (r) => (await apiFetch(r, { cookie: alice.cookie })).status));
  check("A5", "a real session gets in", ok.every((s) => s === 200), json(ok));
  const open = await Promise.all(["/health", "/admin/queues"].map(async (r) => (await fetch(`${API}${r}`)).status));
  check("A5", "health and the queue dashboard keep their own rules (not the user login)", open.every((s) => s === 200), json(open));
});

test("A6", "each user only sees their own campaigns, emails and search results", async () => {
  await fresh();
  await boot(GOOGLE_ENV);
  const alice = await login("code-alice");
  const bob = await login("code-bob");
  await campaign({ subject: "Alice launch plan", recipients: ["a1@x.test", "a2@x.test"], startAt: Date.now() + 3_600_000, cookie: alice.cookie });
  await campaign({ subject: "Bob launch plan", recipients: ["b1@x.test"], startAt: Date.now() + 3_600_000, cookie: bob.cookie });
  const list = async (cookie) => (await (await apiFetch("/emails?status=scheduled", { cookie })).json()).items.map((i) => i.recipient).sort();
  const find = async (cookie) => (await (await apiFetch("/emails/search?q=launch", { cookie })).json()).items?.map((i) => i.recipient).sort();
  check("A6", "Alice's list holds only her 2 emails", json(await list(alice.cookie)) === json(["a1@x.test", "a2@x.test"]), json(await list(alice.cookie)));
  check("A6", "Bob's list holds only his 1 email", json(await list(bob.cookie)) === json(["b1@x.test"]), json(await list(bob.cookie)));
  await waitFor(async () => (await find(alice.cookie))?.length === 2 && (await find(bob.cookie))?.length === 1, 20000);
  check("A6", "search returns only Alice's emails to Alice", json(await find(alice.cookie)) === json(["a1@x.test", "a2@x.test"]), json(await find(alice.cookie)));
  check("A6", "search returns only Bob's email to Bob", json(await find(bob.cookie)) === json(["b1@x.test"]), json(await find(bob.cookie)));
  const owners = (await db.query(`SELECT u.email, count(*)::int AS n FROM "Email" e JOIN "User" u ON u.id = e."userId" GROUP BY u.email ORDER BY u.email`)).rows;
  check("A6", "campaigns are stored under the user who created them", json(owners) === json([{ email: "alice@gmail.test", n: 2 }, { email: "bob@gmail.test", n: 1 }]), json(owners));
});

test("A7", "logout", async () => {
  await fresh();
  await boot(GOOGLE_ENV, { workers: 0 });
  const alice = await login("code-alice");
  const response = await apiFetch("/auth/logout", { cookie: alice.cookie, method: "POST" });
  const line = cookieLine(response.headers.getSetCookie(), "session");
  check("A7", "logout answers 204 and tells the browser to drop the cookie", response.status === 204 && /Expires=Thu, 01 Jan 1970/i.test(line), line.replace(/=[^;]*;/, "=…;"));
  const after = await apiFetch("/auth/me", { cookie: null });
  check("A7", "without the cookie the user is logged out", after.status === 401, `${after.status}`);
  const stolen = await apiFetch("/auth/me", { cookie: alice.cookie });
  note(`a copy of the cookie taken before logout still works until it expires: HTTP ${stolen.status} (stateless session, documented trade-off)`);
});

test("A8", "browsers from other sites can't use the API with the user's cookie", async () => {
  await fresh();
  await boot(GOOGLE_ENV, { workers: 0 });
  const preflight = (origin) =>
    fetch(`${API}/campaigns`, { method: "OPTIONS", headers: { origin, "access-control-request-method": "POST", "access-control-request-headers": "content-type" } });
  const ours = await preflight(FRONTEND);
  const theirs = await preflight("https://evil.test");
  check("A8", "the frontend's origin is allowed, with credentials", ours.headers.get("access-control-allow-origin") === FRONTEND && ours.headers.get("access-control-allow-credentials") === "true", `${ours.headers.get("access-control-allow-origin")}`);
  check("A8", "any other origin is not allowed", theirs.headers.get("access-control-allow-origin") !== "https://evil.test", `${theirs.headers.get("access-control-allow-origin")}`);
});

test("A9", "handing the dev user's data to a real account", async () => {
  await fresh();
  await db.query(`INSERT INTO "User" (id, email, name) VALUES ('dev-user', 'dev@example.com', 'Dev User') ON CONFLICT DO NOTHING`);
  await db.query(`INSERT INTO "Campaign" (id, "userId", subject, body, "startAt", "delayMs", "hourlyLimit") VALUES ('dev-campaign', 'dev-user', 'Old dev handover', 'x', now(), 0, 10)`);
  for (let i = 0; i < 3; i++) {
    await db.query(
      `INSERT INTO "Email" (id, "campaignId", "userId", "senderId", recipient, subject, body, status, "scheduledAt", "updatedAt")
       VALUES ($1, 'dev-campaign', 'dev-user', 'sender-1', $2, 'Old dev handover', 'x', 'SENT', now(), now() - interval '1 day')`,
      [`dev-email-${i}`, `old${i}@x.test`],
    );
  }
  await boot(GOOGLE_ENV, { workers: 0 });
  const early = (() => {
    try {
      return runScript("scripts/claimDevData.ts alice@gmail.test", GOOGLE_ENV);
    } catch (error) {
      return `${error.stdout ?? ""}${error.stderr ?? ""}`;
    }
  })();
  check("A9", "refuses an account that hasn't logged in with Google", /Log in with Google once/.test(early), early.trim());

  const alice = await login("code-alice");
  const before = await (await apiFetch("/emails?status=sent", { cookie: alice.cookie })).json();
  const output = runScript("scripts/claimDevData.ts alice@gmail.test", GOOGLE_ENV);
  note(output.trim().replace(/\n/g, " | "));
  const after = await (await apiFetch("/emails?status=sent", { cookie: alice.cookie })).json();
  const devLeft = (await db.query(`SELECT count(*)::int AS n FROM "User" WHERE email = 'dev@example.com'`)).rows[0].n;
  check("A9", "Alice saw none of the old emails before", before.total === 0, `${before.total}`);
  check("A9", "Alice sees all 3 after the handover", after.total === 3, `${after.total}`);
  check("A9", "the dev user is gone", devLeft === 0);
  // Elasticsearch makes new documents searchable within about a second.
  let search = {};
  await waitFor(async () => {
    search = await (await apiFetch("/emails/search?q=handover", { cookie: alice.cookie })).json();
    return search.total === 3;
  }, 10000);
  check("A9", "search finds them under Alice too", search.total === 3, `${search.total}`);
  const again = runScript("scripts/claimDevData.ts alice@gmail.test", GOOGLE_ENV);
  check("A9", "running it twice is harmless", /Nothing to hand over/.test(again), again.trim());
});

// ---------------------------------------------------------------- main
const requested = process.argv.slice(2);
const ids = requested.length === 0 ? Object.keys(TESTS) : requested;
console.log(`real data before: ${await realDataCounts()}`);
const stub = await startStub();
const google = await startFakeGoogle();
await createSandbox();
try {
  for (const id of ids) {
    if (!TESTS[id]) throw new Error(`unknown test ${id}`);
    console.log(`\n=== ${id}: ${TESTS[id].title}`);
    const started = Date.now();
    try {
      await TESTS[id].fn();
    } catch (error) {
      check(id, "test ran without crashing", false, error.message);
    } finally {
      await killAll();
    }
    console.log(`  (${((Date.now() - started) / 1000).toFixed(0)}s)`);
  }
} finally {
  await destroySandbox();
  stub.close();
  google.close();
}
console.log(`\nreal data after: ${await realDataCounts()}`);
const byTest = new Map();
for (const r of results) byTest.set(r.test, [...(byTest.get(r.test) ?? []), r.ok]);
console.log("\nsummary:");
for (const [id, oks] of byTest) console.log(`  ${id}: ${oks.filter(Boolean).length}/${oks.length} checks passed`);
const failed = results.filter((r) => !r.ok).length;
console.log(`${results.length - failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
