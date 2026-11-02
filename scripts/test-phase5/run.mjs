// Phase 5 test suite: the live queue dashboard and Elasticsearch search.
// Uses the same sandbox as Phase 4 (its own database, Redis db, API port, fake SMTP server and an
// `emails_sandbox` search index), so real data and the real `emails` index are never touched.
// Usage (from the repo root, with Docker running):
//   node scripts/test-phase5/run.mjs            run everything
//   node scripts/test-phase5/run.mjs SR5        run chosen tests
import {
  API,
  CONFIG,
  alignToWindow,
  apiFetch,
  boot,
  campaign,
  check,
  createSandbox,
  db,
  deleteSandboxIndex,
  destroySandbox,
  emailRows,
  killAll,
  logDir,
  note,
  realDataCounts,
  reset,
  results,
  runScript,
  sends,
  startProc,
  startStub,
  startWorker,
  statusCounts,
  waitDone,
  waitFor,
} from "../test-phase4/lib.mjs";

const ES = `${CONFIG.esUrl}/${CONFIG.esIndex}`;
const TESTS = {};
const test = (id, title, fn) => (TESTS[id] = { title, fn });
const json = (o) => JSON.stringify(o);

async function esCount(query = { match_all: {} }) {
  await fetch(`${ES}/_refresh`, { method: "POST" });
  const response = await fetch(`${ES}/_count`, { method: "POST", headers: { "content-type": "application/json" }, body: json({ query }) });
  return response.ok ? (await response.json()).count : 0;
}

async function esDocs() {
  await fetch(`${ES}/_refresh`, { method: "POST" });
  const response = await fetch(`${ES}/_search`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: json({ size: 10000, version: true, query: { match_all: {} } }),
  });
  if (!response.ok) return new Map();
  return new Map((await response.json()).hits.hits.map((h) => [h._id, { ...h._source, _version: h._version }]));
}

async function search(params) {
  const response = await apiFetch(`/emails/search?${new URLSearchParams(params)}`);
  return { status: response.status, body: await response.json().catch(() => null) };
}

// The API reports itself unhealthy while Elasticsearch is down, so this waits for it to answer at all.
async function startApiIgnoringHealth(overrides) {
  const api = startProc("api", "server", overrides);
  const up = await waitFor(async () => {
    try {
      return (await apiFetch("/emails?status=sent")).status === 200;
    } catch {
      return false;
    }
  }, 45000);
  if (!up) throw new Error(`sandbox API did not start, see ${api.log}`);
  return api;
}

test("D1", "queue dashboard is live and shows both queues", async () => {
  await reset(3);
  await boot({});
  await campaign({ recipients: ["d1-0@x.test", "d1-1@x.test", "d1-2@x.test"], startAt: Date.now() + 3_600_000 });
  const page = await fetch(`${API}/admin/queues`);
  const html = await page.text();
  check("D1", "dashboard page loads", page.status === 200 && /<html/i.test(html), `${page.status}`);
  const data = await (await fetch(`${API}/admin/queues/api/queues`)).json();
  const names = (data.queues ?? []).map((q) => q.name);
  const emails = (data.queues ?? []).find((q) => q.name === "emails");
  check("D1", "both queues are listed", names.includes("emails") && names.includes("search-index"), json(names));
  check("D1", "it shows live counts: the 3 scheduled emails as delayed jobs", emails?.counts?.delayed === 3, json(emails?.counts));
});

test("D2", "queue dashboard login", async () => {
  await reset(3);
  await boot({ BULL_BOARD_USER: "admin", BULL_BOARD_PASSWORD: "sandbox-pass-123" });
  const basic = (user, pass) => ({ authorization: `Basic ${Buffer.from(`${user}:${pass}`).toString("base64")}` });
  const none = await fetch(`${API}/admin/queues`);
  const wrong = await fetch(`${API}/admin/queues`, { headers: basic("admin", "nope") });
  const right = await fetch(`${API}/admin/queues`, { headers: basic("admin", "sandbox-pass-123") });
  const rightApi = await fetch(`${API}/admin/queues/api/queues`, { headers: basic("admin", "sandbox-pass-123") });
  check("D2", "no login -> 401", none.status === 401, `${none.status}`);
  check("D2", "wrong password -> 401", wrong.status === 401, `${wrong.status}`);
  check("D2", "right login -> 200 for the page and its data", right.status === 200 && rightApi.status === 200, `${right.status}, ${rightApi.status}`);
  await killAll();

  await reset(3);
  await boot({ NODE_ENV: "production" }, { workers: 0 });
  const closed = await fetch(`${API}/admin/queues`);
  check("D2", "production without a login configured -> closed (503)", closed.status === 503, `${closed.status}`);
});

test("SR1", "new emails become searchable", async () => {
  await reset(3);
  await boot({});
  await campaign({
    subject: "Quarterly pricing update",
    recipients: ["alice@acme.test", "bob@beta.test", "carol@acme.test"],
    startAt: Date.now() + 3_600_000,
  });
  const indexed = await waitFor(async () => (await esCount()) === 3, 20000);
  check("SR1", "all 3 indexed", indexed, `${await esCount()} documents`);
  const cases = [
    [{ q: "pricing" }, 3, "a subject word"],
    [{ q: "quart" }, 3, "the start of a word (prefix, while typing)"],
    [{ q: "acme" }, 2, "part of the recipient's address"],
    [{ q: "bob" }, 1, "a recipient name"],
    [{ q: "pricing", status: "scheduled" }, 3, "with the Scheduled filter"],
    [{ q: "pricing", status: "sent" }, 0, "with the Sent filter"],
    [{ q: "nothingmatches" }, 0, "a word that isn't there"],
  ];
  for (const [params, expected, label] of cases) {
    const result = await search(params);
    check("SR1", `search ${label} -> ${expected}`, result.status === 200 && result.body.total === expected, `${result.status}, total ${result.body?.total}`);
  }
});

test("SR2", "search follows status changes, newest version wins", async () => {
  await reset(3);
  await boot({ MIN_DELAY_MS: "10" });
  await campaign({ subject: "Status follow", recipients: ["s1@x.test", "s2@x.test"], startAt: Date.now() + 3000 });
  await waitDone(30000);
  const rows = await emailRows();
  const updated = Object.fromEntries((await db.query('SELECT id, "updatedAt" FROM "Email"')).rows.map((r) => [r.id, r.updatedAt.getTime()]));
  const synced = await waitFor(async () => {
    const docs = await esDocs();
    return rows.every((r) => docs.get(r.id)?.status === "SENT");
  }, 20000);
  const docs = await esDocs();
  check("SR2", "both documents show SENT with a sent time", synced && rows.every((r) => docs.get(r.id)?.sentAt), json(rows.map((r) => docs.get(r.id)?.status)));
  check("SR2", "each document's version is its row's last update time", rows.every((r) => docs.get(r.id)?._version === updated[r.id]), "");
  const result = await search({ q: "status", status: "sent" });
  check("SR2", "Sent filter now finds them", result.body?.total === 2, `total ${result.body?.total}`);

  // An older update arriving late must be rejected.
  const row = rows[0];
  const stale = await fetch(`${ES}/_doc/${row.id}?version=${updated[row.id] - 1000}&version_type=external_gte`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: json({ ...docs.get(row.id), _version: undefined, status: "SCHEDULED" }),
  });
  const after = (await esDocs()).get(row.id);
  check("SR2", "a late, older update is rejected and the newer state kept", stale.status === 409 && after.status === "SENT", `${stale.status}, now ${after.status}`);
});

test("SR3", "search stays in step with Postgres through many deferrals", async () => {
  const windowMs = 20000;
  await reset(3);
  await boot({ MIN_DELAY_MS: "10", MAX_EMAILS_PER_HOUR_PER_SENDER: "5", RATE_LIMIT_WINDOW_MS: String(windowMs) });
  const W = await alignToWindow(windowMs);
  for (let i = 0; i < 30; i++) await campaign({ subject: "Sync check", recipients: [`sync-${i}@x.test`], startAt: W + 4000 + i * 50 });
  const done = await waitDone(90000);
  const rows = await emailRows();
  let mismatched = [];
  await waitFor(async () => {
    const docs = await esDocs();
    mismatched = rows.filter((r) => {
      const doc = docs.get(r.id);
      return !doc || doc.status !== r.status || doc.scheduledAt !== r.scheduledAt.toISOString();
    });
    return mismatched.length === 0;
  }, 20000);
  const moved = rows.filter((r) => r.scheduledAt.getTime() >= W + windowMs).length;
  check("SR3", "all 30 sent", done && (await statusCounts()).SENT === 30);
  check("SR3", "every document matches its row (status and scheduled time)", mismatched.length === 0, `${mismatched.length} mismatched, ${moved} were deferred`);
});

test("SR4", "a user only finds their own emails, and the rebuild script works", async () => {
  await reset(3);
  await db.query(`INSERT INTO "User" (id, email, name) VALUES ('other-user', 'other@example.com', 'Other') ON CONFLICT DO NOTHING`);
  await db.query(`INSERT INTO "Campaign" (id, "userId", subject, body, "startAt", "delayMs", "hourlyLimit") VALUES ('other-campaign', 'other-user', 'Pricing for other', 'x', now(), 0, 10)`);
  await db.query(
    `INSERT INTO "Email" (id, "campaignId", "userId", "senderId", recipient, subject, body, "scheduledAt", "updatedAt")
     VALUES ('other-email', 'other-campaign', 'other-user', 'sender-1', 'secret@other.test', 'Pricing for other', 'x', now() + interval '1 hour', now())`,
  );
  await boot({}, { workers: 0 });
  await campaign({ subject: "Pricing for dev", recipients: ["mine@x.test"], startAt: Date.now() + 3_600_000 });
  const output = runScript("scripts/reindexSearch.ts");
  note(`rebuild script said: ${output.trim()}`);
  const total = await esCount();
  const result = await search({ q: "pricing" });
  check("SR4", "the rebuild script indexed both users' emails", /Indexed 2 emails/.test(output) && total === 2, `${total} documents`);
  check("SR4", "the dev user only finds their own email", result.body?.total === 1 && result.body.items[0].recipient === "mine@x.test", json(result.body?.items?.map((i) => i.recipient)));
  await db.query(`DELETE FROM "User" WHERE id = 'other-user'`);
});

test("SR5", "Elasticsearch down: sending carries on, search says so, then recovers", async () => {
  await reset(3);
  const down = { MIN_DELAY_MS: "10", ELASTICSEARCH_URL: "http://localhost:9299" };
  await startApiIgnoringHealth(down);
  const worker = await startWorker("worker-es-down", down);
  await campaign({ subject: "Outage test", recipients: ["o1@x.test", "o2@x.test", "o3@x.test"], startAt: Date.now() + 2000 });
  const done = await waitDone(30000);
  const searchDown = await search({ q: "outage" });
  const list = await apiFetch("/emails?status=sent");
  const health = await (await fetch(`${API}/health`)).json();
  check("SR5", "all 3 emails still sent", done && sends.length === 3 && (await statusCounts()).SENT === 3, json(await statusCounts()));
  check("SR5", "search answers 503 with a clear message", searchDown.status === 503 && /unavailable/i.test(searchDown.body?.error ?? ""), `${searchDown.status} ${json(searchDown.body)}`);
  check("SR5", "the email lists still work", list.status === 200);
  check("SR5", "health reports Elasticsearch down", health.services?.elasticsearch === "down", json(health));
  note(`search update failures logged while down: ${(worker.text().match(/Search update .* failed|Search index not ready/g) ?? []).length}`);

  worker.kill();
  const started = Date.now();
  await startWorker("worker-es-back", { MIN_DELAY_MS: "10" });
  const recovered = await waitFor(async () => (await esCount({ term: { status: "SENT" } })) === 3, 120000);
  note(`search caught up ${((Date.now() - started) / 1000).toFixed(0)}s after the worker came back with Elasticsearch reachable`);
  check("SR5", "after recovery all 3 are searchable as SENT", recovered, `${await esCount()} documents`);
});

test("SR6", "a 1,000-email campaign is indexed quickly", async () => {
  await reset(3);
  await boot({});
  const started = Date.now();
  await campaign({ subject: "Big batch", recipients: Array.from({ length: 1000 }, (_, i) => `l${i}@x.test`), startAt: Date.now() + 3_600_000 });
  const indexed = await waitFor(async () => (await esCount()) === 1000, 60000);
  note(`1,000 documents searchable ${((Date.now() - started) / 1000).toFixed(1)}s after the request`);
  const one = await search({ q: "l500" });
  const page = await search({ q: "batch", limit: "50", page: "3" });
  check("SR6", "all 1,000 indexed", indexed, `${await esCount()} documents`);
  check("SR6", "one recipient out of 1,000 is found exactly", one.body?.total === 1 && one.body.items[0].recipient === "l500@x.test", `total ${one.body?.total}`);
  check("SR6", "paging works (page 3 of 50 holds 50 of 1,000)", page.body?.total === 1000 && page.body.items.length === 50, `total ${page.body?.total}, ${page.body?.items?.length} items`);
});

test("SR7", "a lost search index is rebuilt from Postgres", async () => {
  await reset(3);
  await boot({});
  await campaign({ subject: "Before loss", recipients: Array.from({ length: 5 }, (_, i) => `b${i}@x.test`), startAt: Date.now() + 3_600_000 });
  await waitFor(async () => (await esCount()) === 5, 20000);
  await deleteSandboxIndex();
  await campaign({ subject: "After loss", recipients: ["a0@x.test", "a1@x.test"], startAt: Date.now() + 3_600_000 });
  const rebuilt = await waitFor(async () => (await esCount()) === 7, 30000);
  const mapping = await (await fetch(`${ES}/_mapping`)).json();
  const userIdType = mapping[CONFIG.esIndex]?.mappings?.properties?.userId?.type;
  check("SR7", "all 7 emails searchable again, including the 5 indexed before the loss", rebuilt, `${await esCount()} documents`);
  check("SR7", "the rebuilt index has the real mapping, not a guessed one", userIdType === "keyword", `userId is ${userIdType}`);
  check("SR7", "search works on the rebuilt index", (await search({ q: "loss" })).body?.total === 7);
});

test("SR8", "invalid search requests", async () => {
  await reset(3);
  await boot({}, { workers: 0 });
  const cases = [
    ["no q", {}],
    ["empty q", { q: "" }],
    ["q of only spaces", { q: "   " }],
    ["q over 200 characters", { q: "a".repeat(201) }],
    ["page 0", { q: "x", page: "0" }],
    ["limit 101", { q: "x", limit: "101" }],
    ["status foo", { q: "x", status: "foo" }],
  ];
  for (const [label, params] of cases) {
    const result = await search(params);
    check("SR8", `${label} -> 400`, result.status === 400, `${result.status}`);
  }
});

// ---------------------------------------------------------------- main
const requested = process.argv.slice(2);
const ids = requested.length === 0 ? Object.keys(TESTS) : requested;
console.log(`real data before: ${await realDataCounts()}`);
const realIndexBefore = (await fetch(`${CONFIG.esUrl}/_cat/indices?format=json`).then((r) => r.json())).map((i) => `${i.index}:${i["docs.count"]}`).join(", ");
console.log(`search indices before: ${realIndexBefore || "none"}`);
const stub = await startStub();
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
}
console.log(`\nreal data after: ${await realDataCounts()}`);
const realIndexAfter = (await fetch(`${CONFIG.esUrl}/_cat/indices?format=json`).then((r) => r.json())).map((i) => `${i.index}:${i["docs.count"]}`).join(", ");
console.log(`search indices after: ${realIndexAfter || "none"}`);
console.log(`sandbox removed${process.env.KEEP_LOGS ? `, logs kept in ${logDir}` : ""}`);
const byTest = new Map();
for (const r of results) byTest.set(r.test, [...(byTest.get(r.test) ?? []), r.ok]);
console.log("\nsummary:");
for (const [id, oks] of byTest) console.log(`  ${id}: ${oks.filter(Boolean).length}/${oks.length} checks passed`);
const failed = results.filter((r) => !r.ok).length;
console.log(`${results.length - failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
