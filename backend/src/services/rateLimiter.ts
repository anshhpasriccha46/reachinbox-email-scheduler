import type { Redis } from "ioredis";
import { env } from "../config/env.js";

// Books every email into the earliest send slot that respects all the rules, in one atomic Lua script,
// so parallel jobs and several workers can't book the same capacity twice. A slot is counted the
// moment it is booked, so a booked slot is always a real send, and nothing else waits behind it.
//
// The rules for a slot:
//   - the sender's hourly cap (MAX_EMAILS_PER_HOUR_PER_SENDER) has room in that window
//   - the campaign's hourly limit from the compose form has room on this sender in that window
//   - at least MIN_DELAY_MS after the sender's previous slot, including across a window boundary
//   - at least the campaign's delay after the campaign's previous slot, so the form's
//     "delay between emails" still holds after emails are pushed to a later window
//
// Slots are booked in arrival order and each campaign's slots only move forward in time, so the
// window an email lands in follows the order the emails arrived in.
//
// Slots are planned exactly one gap apart, but a booked email can wake a little late. So both gaps are
// also checked against when the sender and the campaign last actually sent ("last"), and a woken email
// waits out any remainder without losing its booking.
//
// Keys:
//   sender hash    count:<window>, next:<window> (earliest next slot), first:<window> (first slot),
//                  room (lowest window that may still have room), oldest (cleanup marker), last
//   held hash      emailId -> "<slot>:<window>" for emails booked into the future
//   campaign hash  count:<senderId>:<window>, room:<senderId>, next (earliest next campaign slot), last
const ACQUIRE_SCRIPT = `
local now = tonumber(ARGV[1])
local windowMs = tonumber(ARGV[2])
local senderGap = tonumber(ARGV[3])
local campaignGap = tonumber(ARGV[4])
local senderLimit = tonumber(ARGV[5])
local campaignLimit = tonumber(ARGV[6])
local emailId = ARGV[7]
local senderId = ARGV[8]
local sender, held, campaign = KEYS[1], KEYS[2], KEYS[3]
local current = math.floor(now / windowMs)

local function num(key, field, default)
  return tonumber(redis.call('HGET', key, field) or default or '0')
end
local function campaignCount(w)
  return 'count:' .. senderId .. ':' .. w
end
local function keepFor(key, ms)
  if redis.call('PTTL', key) < ms then
    redis.call('PEXPIRE', key, ms)
  end
end
-- Which limit, if any, has no room left in the current window. Used to raise the limit notice.
local function fullNow()
  if num(sender, 'count:' .. current) >= senderLimit then return 'sender' end
  if num(campaign, campaignCount(current)) >= campaignLimit then return 'campaign' end
  return ''
end

-- Drop windows that have passed, keeping the previous one for the gap check. Bounded per call.
if redis.call('EXISTS', sender) == 1 then
  local oldest = num(sender, 'oldest', current - 1)
  local upto = math.min(current - 2, oldest + 100)
  for w = oldest, upto do
    redis.call('HDEL', sender, 'count:' .. w, 'next:' .. w, 'first:' .. w)
  end
  redis.call('HSET', sender, 'oldest', math.max(oldest, upto + 1))
end

-- The earliest moment the gaps after the last real sends allow.
local gapsClear = math.max(num(sender, 'last') + senderGap, num(campaign, 'last') + campaignGap)
local function sendNow(w)
  redis.call('HSET', sender, 'last', now)
  redis.call('HSET', campaign, 'last', now)
  return {'OK', 0, w, fullNow()}
end

-- An email already booked into the future: send it once its slot arrives and the gaps have really
-- passed. It was counted when booked, so waiting here keeps the booking.
local booking = redis.call('HGET', held, emailId)
if booking then
  local at, w = string.match(booking, '^(%d+):(%d+)$')
  if at then
    at, w = tonumber(at), tonumber(w)
    local ready = math.max(at, gapsClear)
    if ready > now then
      return {'WAIT', ready - now, w, fullNow()}
    end
    redis.call('HDEL', held, emailId)
    return sendNow(w)
  end
  redis.call('HDEL', held, emailId)
end

-- Find the earliest window and time that satisfies every rule, starting from the first window that
-- may still have room so a long backlog doesn't scan full windows one by one.
local t = math.max(now, num(campaign, 'next'), gapsClear)
local senderRoom = num(sender, 'room', current)
local campaignRoom = num(campaign, 'room:' .. senderId, current)
local w = math.max(math.floor(t / windowMs), senderRoom, campaignRoom)
if w > math.floor(t / windowMs) then t = w * windowMs end
local newSenderRoom, newCampaignRoom = senderRoom, campaignRoom

for _ = 1, 100000 do
  local start = w * windowMs
  local slot = math.max(t, start, num(sender, 'next:' .. w), num(sender, 'next:' .. (w - 1)))
  local senderFull = num(sender, 'count:' .. w) >= senderLimit
  local campaignFull = num(campaign, campaignCount(w)) >= campaignLimit
  if senderFull and w == newSenderRoom then newSenderRoom = w + 1 end
  if campaignFull and w == newCampaignRoom then newCampaignRoom = w + 1 end
  local nextFirst = redis.call('HGET', sender, 'first:' .. (w + 1))
  local fitsInWindow = slot < start + windowMs and (not nextFirst or slot + senderGap <= tonumber(nextFirst))

  if not senderFull and not campaignFull and fitsInWindow then
    redis.call('HINCRBY', sender, 'count:' .. w, 1)
    redis.call('HSET', sender, 'next:' .. w, slot + senderGap)
    if redis.call('HEXISTS', sender, 'first:' .. w) == 0 then
      redis.call('HSET', sender, 'first:' .. w, slot)
    end
    redis.call('HSETNX', sender, 'oldest', current - 1)
    redis.call('HINCRBY', campaign, campaignCount(w), 1)
    redis.call('HSET', campaign, 'next', slot + campaignGap)
    if newSenderRoom ~= senderRoom then redis.call('HSET', sender, 'room', newSenderRoom) end
    if newCampaignRoom ~= campaignRoom then redis.call('HSET', campaign, 'room:' .. senderId, newCampaignRoom) end
    local keep = slot - now + 2 * windowMs
    keepFor(sender, keep)
    keepFor(campaign, keep)
    if slot > now then
      redis.call('HSET', held, emailId, slot .. ':' .. w)
      keepFor(held, keep)
      return {'WAIT', slot - now, w, fullNow()}
    end
    return sendNow(w)
  end

  w = w + 1
  t = w * windowMs
end
return redis.error_reply('no send slot found within 100000 windows')
`;

// Gives back one counted send in a window: the counts go down and the window can be booked again.
// The slot's time is not given back. Shared by the two scripts below.
const GIVE_BACK = `
local function giveBack(sender, campaign, senderId, w)
  local function decrement(key, field)
    if tonumber(redis.call('HGET', key, field) or '0') > 0 then
      redis.call('HINCRBY', key, field, -1)
    end
  end
  local function lowerRoom(key, field)
    local room = redis.call('HGET', key, field)
    if room and tonumber(w) < tonumber(room) then
      redis.call('HSET', key, field, w)
    end
  end
  decrement(sender, 'count:' .. w)
  decrement(campaign, 'count:' .. senderId .. ':' .. w)
  lowerRoom(sender, 'room')
  lowerRoom(campaign, 'room:' .. senderId)
end
`;

// For an email that got its slot but was never accepted by the mail server, so failed attempts don't
// use up the hour.
const RELEASE_SCRIPT = `${GIVE_BACK}
giveBack(KEYS[1], KEYS[2], ARGV[2], ARGV[1])
return 1
`;

// For an email that was booked into the future but already handled by the time its job woke up, so
// its booking doesn't stay counted.
const CANCEL_SCRIPT = `${GIVE_BACK}
local booking = redis.call('HGET', KEYS[1], ARGV[1])
if not booking then return 0 end
redis.call('HDEL', KEYS[1], ARGV[1])
local w = string.match(booking, ':(%d+)$')
if w then giveBack(KEYS[2], KEYS[3], ARGV[2], w) end
return 1
`;

export type SendScope = "sender" | "campaign";

export interface SendSlot {
  // OK: send now. WAIT: booked for later, move the job by delayMs.
  status: "OK" | "WAIT";
  delayMs: number;
  // The window the email's send is counted in.
  window: number;
  currentWindow: number;
  // The limit that has no room left in the current window, if any.
  fullScope: SendScope | null;
}

export interface SendSlotRequest {
  senderId: string;
  campaignId: string;
  emailId: string;
  campaignLimit: number;
  campaignDelayMs: number;
}

interface LimiterCommands {
  rateLimitAcquire(...args: (string | number)[]): Promise<[string, number, number, string]>;
  rateLimitRelease(...args: (string | number)[]): Promise<number>;
  rateLimitCancel(...args: (string | number)[]): Promise<number>;
}

const keys = {
  sender: (senderId: string) => `rate:sender:${senderId}`,
  held: (senderId: string) => `rate:held:${senderId}`,
  campaign: (campaignId: string) => `rate:campaign:${campaignId}`,
};

export function createRateLimiter(client: Redis) {
  client.defineCommand("rateLimitAcquire", { numberOfKeys: 3, lua: ACQUIRE_SCRIPT });
  client.defineCommand("rateLimitRelease", { numberOfKeys: 2, lua: RELEASE_SCRIPT });
  client.defineCommand("rateLimitCancel", { numberOfKeys: 3, lua: CANCEL_SCRIPT });
  const commands = client as unknown as LimiterCommands;

  async function acquire(request: SendSlotRequest): Promise<SendSlot> {
    const now = Date.now();
    const [status, delayMs, window, fullScope] = await commands.rateLimitAcquire(
      keys.sender(request.senderId),
      keys.held(request.senderId),
      keys.campaign(request.campaignId),
      now,
      env.RATE_LIMIT_WINDOW_MS,
      env.MIN_DELAY_MS,
      Math.max(request.campaignDelayMs, env.MIN_DELAY_MS),
      env.MAX_EMAILS_PER_HOUR_PER_SENDER,
      request.campaignLimit,
      request.emailId,
      request.senderId,
    );
    return {
      status: status as SendSlot["status"],
      delayMs,
      window,
      currentWindow: Math.floor(now / env.RATE_LIMIT_WINDOW_MS),
      fullScope: (fullScope || null) as SendScope | null,
    };
  }

  async function release(request: SendSlotRequest, window: number) {
    await commands.rateLimitRelease(
      keys.sender(request.senderId),
      keys.campaign(request.campaignId),
      window,
      request.senderId,
    );
  }

  async function cancel(request: SendSlotRequest) {
    await commands.rateLimitCancel(
      keys.held(request.senderId),
      keys.sender(request.senderId),
      keys.campaign(request.campaignId),
      request.emailId,
      request.senderId,
    );
  }

  return { acquire, release, cancel };
}
