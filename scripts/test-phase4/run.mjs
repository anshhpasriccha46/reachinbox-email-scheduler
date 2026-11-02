// Phase 4 test suite: rate limits, minimum delay, concurrency, plus Phase 3 regressions.
// Usage (from the repo root, with Docker running):
//   node scripts/test-phase4/run.mjs            run everything
//   node scripts/test-phase4/run.mjs T6 T14     run chosen tests
// See README.md in this folder for what each test proves.
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  CONFIG,
  Queue,
  Redis,
  alignToWindow,
  authAttempts,
  boot,
  campaign,
  check,
  countLines,
  createSandbox,
  db,
  destroySandbox,
  duplicateRecipients,
  emailRows,
  indexOf,
  killAll,
  logDir,
  maxPerSenderWindow,
  minGapPerSender,
  note,
  orderReport,
  perSenderWindow,
  postCampaign,
  realDataCounts,
  redis,
  reset,
  results,
  sends,
  sleep,
  sleepUntil,
  startApi,
  startStub,
  startWorker,
  statusCounts,
  waitDone,
  waitFor,
  windowOf,
} from "./lib.mjs";

const HOOK = pathToFileURL(path.join(path.dirname(fileURLToPath(import.meta.url)), "notifier-failure-hook.mjs")).href;
const TESTS = {};
const test = (id, title, fn) => (TESTS[id] = { title, fn });
// How many sends are counted for a sender in a window (the limiter's sender hash, field count:<window>).
const counter = async (senderId, window) => Number((await redis.hget(`rate:sender:${senderId}`, `count:${window}`)) ?? 0);
const json = (o) => JSON.stringify(o);

test("T1", "12 emails due at once on 3 senders keep the minimum gap per sender", async () => {
  const minDelay = 1000;
  const tolerance = 100;
  await reset(3);
  await boot({ MIN_DELAY_MS: String(minDelay), MAX_EMAILS_PER_HOUR_PER_SENDER: "1000" });
  const startAt = Date.now() + 5000;
  for (let i = 0; i < 12; i++) await campaign({ recipients: [`t1-${i}@x.test`], startAt });
  const done = await waitDone(60000);
  const counts = await statusCounts();
  const gap = minGapPerSender();
  check("T1", "all 12 sent", done && counts.SENT === 12, json(counts));
  check("T1", `smallest gap between two sends of one sender >= ${minDelay - tolerance}ms (tolerance ${tolerance}ms)`, gap >= minDelay - tolerance, `smallest ${gap}ms`);
  check("T1", "nothing sent twice", duplicateRecipients() === 0 && sends.length === 12, `${sends.length} SMTP sends`);
  note(`sends per sender: ${json(Object.fromEntries([...perSenderWindow(3_600_000)].map(([k, v]) => [k.split("|")[0], v])))}`);
});

test("T2", "system cap 5 per window", async () => {
  const windowMs = 20000;
  await reset(3);
  await boot({ MIN_DELAY_MS: "10", MAX_EMAILS_PER_HOUR_PER_SENDER: "5", RATE_LIMIT_WINDOW_MS: String(windowMs) });
  const W = await alignToWindow(windowMs);
  for (let i = 0; i < 30; i++) await campaign({ recipients: [`t2-${i}@x.test`], startAt: W + 4000 + i * 50 });
  const done = await waitDone(90000);
  const counts = await statusCounts();
  const windows = new Set(sends.map((s) => windowOf(s.start, windowMs))).size;
  const order = orderReport(windowMs, 5);
  check("T2", "all 30 sent, none failed", done && counts.SENT === 30 && !counts.FAILED, json(counts));
  check("T2", "no sender above 5 in any window", maxPerSenderWindow(windowMs) <= 5, `max ${maxPerSenderWindow(windowMs)}`);
  check("T2", "overflow landed in later windows", windows >= 2, `${windows} windows`);
  check("T2", "nothing sent twice", duplicateRecipients() === 0 && sends.length === 30, `${sends.length} SMTP sends`);
  check("T2", "window follows due order (no cross-window inversions)", order.crossWindow === 0, json(order));
});

test("T3", "campaign limit vs system cap, both directions", async () => {
  const windowMs = 20000;
  for (const [systemCap, campaignLimit] of [[100, 3], [3, 100]]) {
    await reset(3);
    await boot({ MIN_DELAY_MS: "10", MAX_EMAILS_PER_HOUR_PER_SENDER: String(systemCap), RATE_LIMIT_WINDOW_MS: String(windowMs) });
    const W = await alignToWindow(windowMs);
    const recipients = Array.from({ length: 18 }, (_, i) => `t3-${i}@x.test`);
    await campaign({ recipients, startAt: W + 4000, hourlyLimit: campaignLimit });
    const done = await waitDone(90000);
    const counts = await statusCounts();
    const max = maxPerSenderWindow(windowMs);
    check("T3", `cap ${systemCap} / campaign ${campaignLimit}: all 18 sent`, done && counts.SENT === 18, json(counts));
    check("T3", `cap ${systemCap} / campaign ${campaignLimit}: the lower value (3) wins per sender and window`, max <= 3, `max ${max}`);
    await killAll();
  }
});

test("T4", "two campaigns on one sender with different limits", async () => {
  const windowMs = 20000;
  await reset(1);
  await boot({ MIN_DELAY_MS: "10", MAX_EMAILS_PER_HOUR_PER_SENDER: "6", RATE_LIMIT_WINDOW_MS: String(windowMs) });
  const W = await alignToWindow(windowMs);
  await campaign({ recipients: Array.from({ length: 8 }, (_, i) => `t4a-${i}@x.test`), startAt: W + 4000, hourlyLimit: 2 });
  await campaign({ recipients: Array.from({ length: 8 }, (_, i) => `t4b-${i}@x.test`), startAt: W + 4000, hourlyLimit: 100 });
  const done = await waitDone(240000);
  const counts = await statusCounts();
  const a = sends.filter((s) => s.rcpt.startsWith("t4a"));
  const b = sends.filter((s) => s.rcpt.startsWith("t4b"));
  const first = windowOf(W, windowMs);
  const lastA = Math.max(...a.map((s) => windowOf(s.start, windowMs))) - first;
  const lastB = Math.max(...b.map((s) => windowOf(s.start, windowMs))) - first;
  const perWindow = (list) => [...perSenderWindow(windowMs, list).entries()].map(([k, v]) => `w${Number(k.split("|")[1]) - first}:${v}`).join(" ");
  check("T4", "all 16 sent", done && counts.SENT === 16, json(counts));
  check("T4", "system cap 6 never exceeded in total", maxPerSenderWindow(windowMs) <= 6, perWindow(sends));
  check("T4", "campaign A (limit 2) never above 2 per window", maxPerSenderWindow(windowMs, a) <= 2, perWindow(a));
  check("T4", "nothing sent twice", duplicateRecipients() === 0 && sends.length === 16);
  // Ideal: w0 A2+B4, w1 A2+B4, w2 A2, w3 A2. So A finishes in window 3 and B in window 1.
  check("T4", "A finishes by window 3 (ideal, no capacity wasted)", lastA <= 3, `A finished in window ${lastA}`);
  check("T4", "B finishes by window 1 (ideal)", lastB <= 1, `B finished in window ${lastB}`);
});

test("T5", "two worker processes racing on one sender", async () => {
  const windowMs = 20000;
  await reset(1);
  const { workers } = await boot({ MIN_DELAY_MS: "200", MAX_EMAILS_PER_HOUR_PER_SENDER: "10", RATE_LIMIT_WINDOW_MS: String(windowMs) }, { workers: 2 });
  const W = await alignToWindow(windowMs);
  for (let i = 0; i < 30; i++) await campaign({ recipients: [`t5-${i}@x.test`], startAt: W + 5000 + i * 20 });
  const done = await waitDone(100000);
  const counts = await statusCounts();
  const [w1, w2] = workers.map((w) => countLines([w], "Sent email"));
  check("T5", "all 30 sent", done && counts.SENT === 30, json(counts));
  check("T5", "limit 10 per window held across both workers", maxPerSenderWindow(windowMs) <= 10, `max ${maxPerSenderWindow(windowMs)}`);
  check("T5", "nothing sent twice", duplicateRecipients() === 0 && sends.length === 30, `${sends.length} SMTP sends`);
  check("T5", "both workers sent some", w1 > 0 && w2 > 0, `worker1 ${w1}, worker2 ${w2}`);
  check("T5", "gap >= 100ms (200ms with 100ms tolerance) across both workers", minGapPerSender() >= 100, `smallest ${minGapPerSender()}ms`);
});

test("T6", "1,000 emails due within 10 seconds, cap 100 per sender", async () => {
  const windowMs = 20000;
  await reset(3);
  await boot({ MIN_DELAY_MS: "10", MAX_EMAILS_PER_HOUR_PER_SENDER: "100", RATE_LIMIT_WINDOW_MS: String(windowMs) });
  const W = await alignToWindow(windowMs);
  const t0 = Date.now();
  await campaign({ recipients: Array.from({ length: 1000 }, (_, i) => `t6-${i}@x.test`), startAt: W + 4000 });
  note(`API accepted 1,000 recipients in ${Date.now() - t0}ms`);
  const done = await waitDone(240000);
  const counts = await statusCounts();
  const order = orderReport(windowMs, 100);
  const windows = new Set(sends.map((s) => windowOf(s.start, windowMs))).size;
  const moved = (await emailRows()).filter((r) => r.scheduledAt.getTime() > W + 19000).length;
  note(`${windows} windows used, ${moved} rows show a later window as their scheduled time`);
  check("T6", "all 1,000 sent, none failed", done && counts.SENT === 1000 && !counts.FAILED, json(counts));
  check("T6", "no sender above 100 in any window", maxPerSenderWindow(windowMs) <= 100, `max ${maxPerSenderWindow(windowMs)}`);
  check("T6", "every email sent exactly once", duplicateRecipients() === 0 && sends.length === 1000, `${sends.length} SMTP sends`);
  check("T6", "no cross-window order inversions", order.crossWindow === 0, `${order.crossWindow} inversions`);
  check("T6", "every email in the window strict due-order gives", order.misplaced === 0, `${order.misplaced} misplaced`);
  note(`order swaps inside a single window: ${order.withinWindow}`);
});

test("T7", "emails due right at a window boundary", async () => {
  const windowMs = 20000;
  await reset(1);
  await boot({ MIN_DELAY_MS: "10", MAX_EMAILS_PER_HOUR_PER_SENDER: "3", RATE_LIMIT_WINDOW_MS: String(windowMs) });
  const W = await alignToWindow(windowMs);
  const B = W + windowMs;
  // Spaced further apart than MIN_DELAY_MS (10ms), so only the hourly limit could defer one.
  const dues = [B - 1000, B - 800, B - 600, B, B + 30, B + 60];
  for (let i = 0; i < 6; i++) await campaign({ recipients: [`t7-${i}@x.test`], startAt: dues[i] });
  const done = await waitDone(40000);
  const w = windowOf(W, windowMs);
  const [before, after] = [await counter("sender-1", w), await counter("sender-1", w + 1)];
  const rows = await emailRows();
  // Small shifts within a window come from the minimum delay between sends. Only a move into a
  // later window means the hourly limit deferred an email.
  const shifted = rows.filter((r) => r.scheduledAt.getTime() !== dues[indexOf(r.recipient)]);
  const deferred = shifted.filter((r) => windowOf(r.scheduledAt.getTime(), windowMs) !== windowOf(dues[indexOf(r.recipient)], windowMs)).length;
  for (const r of shifted) {
    note(`email #${indexOf(r.recipient)} (due ${dues[indexOf(r.recipient)] - B}ms from the boundary) moved by ${r.scheduledAt.getTime() - dues[indexOf(r.recipient)]}ms`);
  }
  const sentIn = (i) => windowOf(sends.find((s) => indexOf(s.rcpt) === i)?.start ?? 0, windowMs);
  check("T7", "all 6 sent once", done && sends.length === 6 && duplicateRecipients() === 0, `${sends.length} SMTP sends`);
  check("T7", "each send counted exactly once (counters add up to 6)", before + after === 6, `window before ${before}, after ${after}`);
  check("T7", "the 3 emails due before the boundary counted in the earlier window", [0, 1, 2].every((i) => sentIn(i) === w), `windows ${[0, 1, 2].map(sentIn).map((x) => x - w)}`);
  check("T7", "the 3 emails due at the boundary counted in the later window", [3, 4, 5].every((i) => sentIn(i) === w + 1), `windows ${[3, 4, 5].map(sentIn).map((x) => x - w)}`);
  check("T7", "none moved to a later window (each window had exactly 3)", deferred === 0, `${deferred} moved to a later window`);
});

test("T8", "temporary failure refunds, permanent failure counts once", async () => {
  const windowMs = 60000;
  const env = { MIN_DELAY_MS: "10", MAX_EMAILS_PER_HOUR_PER_SENDER: "2", RATE_LIMIT_WINDOW_MS: String(windowMs), RETRY_BACKOFF_MS: "1000" };
  // Part A: server unreachable, then back.
  await reset(1);
  const { workers } = await boot(env);
  const W = await alignToWindow(windowMs, 45000);
  const w = windowOf(W, windowMs);
  await db.query(`UPDATE "Sender" SET "smtpPort" = 1`);
  await campaign({ recipients: ["t8-0@x.test"], startAt: Date.now() + 1000 });
  const failedTwice = await waitFor(async () => countLines(workers, "Failed email") >= 2, 20000);
  const afterFailures = await counter("sender-1", w);
  await db.query(`UPDATE "Sender" SET "smtpPort" = ${CONFIG.stubPort}`);
  await waitDone(20000);
  const afterSuccess = await counter("sender-1", w);
  const slot = Number(await redis.hget("rate:sender:sender-1", `next:${w}`));
  check("T8", "temporary: two failed attempts happened", failedTwice, `${countLines(workers, "Failed email")} failures logged`);
  check("T8", "temporary: failed attempts gave the allowance back (counter 0)", afterFailures === 0, `counter ${afterFailures}`);
  check("T8", "temporary: success after recovery counted once (counter 1)", afterSuccess === 1 && sends.length === 1, `counter ${afterSuccess}, ${sends.length} SMTP sends`);
  note(`slot pointer is ${slot - Date.now()}ms from now (slots are not refunded, only the hourly allowance)`);
  await campaign({ recipients: ["t8-1@x.test"], startAt: Date.now() + 500 });
  await waitDone(10000);
  const second = (await emailRows()).find((r) => r.recipient === "t8-1@x.test");
  check("T8", "temporary: a second email still fits in the window (cap 2)", second.status === "SENT" && (await counter("sender-1", w)) === 2, `${second.status}, counter ${await counter("sender-1", w)}`);
  await campaign({ recipients: ["t8-2@x.test"], startAt: Date.now() + 500 });
  await sleep(3000);
  const third = (await emailRows()).find((r) => r.recipient === "t8-2@x.test");
  check("T8", "temporary: a third email is deferred to the next window (counter exact)", third.status === "SCHEDULED" && third.scheduledAt.getTime() >= (w + 1) * windowMs, `${third.status} at ${third.scheduledAt.toISOString()}`);
  await killAll();

  // Part B: wrong password.
  await reset(1);
  await db.query(`UPDATE "Sender" SET "smtpPass" = 'WRONG'`);
  const b = await boot(env);
  const W2 = await alignToWindow(windowMs, 30000);
  const w2 = windowOf(W2, windowMs);
  await campaign({ recipients: ["t8-3@x.test"], startAt: Date.now() + 1000 });
  await waitDone(20000);
  await sleep(4000);
  const row = (await emailRows())[0];
  check("T8", "permanent: email FAILED", row.status === "FAILED", `${row.status}: ${row.error}`);
  check("T8", "permanent: not retried (1 login attempt, 1 failure logged)", authAttempts.get("sender1@stub.test") === 1 && countLines(b.workers, "Failed email") === 1, `${authAttempts.get("sender1@stub.test")} login attempts`);
  check("T8", "permanent: counted once against the hour", (await counter("sender-1", w2)) === 1, `counter ${await counter("sender-1", w2)}`);
});

test("T9", "kill everything while emails wait for a later window", async () => {
  const windowMs = 20000;
  const env = { MIN_DELAY_MS: "10", MAX_EMAILS_PER_HOUR_PER_SENDER: "3", RATE_LIMIT_WINDOW_MS: String(windowMs) };
  await reset(3);
  await boot(env);
  const W = await alignToWindow(windowMs);
  for (let i = 0; i < 18; i++) await campaign({ recipients: [`t9-${i}@x.test`], startAt: W + 4000 + i * 50 });
  await sleepUntil(W + 9000);
  const before = await statusCounts();
  await killAll();
  await sleep(3000);
  await boot(env);
  const done = await waitDone(100000);
  const counts = await statusCounts();
  const rows = await emailRows();
  const early = rows.filter((r) => {
    const sent = sends.find((s) => s.rcpt === r.recipient);
    return sent && sent.start < r.scheduledAt.getTime() - 100;
  }).length;
  check("T9", "emails were waiting for a later window at the kill", (before.SCHEDULED ?? 0) > 0, json(before));
  check("T9", "all 18 sent after restart, none failed", done && counts.SENT === 18 && !counts.FAILED, json(counts));
  check("T9", "limit 3 per sender and window held across the restart", maxPerSenderWindow(windowMs) <= 3, `max ${maxPerSenderWindow(windowMs)}`);
  check("T9", "nothing sent twice", duplicateRecipients() === 0 && sends.length === 18, `${sends.length} SMTP sends`);
  check("T9", "no email sent before its rate-limited time (100ms tolerance)", early === 0, `${early} early`);
});

test("T10", "flush the sandbox Redis mid-run", async () => {
  const windowMs = 30000;
  const env = { MIN_DELAY_MS: "10", MAX_EMAILS_PER_HOUR_PER_SENDER: "3", RATE_LIMIT_WINDOW_MS: String(windowMs) };
  await reset(1);
  const { workers } = await boot(env);
  const W = await alignToWindow(windowMs);
  for (let i = 0; i < 9; i++) await campaign({ recipients: [`t10-${i}@x.test`], startAt: W + 3000 + i * 50 });
  await sleepUntil(W + 7000);
  const before = await statusCounts();
  const deferred = new Map((await emailRows()).filter((r) => r.status === "SCHEDULED").map((r) => [r.recipient, r.scheduledAt.getTime()]));
  await redis.flushdb();
  workers[0].kill();
  const worker = await startWorker("worker-after-flush", env);
  const reconcileLine = worker.text().match(/Reconcile checked .*/)?.[0] ?? "";
  await campaign({ recipients: Array.from({ length: 3 }, (_, i) => `t10-${9 + i}@x.test`), startAt: Date.now() + 2000 });
  const done = await waitDone(120000);
  const counts = await statusCounts();
  const early = [...deferred].filter(([rcpt, at]) => (sends.find((s) => s.rcpt === rcpt)?.start ?? Infinity) < at - 100).length;
  const firstWindowSends = sends.filter((s) => windowOf(s.start, windowMs) === windowOf(W, windowMs)).length;
  note(`before flush: ${json(before)}; after restart: "${reconcileLine}"`);
  check("T10", "reconcile rebuilt the 6 waiting jobs", /6 re-queued/.test(reconcileLine), reconcileLine);
  check("T10", "all 12 sent, nothing lost", done && counts.SENT === 12, json(counts));
  check("T10", "nothing sent twice", duplicateRecipients() === 0 && sends.length === 12, `${sends.length} SMTP sends`);
  check("T10", "re-queued jobs kept their rate-limited times", early === 0, `${early} sent early`);
  check("T10", "hourly limit (3) still held in the window that lost its counters", firstWindowSends <= 3, `${firstWindowSends} sends in that window`);
});

test("T11", "invalid compose-form values", async () => {
  await reset(3);
  await startApi({});
  const base = { subject: "t11", body: "x", recipients: ["t11@x.test"], startAt: new Date(Date.now() + 3_600_000).toISOString(), delayMs: 0, hourlyLimit: 10 };
  const cases = [
    ["hourlyLimit 0", { hourlyLimit: 0 }],
    ["hourlyLimit -5", { hourlyLimit: -5 }],
    ['hourlyLimit "10" (string)', { hourlyLimit: "10" }],
    ['hourlyLimit "abc"', { hourlyLimit: "abc" }],
    ["hourlyLimit 2.5", { hourlyLimit: 2.5 }],
    ["hourlyLimit null", { hourlyLimit: null }],
    ["hourlyLimit missing", { hourlyLimit: undefined }],
    ["hourlyLimit 2147483648 (over 32-bit)", { hourlyLimit: 2147483648 }],
    ["hourlyLimit 1e12", { hourlyLimit: 1e12 }],
    ["delayMs -1", { delayMs: -1 }],
    ['delayMs "x"', { delayMs: "x" }],
    ["delayMs 3000000000 (over 32-bit)", { delayMs: 3000000000 }],
  ];
  const keysBefore = (await redis.keys("bull:emails:*")).length;
  for (const [name, change] of cases) {
    const result = await postCampaign({ ...base, ...change });
    check("T11", `${name} -> 400`, result.status === 400, `${result.status} ${json(result.body).slice(0, 90)}`);
  }
  const { rows } = await db.query('SELECT (SELECT count(*) FROM "Campaign")::int AS c, (SELECT count(*) FROM "Email")::int AS e');
  const keysAfter = (await redis.keys("bull:emails:*")).length;
  check("T11", "nothing saved", rows[0].c === 0 && rows[0].e === 0, json(rows[0]));
  check("T11", "nothing queued", keysAfter === keysBefore, `queue keys ${keysBefore} -> ${keysAfter}`);
  const valid = await postCampaign(base);
  check("T11", "control: a valid request is still accepted (201)", valid.status === 201, String(valid.status));
});

test("T12", "notifier: once per sender and window, and a failing notifier never stops sends", async () => {
  const windowMs = 20000;
  const pattern = /Rate limit reached: (\w+) limit of \d+ per window for (\S+) \(window (\d+)\)/g;
  await reset(3);
  const { workers } = await boot({ MIN_DELAY_MS: "10", MAX_EMAILS_PER_HOUR_PER_SENDER: "10", RATE_LIMIT_WINDOW_MS: String(windowMs) }, { workers: 2 });
  const W = await alignToWindow(windowMs);
  for (let i = 0; i < 60; i++) await campaign({ recipients: [`t12-${i}@x.test`], startAt: W + 5000 + i * 20 });
  const done = await waitDone(100000);
  const notices = workers.flatMap((w) => [...w.text().matchAll(pattern)].map((m) => `${m[2]} ${m[1]} w${m[3]}`));
  const repeated = notices.length - new Set(notices).size;
  const moved = (await emailRows()).filter((r) => r.scheduledAt.getTime() >= W + windowMs).length;
  note(`${moved} emails were pushed to a later window; notices: ${[...new Set(notices)].join(", ")}`);
  check("T12", "all 60 sent", done && (await statusCounts()).SENT === 60);
  check("T12", "every sender that hit its limit was noticed", new Set(notices.map((n) => n.split(" ")[0])).size === 3, `${notices.length} notices`);
  check("T12", "no notice repeated for the same sender, scope and window, across 2 workers", repeated === 0, `${repeated} repeats`);
  await killAll();

  await reset(3);
  const b = await boot({ MIN_DELAY_MS: "10", MAX_EMAILS_PER_HOUR_PER_SENDER: "2", RATE_LIMIT_WINDOW_MS: String(windowMs) }, { nodeOptions: `--import=${HOOK}` });
  const W2 = await alignToWindow(windowMs);
  for (let i = 0; i < 15; i++) await campaign({ recipients: [`t12b-${i}@x.test`], startAt: W2 + 4000 + i * 20 });
  const done2 = await waitDone(90000);
  const injected = countLines(b.workers, "injected notifier failure");
  check("T12", "with the notifier throwing: all 15 still sent", done2 && (await statusCounts()).SENT === 15 && sends.length === 15, `${sends.length} SMTP sends`);
  check("T12", "with the notifier throwing: the error was caught and logged", injected > 0, `${injected} caught errors logged`);
});

test("T13", "Phase 3 regressions", async () => {
  const env = { MIN_DELAY_MS: "10", MAX_EMAILS_PER_HOUR_PER_SENDER: "100" };
  // Kill everything before emails are due.
  await reset(3);
  await boot(env);
  const due = Date.now() + 15000;
  await campaign({ recipients: ["t13-0@x.test", "t13-1@x.test", "t13-2@x.test"], startAt: due });
  await killAll();
  const delayed = await redis.zcard("bull:emails:delayed");
  const waiting = await statusCounts();
  await sleep(3000);
  await boot(env);
  const done = await waitDone(40000);
  check("T13", "restart: rows and timers survived the kill", waiting.SCHEDULED === 3 && delayed === 3, `${json(waiting)}, ${delayed} delayed jobs`);
  check("T13", "restart: all 3 sent once, not before they were due", done && sends.length === 3 && duplicateRecipients() === 0 && sends.every((s) => s.start >= due - 50), `${sends.length} SMTP sends`);
  await killAll();

  // Six jobs for one email, two workers.
  await reset(1);
  await boot(env, { workers: 2 });
  const startAt = Date.now() + 6000;
  await campaign({ recipients: ["t13-dup@x.test"], startAt });
  const [row] = await emailRows();
  const queue = new Queue("emails", { connection: new Redis(`redis://localhost:6379/${CONFIG.redisDb}`, { maxRetriesPerRequest: null }) });
  for (let i = 0; i < 5; i++) await queue.add("send-email", { emailId: row.id }, { jobId: `dup-${i}-${row.id}`, delay: Math.max(0, startAt - Date.now()) });
  await waitDone(30000);
  await sleep(3000);
  const window = windowOf(Date.now(), 3_600_000);
  check("T13", "duplicates: 6 jobs for one email sent it once", sends.length === 1, `${sends.length} SMTP sends`);
  check("T13", "duplicates: blocked jobs gave their allowance back (counter 1)", (await counter("sender-1", window)) === 1, `counter ${await counter("sender-1", window)}`);
  await queue.close();
  await killAll();

  // Worker killed mid-send.
  await reset(1);
  await boot(env);
  await campaign({ recipients: ["slow-0@x.test"], startAt: Date.now() + 2000 });
  const inFlight = await waitFor(async () => sends.length === 1, 20000);
  const during = await statusCounts();
  await killAll();
  await sleep(2000);
  await boot(env);
  await waitDone(120000);
  const [after] = await emailRows();
  check("T13", "mid-send: was in flight at the kill", inFlight && during.SENDING === 1, json(during));
  check("T13", "mid-send: failed as interrupted, never resent", after.status === "FAILED" && /Interrupted/.test(after.error ?? "") && sends.length === 1, `${after.status}, ${sends.length} SMTP sends`);
});

test("T14", "demo: cap 2 per minute, 9 emails on 3 senders", async () => {
  const windowMs = 60000;
  await reset(3);
  await boot({ MAX_EMAILS_PER_HOUR_PER_SENDER: "2", RATE_LIMIT_WINDOW_MS: String(windowMs) });
  const W = await alignToWindow(windowMs, 58000);
  const result = await campaign({ recipients: Array.from({ length: 9 }, (_, i) => `t14-${i}@x.test`), startAt: W + 3000 });
  const done = await waitDone(110000);
  const w = windowOf(W, windowMs);
  const firstMinute = sends.filter((s) => windowOf(s.start, windowMs) === w);
  const perSenderFirst = [1, 2, 3].map((n) => firstMinute.filter((s) => s.user === `sender${n}@stub.test`).length);
  const deferredRows = (await emailRows()).filter((r) => r.scheduledAt.getTime() >= W + windowMs);
  const nextMinute = sends.filter((s) => windowOf(s.start, windowMs) === w + 1);
  note(`delay between emails was raised to ${result.delayMs}ms; first-minute sends at +${firstMinute.map((s) => ((s.start - W) / 1000).toFixed(1)).join("s, +")}s`);
  note(`next-minute sends at +${nextMinute.map((s) => ((s.start - W) / 1000).toFixed(1)).join("s, +")}s`);
  check("T14", "all 9 sent once", done && sends.length === 9 && duplicateRecipients() === 0, `${sends.length} SMTP sends`);
  check("T14", "each sender sent exactly 2 in the first minute", perSenderFirst.every((n) => n === 2), json(perSenderFirst));
  check("T14", "exactly 3 emails moved to the next minute", deferredRows.length === 3 && nextMinute.length === 3, `${deferredRows.length} moved, ${nextMinute.length} sent next minute`);
  check("T14", "moved emails went out within 5s of the minute turning", nextMinute.every((s) => s.start - (W + windowMs) < 5000), "");
});

// ---- extra probes for risks found in the code review
test("P1", "waiting emails of a limited campaign hold up other emails on the same sender", async () => {
  const windowMs = 30000;
  const env = { MIN_DELAY_MS: "1000", MAX_EMAILS_PER_HOUR_PER_SENDER: "100", RATE_LIMIT_WINDOW_MS: String(windowMs) };
  await reset(1);
  await startApi(env);
  const W = await alignToWindow(windowMs, 28000);
  await campaign({ recipients: Array.from({ length: 6 }, (_, i) => `p1a-${i}@x.test`), startAt: W + 2000, hourlyLimit: 2 });
  await campaign({ recipients: ["p1b-1@x.test"], startAt: W + windowMs, hourlyLimit: 100 });
  await sleepUntil(W + 9000);
  await startWorker("worker1", env); // the 6 emails of campaign A are now all due at once
  await waitFor(async () => sends.length >= 1, 15000);
  const t0 = sends[0].start;
  const dueB = t0 + 3500;
  await campaign({ recipients: ["p1b-0@x.test"], startAt: dueB, hourlyLimit: 100 });
  const done = await waitDone(120000);
  const b0 = sends.find((s) => s.rcpt === "p1b-0@x.test");
  const nextWindow = sends.filter((s) => windowOf(s.start, windowMs) === windowOf(W, windowMs) + 1);
  note(`campaign B's email was due ${dueB - t0}ms after the first send and went out ${b0 ? b0.start - dueB : "?"}ms late`);
  check("P1", "all 8 sent once", done && sends.length === 8 && duplicateRecipients() === 0, `${sends.length} SMTP sends`);
  check("P1", "an unrelated campaign on the same sender isn't held back (<= 1s late)", b0 && b0.start - dueB <= 1000, `${b0 ? b0.start - dueB : "?"}ms late`);
  check("P1", "minimum gap (1000ms, 100ms tolerance) held in the next window", minGapPerSender(nextWindow) >= 900, `smallest ${minGapPerSender(nextWindow)}ms`);
});

test("P2", "the compose form's delay between emails after an overflow", async () => {
  const windowMs = 20000;
  await reset(1);
  await boot({ MIN_DELAY_MS: "10", MAX_EMAILS_PER_HOUR_PER_SENDER: "2", RATE_LIMIT_WINDOW_MS: String(windowMs) });
  const W = await alignToWindow(windowMs);
  await campaign({ recipients: Array.from({ length: 6 }, (_, i) => `p2-${i}@x.test`), startAt: W + 2000, delayMs: 3000 });
  const done = await waitDone(70000);
  const times = sends.map((s) => s.start).sort((a, b) => a - b);
  const gaps = times.slice(1).map((t, i) => t - times[i]);
  note(`gaps between sends: ${gaps.join("ms, ")}ms`);
  check("P2", "all 6 sent", done && sends.length === 6);
  check("P2", "every gap honours the form's 3000ms delay (100ms tolerance)", gaps.every((g) => g >= 2900), `smallest ${Math.min(...gaps)}ms`);
});

test("P3", "order across windows when overflow keeps arriving", async () => {
  const windowMs = 10000;
  await reset(1);
  await boot({ MIN_DELAY_MS: "10", MAX_EMAILS_PER_HOUR_PER_SENDER: "3", RATE_LIMIT_WINDOW_MS: String(windowMs) });
  const W = await alignToWindow(windowMs);
  for (let i = 0; i < 20; i++) await campaign({ recipients: [`p3-${i}@x.test`], startAt: W + 2000 + i * 1000 });
  const done = await waitDone(150000);
  const order = orderReport(windowMs, 3);
  const first = windowOf(W, windowMs);
  note(`window per email in due order: ${[...sends].sort((a, b) => indexOf(a.rcpt) - indexOf(b.rcpt)).map((s) => windowOf(s.start, windowMs) - first).join(" ")}`);
  check("P3", "all 20 sent once, limit held", done && sends.length === 20 && duplicateRecipients() === 0 && maxPerSenderWindow(windowMs) <= 3, `max ${maxPerSenderWindow(windowMs)}`);
  check("P3", "window follows due order (no cross-window inversions)", order.crossWindow === 0, json(order));
});

// ---------------------------------------------------------------- main
const requested = process.argv.slice(2);
const ids = requested.length === 0 ? Object.keys(TESTS) : requested;
console.log(`real data before: ${await realDataCounts()}`);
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
console.log(`sandbox database ${CONFIG.dbName} dropped, Redis db ${CONFIG.redisDb} flushed${process.env.KEEP_LOGS ? `, logs kept in ${logDir}` : ", logs removed"}`);
const byTest = new Map();
for (const r of results) byTest.set(r.test, [...(byTest.get(r.test) ?? []), r.ok]);
console.log("\nsummary:");
for (const [id, oks] of byTest) console.log(`  ${id}: ${oks.filter(Boolean).length}/${oks.length} checks passed`);
const failed = results.filter((r) => !r.ok).length;
console.log(`${results.length - failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
