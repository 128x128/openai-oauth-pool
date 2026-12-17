import assert from "node:assert/strict"
import test from "node:test"
import { createPool } from "../src/pool.ts"
import { fallbackMs, quotaDeadline } from "../src/quota.ts"
import { hour, parseLocalInput, resetFromCountdown } from "../src/schedule.ts"
import { isSubscriptionDate } from "../src/subscription.ts"
import { parseReading } from "../src/telemetry.ts"

const now = Date.UTC(2026, 11, 16)
const day = 24 * hour

test("subscription dates and local schedules follow Gregorian leap-year rules", () => {
  for (const [year, leap] of [[1900, false], [2000, true], [2024, true], [2100, false], [2400, true]] as const) {
    const date = `${year}-02-29`
    assert.equal(isSubscriptionDate(date), leap, date)
    assert.equal(parseLocalInput(`${date}T12:34`, "UTC"), leap ? Date.UTC(year, 1, 29, 12, 34) : NaN, date)
  }
})

test("local schedule input rejects the repeated hour when clocks go back", () => {
  const zone = "America/New_York"
  assert.equal(parseLocalInput("2026-11-01T00:59", zone), Date.UTC(2026, 10, 1, 4, 59))
  assert.equal(parseLocalInput("2026-11-01T01:30", zone), NaN)
  assert.equal(parseLocalInput("2026-11-01T02:00", zone), Date.UTC(2026, 10, 1, 7))
})

test("RU and EN countdowns round up by one smallest supplied unit, even if it is zero", () => {
  for (const [ru, en, elapsed] of [
    ["через 1 день", "in 1 day", 2 * day],
    ["через 1 день 0 часов", "in 1 day 0 hours", day + hour],
    ["через 1 день 0 минут", "in 1 day 0 minutes", day + 60_000],
  ] as const) {
    for (const input of [ru, en]) assert.equal(resetFromCountdown(input, now + 123), now + 123 + elapsed, input)
  }
})

function cap(fields: Record<string, unknown>, retryAfterMs?: number) {
  return quotaDeadline({
    type: "provider.quota", message: "Failed", status: 429, retryAfterMs,
    response: { body: JSON.stringify({ error: { code: "usage_limit_reached", ...fields } }) },
  }, now)
}

test("quota deadlines accept the 90-day boundary but reject expired or farther timestamps", () => {
  const latest = now + 90 * day
  assert.deepEqual(cap({ resets_at: latest, resets_in_seconds: 30 }), {
    time: latest, source: "provider", weekly: undefined,
  })
  for (const resets_at of [now, latest + 1]) {
    assert.deepEqual(cap({ resets_at, resets_in_seconds: 30 }), {
      time: now + 30_000, source: "provider", weekly: undefined,
    })
  }
  assert.deepEqual(cap({ resets_in_seconds: 90 * day / 1000 + 1 }, 90 * day + 1), {
    time: now + fallbackMs, source: "fallback", weekly: undefined,
  })
})

test("a seven-day deadline does not confirm weekly without a valid window", () => {
  const resets_at = now + 7 * day
  for (const window_minutes of [undefined, 0, "0x2760"]) {
    assert.deepEqual(cap({ resets_at, window_minutes }), {
      time: resets_at, source: "provider", weekly: undefined,
    }, String(window_minutes))
  }
  assert.equal(cap({ resets_at, window_minutes: "10080" })?.weekly, true)
})

function rateLimits(fields: Record<string, unknown>) {
  return JSON.stringify({ type: "codex.rate_limits", ...fields })
}

test("model-specific quota frames cannot provide a plan meter", () => {
  for (const names of [
    { metered_limit_name: "model-specific" },
    { limit_name: "model-specific" },
    { metered_limit_name: "codex", limit_name: "model-specific" },
    { metered_limit_name: "", limit_name: "model-specific" },
  ]) {
    assert.equal(parseReading(rateLimits({
      ...names, rate_limits: { secondary: { used_percent: 100, window_minutes: 10080 } },
    }), now), undefined, JSON.stringify(names))
  }
})

test("quota telemetry keeps only sanitized metrics in memory and never infers a weekly window", async () => {
  const reading = parseReading(rateLimits({
    metered_limit_name: "codex", plan_type: "synthetic-private-plan", account_id: "synthetic-private-account",
    rate_limits: {
      secondary: { used_percent: 100, reset_at: (now + 7 * day) / 1000, detail: "synthetic-private-metadata" },
    },
  }), now)
  const expected = { observedAt: now, plan: null, meters: [{ used: 100, minutes: null, resetAt: now + 7 * day }] }
  assert.deepEqual(reading, expected)

  const account = { type: "credential", method: "oauth", id: "fixture" }
  const stored = new Map<string, unknown>()
  const host = {
    integration: { get: async () => ({ data: { connections: [account] } }), connection: { active: async () => account } },
    credential: { activate: async () => assert.fail("no account switch expected") },
    storage: {
      get: async (key: string) => stored.get(key),
      set: async (key: string, value: unknown) => { stored.set(key, value) },
      remove: async (key: string) => { stored.delete(key) },
    },
  } as unknown as Parameters<typeof createPool>[0]
  const makePool = () => createPool(host, new AbortController().signal, () => now)
  const pool = makePool()
  pool.observe(account.id, reading)
  assert.deepEqual((await pool.dashboard()).accounts[0].reading, expected)
  assert.equal(stored.size, 0)
  assert.equal((await makePool().dashboard()).accounts[0].reading, null)

  await pool.exhaust(account.id, now + fallbackMs, "fallback")
  const { weeklyPause, resetAt } = (await pool.dashboard()).accounts[0]
  assert.deepEqual({ weeklyPause, resetAt }, { weeklyPause: false, resetAt: now + fallbackMs })
})
