// Sandbox, fake SMTP server and helpers for the Phase 4 tests.
// Everything runs against its own Postgres database, its own Redis database number and its own API
// port, with a temporary .env, so the real data, the real .env and any running dev processes are
// never touched.
import { execSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const BACKEND = path.resolve(HERE, "../../backend");
const require = createRequire(path.join(BACKEND, "package.json"));
const pg = require("pg");
const ioredis = require("ioredis");
export const Redis = ioredis.Redis ?? ioredis.default ?? ioredis;
export const { Queue } = require("bullmq");
const jwt = require("jsonwebtoken");

export const CONFIG = {
  dbName: "scheduler_p4test",
  redisDb: 2,
  apiPort: 4002,
  stubPort: 2526,
  esUrl: "http://localhost:9200",
  esIndex: "emails_sandbox",
  pgAdminUrl: "postgresql://app:app@localhost:5432/postgres",
  pgRealUrl: "postgresql://app:app@localhost:5432/scheduler",
};
if (CONFIG.dbName === "scheduler" || CONFIG.redisDb === 0 || CONFIG.esIndex === "emails") {
  throw new Error("sandbox must not use the real database, Redis database or search index");
}

const SANDBOX_DB_URL = `postgresql://app:app@localhost:5432/${CONFIG.dbName}`;
const SANDBOX_REDIS_URL = `redis://localhost:6379/${CONFIG.redisDb}`;
export const API = `http://localhost:${CONFIG.apiPort}`;
export const WINDOW_HOUR = 3_600_000;

// Postgres "timestamp without time zone" holds UTC here; read it as UTC, not local time.
pg.types.setTypeParser(1114, (value) => new Date(`${value.replace(" ", "T")}Z`));

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
export const sleepUntil = (time) => sleep(time - Date.now());

// ---------------------------------------------------------------- results
export const results = [];
export function check(test, name, ok, detail = "") {
  results.push({ test, name, ok });
  console.log(`  ${ok ? "PASS" : "FAIL"} ${name}${detail ? `  [${detail}]` : ""}`);
  return ok;
}
export function note(text) {
  console.log(`  .... ${text}`);
}

// ---------------------------------------------------------------- fake SMTP server
// Accepts every email and records which sender sent it, to whom, and when the connection opened.
// Password "WRONG" is rejected with 535 (permanent failure). Recipients starting with "slow" get
// their final answer 6 seconds late, so a send can be caught mid-flight.
export const sends = [];
export const authAttempts = new Map();
export function startStub() {
  const server = net.createServer((socket) => {
    const conn = { start: Date.now(), user: null, rcpt: null, buf: "", data: false, authNext: false };
    const decode = (b64) => Buffer.from(b64, "base64").toString().split("\0");
    const auth = (b64) => {
      const [, user, pass] = decode(b64);
      authAttempts.set(user, (authAttempts.get(user) ?? 0) + 1);
      if (pass === "WRONG") return socket.write("535 5.7.8 Authentication failed\r\n");
      conn.user = user;
      socket.write("235 2.7.0 OK\r\n");
    };
    socket.on("error", () => {});
    socket.write("220 stub ESMTP\r\n");
    socket.on("data", (chunk) => {
      conn.buf += chunk.toString("latin1");
      if (conn.data) {
        const end = conn.buf.indexOf("\r\n.\r\n");
        if (end === -1) return;
        conn.buf = conn.buf.slice(end + 5);
        conn.data = false;
        sends.push({ start: conn.start, end: Date.now(), user: conn.user, rcpt: conn.rcpt });
        setTimeout(() => socket.write("250 2.0.0 queued\r\n"), conn.rcpt?.startsWith("slow") ? 6000 : 0);
      }
      let i;
      while (!conn.data && (i = conn.buf.indexOf("\r\n")) !== -1) {
        const line = conn.buf.slice(0, i);
        conn.buf = conn.buf.slice(i + 2);
        const cmd = line.toUpperCase();
        if (conn.authNext) {
          conn.authNext = false;
          auth(line);
        } else if (cmd.startsWith("EHLO")) socket.write("250-stub\r\n250 AUTH PLAIN\r\n");
        else if (cmd.startsWith("HELO")) socket.write("250 stub\r\n");
        else if (cmd.startsWith("AUTH PLAIN")) {
          const b64 = line.split(" ")[2];
          if (b64) auth(b64);
          else {
            conn.authNext = true;
            socket.write("334 \r\n");
          }
        } else if (cmd.startsWith("RCPT TO")) {
          conn.rcpt = line.slice(line.indexOf("<") + 1, line.indexOf(">"));
          socket.write("250 OK\r\n");
        } else if (cmd === "DATA") {
          conn.data = true;
          socket.write("354 go\r\n");
        } else if (cmd === "QUIT") socket.end("221 bye\r\n");
        else socket.write("250 OK\r\n");
      }
    });
  });
  return new Promise((resolve) => server.listen(CONFIG.stubPort, "127.0.0.1", () => resolve(server)));
}

// ---------------------------------------------------------------- sandbox lifecycle
export const logDir = fs.mkdtempSync(path.join(os.tmpdir(), "reachinbox-p4-"));
const envFile = path.join(logDir, "sandbox.env");
export let db;
export let redis;

const BASE_ENV = {
  NODE_ENV: "test",
  PORT: String(CONFIG.apiPort),
  FRONTEND_URL: "http://localhost:5173",
  DATABASE_URL: SANDBOX_DB_URL,
  REDIS_URL: SANDBOX_REDIS_URL,
  ELASTICSEARCH_URL: CONFIG.esUrl,
  ELASTICSEARCH_INDEX: CONFIG.esIndex,
  JWT_SECRET: crypto.randomBytes(32).toString("hex"),
  GOOGLE_CLIENT_ID: "sandbox-client.apps.googleusercontent.com",
  GOOGLE_CLIENT_SECRET: "sandbox-client-secret",
  WORKER_CONCURRENCY: "5",
  SEND_MAX_ATTEMPTS: "5",
  RETRY_BACKOFF_MS: "5000",
  MIN_DELAY_MS: "2000",
  MAX_EMAILS_PER_HOUR_PER_SENDER: "200",
  RATE_LIMIT_WINDOW_MS: String(WINDOW_HOUR),
};

// Drops only the sandbox search index.
export async function deleteSandboxIndex() {
  await fetch(`${CONFIG.esUrl}/${CONFIG.esIndex}`, { method: "DELETE" }).catch(() => {});
}

// Runs a backend script (from backend/src) against the sandbox and returns its output.
export function runScript(file, overrides = {}) {
  return execSync(`node node_modules/tsx/dist/cli.mjs src/${file}`, { cwd: BACKEND, env: childEnv(overrides), stdio: "pipe" }).toString();
}

export function childEnv(overrides = {}) {
  const env = { ...process.env };
  for (const key of Object.keys(BASE_ENV)) delete env[key];
  // DOTENV_PATH points dotenv at the temporary file, so the real backend/.env is never read.
  return { ...env, ...BASE_ENV, DOTENV_PATH: envFile, ...overrides };
}

export async function realDataCounts() {
  const client = new pg.Client({ connectionString: CONFIG.pgRealUrl });
  await client.connect();
  const { rows } = await client.query('SELECT status, count(*)::int AS n FROM "Email" GROUP BY status ORDER BY status');
  await client.end();
  return rows.map((r) => `${r.status} ${r.n}`).join(", ");
}

export async function createSandbox() {
  fs.writeFileSync(envFile, Object.entries(BASE_ENV).map(([k, v]) => `${k}=${v}`).join("\n"));
  const admin = new pg.Client({ connectionString: CONFIG.pgAdminUrl });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${CONFIG.dbName} WITH (FORCE)`);
  await admin.query(`CREATE DATABASE ${CONFIG.dbName}`);
  await admin.end();
  execSync("npx prisma migrate deploy", { cwd: BACKEND, env: childEnv(), stdio: "pipe" });
  db = new pg.Pool({ connectionString: SANDBOX_DB_URL });
  await db.query(`INSERT INTO "User" (id, email, name) VALUES ('dev-user', 'dev@example.com', 'Dev User')`);
  redis = new Redis(SANDBOX_REDIS_URL);
  if (redis.options.db !== CONFIG.redisDb) throw new Error("refusing to use a Redis database other than the sandbox one");
  await redis.flushdb();
  await deleteSandboxIndex();
}

export async function destroySandbox() {
  await killAll();
  await redis?.flushdb();
  await redis?.quit();
  await db?.end();
  await deleteSandboxIndex();
  const admin = new pg.Client({ connectionString: CONFIG.pgAdminUrl });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${CONFIG.dbName} WITH (FORCE)`);
  await admin.end();
  if (!process.env.KEEP_LOGS) fs.rmSync(logDir, { recursive: true, force: true });
}

// Fresh state for one test: no campaigns, no queue, exactly `count` senders pointing at the stub.
export async function reset(count = 3) {
  await killAll();
  await db.query('TRUNCATE "Email", "Campaign" CASCADE');
  await db.query('DELETE FROM "Sender"');
  for (let i = 1; i <= count; i++) {
    await db.query(
      `INSERT INTO "Sender" (id, name, email, "smtpHost", "smtpPort", "smtpUser", "smtpPass", "createdAt")
       VALUES ($1, $2, $3, '127.0.0.1', $4, $3, 'pass', TIMESTAMP '2000-01-01' + $5 * INTERVAL '1 second')`,
      [`sender-${i}`, `Sender ${i}`, `sender${i}@stub.test`, CONFIG.stubPort, i],
    );
  }
  await redis.flushdb();
  await deleteSandboxIndex();
  sends.length = 0;
  authAttempts.clear();
}

// ---------------------------------------------------------------- processes (only ones started here)
const running = [];
export function startProc(name, file, overrides = {}, nodeOptions) {
  const log = path.join(logDir, `${name}-${Date.now()}.log`);
  const out = fs.openSync(log, "w");
  const env = childEnv(overrides);
  if (nodeOptions) env.NODE_OPTIONS = nodeOptions;
  const child = spawn(process.execPath, [path.join(BACKEND, "node_modules/tsx/dist/cli.mjs"), `src/${file}.ts`], {
    cwd: BACKEND,
    env,
    stdio: ["ignore", out, out],
    windowsHide: true,
  });
  const proc = {
    name,
    log,
    pid: child.pid,
    text: () => (fs.existsSync(log) ? fs.readFileSync(log, "utf8") : ""),
    kill() {
      try {
        execSync(`taskkill /T /F /PID ${child.pid}`, { stdio: "ignore" });
      } catch {}
      const index = running.indexOf(proc);
      if (index >= 0) running.splice(index, 1);
    },
  };
  running.push(proc);
  return proc;
}

export async function killAll() {
  for (const proc of [...running]) proc.kill();
  await sleep(300);
}

export async function waitFor(fn, ms, step = 200) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return true;
    await sleep(step);
  }
  return false;
}

export async function startApi(overrides) {
  const api = startProc("api", "server", overrides);
  const up = await waitFor(async () => {
    try {
      return (await fetch(`${API}/health`)).status === 200;
    } catch {
      return false;
    }
  }, 45000);
  if (!up) throw new Error(`sandbox API did not start, see ${api.log}`);
  return api;
}

export async function startWorker(name, overrides, nodeOptions) {
  const worker = startProc(name, "worker", overrides, nodeOptions);
  const ready = await waitFor(async () => /Reconcile checked/.test(worker.text()), 45000);
  if (!ready) throw new Error(`sandbox worker did not start, see ${worker.log}`);
  return worker;
}

export async function boot(overrides = {}, { workers = 1, nodeOptions } = {}) {
  const api = await startApi(overrides);
  const list = [];
  for (let i = 1; i <= workers; i++) list.push(await startWorker(`worker${i}`, overrides, nodeOptions));
  return { api, workers: list };
}

// ---------------------------------------------------------------- API and data helpers
// A login cookie for a sandbox user, signed the same way the API signs its own.
export function sessionCookie(userId = "dev-user", { secret = BASE_ENV.JWT_SECRET, expiresIn = 3600 } = {}) {
  return `session=${jwt.sign({}, secret, { subject: userId, expiresIn, algorithm: "HS256" })}`;
}

// fetch against the sandbox API, logged in as the sandbox dev user unless told otherwise.
export function apiFetch(path, { cookie = sessionCookie(), headers = {}, ...options } = {}) {
  return fetch(`${API}${path}`, { ...options, headers: { ...(cookie ? { cookie } : {}), ...headers } });
}

export async function postCampaign(body, cookie) {
  const response = await apiFetch("/campaigns", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    ...(cookie !== undefined ? { cookie } : {}),
  });
  return { status: response.status, body: await response.json().catch(() => null) };
}

export async function campaign({ recipients, startAt, delayMs = 0, hourlyLimit = 100000, subject = "test", cookie }) {
  const result = await postCampaign({ subject, body: "x", recipients, startAt: new Date(startAt).toISOString(), delayMs, hourlyLimit }, cookie);
  if (result.status !== 201) throw new Error(`campaign rejected: ${result.status} ${JSON.stringify(result.body)}`);
  return result.body;
}

export async function unfinished() {
  const { rows } = await db.query(`SELECT count(*)::int AS n FROM "Email" WHERE status IN ('SCHEDULED','SENDING')`);
  return rows[0].n;
}
export const waitDone = (ms) => waitFor(async () => (await unfinished()) === 0, ms, 300);

export async function statusCounts() {
  const { rows } = await db.query('SELECT status, count(*)::int AS n FROM "Email" GROUP BY status');
  return Object.fromEntries(rows.map((r) => [r.status, r.n]));
}

export async function emailRows() {
  const { rows } = await db.query(
    'SELECT id, recipient, status, "scheduledAt", "sentAt", "senderId", "campaignId", error FROM "Email"',
  );
  return rows;
}

export function windowOf(time, windowMs) {
  return Math.floor(time / windowMs);
}

// Waits until the current window has at least `needMs` left, so a test doesn't straddle a boundary
// by accident. Returns the start of the window the test will run in.
export async function alignToWindow(windowMs, needMs = windowMs - 1500) {
  if (windowMs - (Date.now() % windowMs) < needMs) await sleep(windowMs - (Date.now() % windowMs) + 150);
  return windowOf(Date.now(), windowMs) * windowMs;
}

// ---------------------------------------------------------------- analysis of recorded sends
export const indexOf = (rcpt) => Number(/(\d+)@/.exec(rcpt ?? "")?.[1] ?? NaN);

export function perSenderWindow(windowMs, list = sends) {
  const counts = new Map();
  for (const s of list) {
    const key = `${s.user}|${windowOf(s.start, windowMs)}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

export const maxPerSenderWindow = (windowMs, list = sends) => Math.max(0, ...perSenderWindow(windowMs, list).values());

export function duplicateRecipients(list = sends) {
  const seen = new Map();
  for (const s of list) seen.set(s.rcpt, (seen.get(s.rcpt) ?? 0) + 1);
  return [...seen.values()].filter((n) => n > 1).length;
}

export function minGapPerSender(list = sends) {
  const bySender = new Map();
  for (const s of list) bySender.set(s.user, [...(bySender.get(s.user) ?? []), s.start]);
  let min = Infinity;
  for (const times of bySender.values()) {
    times.sort((a, b) => a - b);
    for (let i = 1; i < times.length; i++) min = Math.min(min, times[i] - times[i - 1]);
  }
  return min;
}

// For each sender, compares the order emails were due in (their recipient number) with the window
// they were actually sent in.
//   crossWindow: pairs where the later-due email went out in an EARLIER window
//   withinWindow: neighbours inside one window sent out of due order
//   misplaced: emails not in the window strict due-order would give, filling `capacity` per window
export function orderReport(windowMs, capacity, list = sends) {
  let crossWindow = 0;
  let withinWindow = 0;
  let misplaced = 0;
  const firstWindow = windowOf(Math.min(...list.map((s) => s.start)), windowMs);
  for (const user of new Set(list.map((s) => s.user))) {
    const mine = list.filter((s) => s.user === user);
    const byDue = [...mine].sort((a, b) => indexOf(a.rcpt) - indexOf(b.rcpt));
    for (let i = 0; i < byDue.length; i++) {
      for (let j = i + 1; j < byDue.length; j++) {
        if (windowOf(byDue[i].start, windowMs) > windowOf(byDue[j].start, windowMs)) crossWindow++;
      }
      if (capacity && windowOf(byDue[i].start, windowMs) - firstWindow !== Math.floor(i / capacity)) misplaced++;
    }
    const bySend = [...mine].sort((a, b) => a.start - b.start);
    for (let i = 1; i < bySend.length; i++) {
      const sameWindow = windowOf(bySend[i].start, windowMs) === windowOf(bySend[i - 1].start, windowMs);
      if (sameWindow && indexOf(bySend[i].rcpt) < indexOf(bySend[i - 1].rcpt)) withinWindow++;
    }
  }
  return { crossWindow, withinWindow, misplaced };
}

export const countLines = (procs, pattern) =>
  procs.reduce((total, p) => total + (p.text().match(new RegExp(pattern, "g")) ?? []).length, 0);
