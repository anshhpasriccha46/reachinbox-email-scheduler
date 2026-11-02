# Phase 4 tests: rate limits, delay, concurrency

These run the real API and worker against a throwaway sandbox and a fake SMTP server that records
every send, so they never touch real data or send real email.

## Run

Docker (Postgres, Redis, Elasticsearch) must be running. From the repo root:

```bash
node scripts/test-phase4/run.mjs           # all tests, about 20 minutes
node scripts/test-phase4/run.mjs T6 T14    # chosen tests
```

Set `KEEP_LOGS=1` to keep the API and worker logs; the path is printed at the end.

## Isolation

| Resource | Sandbox value | Real value it never touches |
|---|---|---|
| Postgres database | `scheduler_p4test` (created and dropped) | `scheduler` (read only, to print counts) |
| Redis | database `2` (flushed) | database `0` |
| API port | `4002` | `4000` |
| SMTP | fake server on `127.0.0.1:2526` | Ethereal |
| Settings | a temporary `.env` (via `DOTENV_PATH`) | `backend/.env` |

The suite stops only processes it started itself.

## Tests

| Test | What it proves |
|---|---|
| T1 | Minimum delay between sends of one sender (100 ms timing tolerance) |
| T2 | System cap per window is never exceeded, overflow moves on, nothing lost |
| T3 | The lower of campaign limit and system cap wins, both ways round |
| T4 | Two campaigns with different limits on one sender |
| T5 | Two worker processes racing: limit holds, no duplicate sends |
| T6 | 1,000 emails due within 10 s, cap 100 per sender |
| T7 | Emails due exactly at a window boundary |
| T8 | Temporary failures refund the hourly allowance; permanent ones count once |
| T9 | Kill everything while emails wait for a later window |
| T10 | Redis flushed mid-run: jobs rebuilt, and whether the limit can be exceeded |
| T11 | Invalid compose-form values are rejected with 400 |
| T12 | Limit notice once per sender and window; a throwing notifier never stops sends |
| T13 | Phase 3 regressions: restart, duplicate jobs, crash mid-send |
| T14 | The demo setup: cap 2 per minute, 9 emails on 3 senders |
| P1–P3 | Probes for risks found in code review (see the review notes) |

Hourly windows are shortened with `RATE_LIMIT_WINDOW_MS` (10 to 60 seconds) so the suite runs quickly.
