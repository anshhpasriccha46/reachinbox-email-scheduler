// Loaded into a sandbox worker with NODE_OPTIONS=--import, never into the app itself. It makes every
// Redis write of a rate-limit notification key throw, to prove a broken notifier can't stop sends.
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const backend = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../backend");
const ioredis = createRequire(path.join(backend, "package.json"))("ioredis");
const Redis = ioredis.Redis ?? ioredis.default ?? ioredis;

const originalSet = Redis.prototype.set;
Redis.prototype.set = function set(key, ...args) {
  if (String(key).startsWith("rate:notified:")) {
    return Promise.reject(new Error("injected notifier failure"));
  }
  return originalSet.call(this, key, ...args);
};
