import assert from "node:assert/strict"
import test from "node:test"
import type { Plugin } from "@opencode/plugin"
import plugin from "../src/index.ts"
import { createPool } from "../src/pool.ts"
import { quotaDeadline, type Failure } from "../src/quota.ts"
import { parseReading } from "../src/telemetry.ts"
import { hour, localInput, nextReset, parseLocalInput } from "../src/schedule.ts"

// Plugin setup queues a release check. Keep every setup in this test file offline.
globalThis.fetch = async () => new Response(null, { status: 404 })

const resetTime = (failure: Failure, now: number) => quotaDeadline(failure, now)?.time

const start = Date.UTC(2026, 11, 16)
const cap = {
  type: "provider.quota", status: 429, message: "You've hit your usage limit",
  response: { body: JSON.stringify({ error: { type: "usage_limit_reached", resets_in_seconds: 90 } }) },
}

function fixture(events: AsyncIterable<unknown> = (async function* () {})()) {
  const saved = [
    { type: "credential", method: "oauth", id: "A", label: "Личный" },
    { type: "credential", method: "key", id: "key" },
    { type: "credential", method: "oauth", id: "expired", status: { status: "needs_auth" } },
    { type: "env", name: "test" },
    { type: "credential", method: "oauth", id: "B", label: "sk-fake-secret" },
    { type: "credential", method: "oauth", id: "C" },
  ]
  const state = { active: "A", now: start, fail: "" }
  const switches: string[] = []
  const deadlines = new Map<string, unknown>()
  const hooks = new Map<string, (event: unknown) => Promise<void>>()
  const ctx = {
    integration: {
      get: async () => ({ data: { connections: saved } }),
      connection: { active: async () => saved.find(c => c.id === state.active) },
    },
    credential: {
      activate: async ({ credentialID }: { credentialID: string }) => {
        if (credentialID === state.fail) throw new Error("unavailable")
        state.active = credentialID
        switches.push(credentialID)
      },
    },
    storage: {
      get: async (key: string) => deadlines.get(key),
      set: async (key: string, value: unknown) => deadlines.set(key, value),
      remove: async (key: string) => { deadlines.delete(key) },
    },
    session: { hook: async (name: string, cb: (e: unknown) => Promise<void>) => hooks.set(name, cb) },
    event: { subscribe: () => events },
    tool: { transform: async () => {} },
    rpc: { register: async () => ({ events: { emit: async () => {} }, dispose: async () => {} }) },
  } as unknown as Plugin.Context
  const makePool = () => createPool(ctx, new AbortController().signal, () => state.now)
  return { ctx, hooks, state, switches, deadlines, makePool, pool: makePool() }
}

test("daily and weekly schedules keep local time and advance at an exact boundary", () => {
  const at = (day: number) => new Date(2026, 11, day, 9, 15).getTime()
  const anchor = at(1)
  assert.equal(nextReset({ anchor, repeat: "daily" }, at(16)), at(17))
  assert.equal(nextReset({ anchor, repeat: "weekly" }, at(16)), at(22))
  assert.equal(nextReset({ anchor, repeat: "weekly" }, at(22) - 1), at(22))
  assert.equal(nextReset({ anchor, repeat: "once" }, anchor), null)
})

test("recurring resets follow their saved time zone across a DST change", () => {
  const timeZone = "America/New_York"
  const now = Date.parse("2026-03-08T12:00:00Z")
  const anchor = parseLocalInput("2026-03-01T09:00", timeZone)
  assert.equal(anchor, Date.parse("2026-03-01T14:00:00Z"))
  assert.equal(nextReset({ anchor, repeat: "weekly", timeZone }, now), Date.parse("2026-03-08T13:00:00Z"))
  assert.equal(nextReset({ anchor, repeat: "daily", timeZone }, now), Date.parse("2026-03-08T13:00:00Z"))
  assert.ok(Number.isNaN(parseLocalInput("2026-03-08T02:30", timeZone)))
})

test("the Rune schedule form saves local input in the given time zone", async () => {
  const { pool, makePool } = fixture()
  const { accountKey } = (await pool.dashboard()).accounts[0]
  const input = { accountKey, date: "2026-12-17T09:30", repeat: "weekly", timeZone: "America/New_York" } as const
  for (const date of ["2026-02-30T09:30", "2026-03-08T02:30", "2026-12-17T09:30Z"]) {
    assert.deepEqual(await pool.setLocalSchedule({ ...input, date }), { saved: false })
  }
  assert.deepEqual(await pool.setLocalSchedule(input), { saved: true })
  const account = (await makePool().dashboard()).accounts[0]
  const anchor = Date.parse("2026-12-17T14:30:00Z")
  assert.deepEqual(account.schedule, { anchor, repeat: "weekly", timeZone: input.timeZone })
  assert.equal(account.scheduleLocal, input.date)
  assert.equal(account.scheduleNextAt, anchor)
})

test("the separate weekly reset only applies to confirmed weekly exhaustion", async () => {
  const { pool, makePool, state } = fixture()
  const { accountKey } = (await pool.dashboard()).accounts[0]
  const normal = { anchor: start + 2 * hour, repeat: "daily", timeZone: "UTC" } as const
  const weekly = { anchor: start + 6 * hour, repeat: "weekly", timeZone: "UTC" } as const
  const input = { accountKey, date: "2026-12-16T06:00", timeZone: "UTC", weekly: true } as const
  await pool.setSchedule(accountKey, normal)
  assert.deepEqual(await pool.setLocalSchedule({ ...input, repeat: "daily" }), { saved: false })
  assert.deepEqual(await pool.setLocalSchedule({ ...input, repeat: "weekly" }), { saved: true })
  const failure = (window: number) => ({
    ...cap, response: { body: JSON.stringify({ error: { code: "usage_limit_reached", window_minutes: window } }) },
  })
  assert.equal(quotaDeadline(failure(10080), start)?.weekly, true)
  assert.equal(quotaDeadline(failure(300), start)?.weekly, false)

  const exhausted = { observedAt: start, plan: "plus", meters: [{ used: 100, minutes: 10080, resetAt: null }] }
  pool.observe("A", exhausted)
  await pool.exhaust("A", start + hour, "fallback", false)
  const short = (await pool.dashboard()).accounts[0]
  assert.equal(short.resetAt, normal.anchor)
  assert.equal(short.weeklyPause, false)
  await pool.resume(short.pauseId!)

  state.now = start + 2 * hour
  pool.observe("A", { ...exhausted, observedAt: state.now })
  await pool.exhaust("A", state.now + hour, "fallback")
  const reloaded = makePool()
  const paused = (await reloaded.dashboard()).accounts[0]
  assert.equal(paused.weeklyPause, true)
  assert.equal(paused.resetAt, weekly.anchor)
  assert.equal(paused.weeklyScheduleLocal, input.date)
  await reloaded.exhaust("A", start + 30 * hour, "provider", true)
  await reloaded.setSchedule(accountKey, null, true)
  const removed = (await reloaded.dashboard()).accounts[0]
  assert.equal(removed.resetAt, start + 30 * hour)
  assert.equal(removed.weeklySchedule, null)
  assert.equal(removed.weeklyPause, true)
  assert.deepEqual(removed.schedule, normal)
})

test("selection describes the next request, unavailable higher ranks and a manual override", async () => {
  const { pool, state } = fixture()
  const [a, expired, b, c] = (await pool.dashboard()).accounts
  await pool.setPriority(a.accountKey, 1)
  await pool.setPriority(expired.accountKey, 2)
  await pool.exhaust("A", start + hour, "provider")
  const paused = await pool.dashboard()
  assert.deepEqual(paused.selection, {
    reason: "staying", nextRequest: b.accountKey, nextOnLimit: c.accountKey,
    higherPriority: [a.accountKey, expired.accountKey],
  })
  assert.equal(paused.accounts[0].resetAt, start + hour)
  await pool.setManualAccount(c.accountKey, true)
  assert.equal((await pool.dashboard()).selection.reason, "manual")
  await pool.setPriority(c.accountKey, "disabled")
  assert.equal((await pool.dashboard()).selection.reason, "disabled")
  state.now += hour
  const after = await pool.dashboard()
  assert.equal(after.selection.nextRequest, a.accountKey)
  assert.equal(await pool.prepare(), "A")
})

test("switch history is bounded, reloadable and contains only verified switches", async () => {
  const { pool, makePool, state, deadlines } = fixture()
  const [a, , b] = (await pool.dashboard()).accounts
  for (let i = 0; i < 53; i++) {
    state.now++
    assert.deepEqual(await pool.setManualAccount(i % 2 ? a.accountKey : b.accountKey, true), { saved: true })
  }
  state.fail = "A"
  assert.deepEqual(await pool.setManualAccount(a.accountKey, true), { saved: false })
  const { history } = await makePool().dashboard()
  assert.equal(history.length, 50)
  assert.deepEqual(history[0], { from: a.accountKey, to: b.accountKey, reason: "manual", at: state.now })
  assert.equal(history.at(-1)?.at, state.now - 49)
  assert.doesNotMatch(JSON.stringify(deadlines.get("switch-history")), /Личный|sk-fake-secret/)
})

test("the subscription date is inclusive, persists per account and does not change routing", async () => {
  const { pool, makePool, state, deadlines } = fixture()
  const [a, , b] = (await pool.dashboard()).accounts
  for (const date of ["2026-02-29", "0000-01-01", "2026-01-01T10:00:00Z", "2026-1-01", "3ч 11м"]) {
    assert.deepEqual(await pool.setSubscription(a.accountKey, date), { saved: false })
  }
  deadlines.set("subscription/A", start - hour)
  const legacy = (await pool.dashboard()).accounts[0]
  assert.equal(legacy.legacySubscriptionCountdownAt, start - hour)
  assert.equal(legacy.subscriptionExpired, false)
  assert.equal(legacy.weeklySchedule, null)
  const today = localInput(state.now).slice(0, 10)
  assert.deepEqual(await pool.setSubscription(a.accountKey, today), { saved: true })
  await pool.setSubscription(b.accountKey, "2027-01-03")
  const reloaded = makePool()
  let data = await reloaded.dashboard()
  assert.deepEqual(data.accounts.map(account => account.subscriptionUntil), [today, null, "2027-01-03", null])
  assert.equal(data.accounts[0].legacySubscriptionCountdownAt, null)
  assert.equal(data.accounts[0].subscriptionExpired, false)
  state.now += 26 * hour
  data = await reloaded.dashboard()
  assert.equal(data.accounts[0].subscriptionExpired, true)
  assert.equal(await reloaded.prepare(), "A")
  await reloaded.setSubscription(a.accountKey, null)
  assert.equal((await reloaded.dashboard()).accounts[0].subscriptionUntil, null)
})

test("quota reset countdowns add one smallest displayed unit and keep the weekly recurrence", async () => {
  const { pool, makePool, state } = fixture()
  const { accountKey } = (await pool.dashboard()).accounts[0]
  const short = { accountKey, repeat: "once", timeZone: "UTC" } as const
  const weekly = { accountKey, repeat: "weekly", timeZone: "Europe/Moscow", weekly: true } as const
  for (const [value, duration] of [
    ["3ч 11м", 3 * hour + 12 * 60_000],
    ["через 1д 10ч", 35 * hour],
    ["in 4 h 59 m", 5 * hour],
    ["11час 11мин", 11 * hour + 12 * 60_000],
    ["11 часов 11 минут", 11 * hour + 12 * 60_000],
    ["11 hours 11 minutes", 11 * hour + 12 * 60_000],
    ["1 час 1 минута", hour + 2 * 60_000],
    ["2 часа 2 минуты", 2 * hour + 3 * 60_000],
    ["11 hr 11 min.", 11 * hour + 12 * 60_000],
    ["0м", 60_000],
  ] as const) {
    assert.deepEqual(await pool.setLocalSchedule({ ...short, date: value }), { saved: true })
    const account = (await pool.dashboard()).accounts[0]
    assert.equal(account.scheduleNextAt, start + duration)
  }
  for (const date of ["4д 11ч", "через 4 дня 11 часов", "in 4 days 11 hours", "4 дн. 11 ч."]) {
    assert.deepEqual(await pool.setLocalSchedule({ ...weekly, date }), { saved: true })
    assert.equal((await pool.dashboard()).accounts[0].weeklyScheduleNextAt, start + 108 * hour)
  }
  for (const value of ["через", "10", "4ч -2м", "1м 2ч", "2ч 1ч", "1д 10ч other", "999999999999999д"]) {
    assert.deepEqual(await pool.setLocalSchedule({ ...weekly, date: value }), { saved: false })
  }
  const reloaded = makePool()
  const anchor = start + 108 * hour
  state.now = anchor - 1
  const account = (await reloaded.dashboard()).accounts[0]
  assert.deepEqual(account.weeklySchedule, { anchor, repeat: "weekly", timeZone: "Europe/Moscow" })
  assert.equal(account.weeklyScheduleNextAt, anchor)
  assert.equal(account.subscriptionUntil, null)
  state.now++
  assert.equal((await reloaded.dashboard()).accounts[0].weeklyScheduleNextAt, anchor + 7 * 24 * hour)
})

test("5-hour schedule waits for its next boundary, survives reload and never slides on reads", async () => {
  const { pool, makePool, state } = fixture()
  const a = (await pool.dashboard()).accounts[0]
  const schedule = { anchor: start - 11 * hour, repeat: "fiveHours" } as const
  assert.deepEqual(await pool.setSchedule(a.accountKey, schedule), { saved: true })
  assert.equal((await pool.dashboard()).accounts[0].resetAt, null)
  await pool.exhaust("A", start + hour, "fallback")
  const reloaded = makePool()
  state.now = start + 3 * hour
  const data = await reloaded.dashboard()
  assert.equal(data.accounts[0].resetAt, start + 4 * hour)
  assert.equal(data.accounts[0].source, "schedule")
  assert.equal(data.accounts[2].schedule, null)
  state.now = start + 4 * hour
  assert.equal((await reloaded.status())[0].state, "available")
  await reloaded.exhaust("A", state.now + hour, "fallback")
  assert.equal((await reloaded.dashboard()).accounts[0].resetAt, start + 9 * hour)
})

test("reschedule an existing pause, preserve a later provider deadline and remove schedule", async () => {
  const { pool, state } = fixture()
  const { accountKey } = (await pool.dashboard()).accounts[0]
  await pool.exhaust("A", start + hour, "fallback")
  const once = (anchor: number) => pool.setSchedule(accountKey, { anchor, repeat: "once" })
  assert.deepEqual(await pool.setSchedule(accountKey, { anchor: start + hour, repeat: "daily", timeZone: "Invalid/Zone" }), { saved: false })
  assert.deepEqual(await once(start - 1), { saved: false })
  assert.deepEqual(await once(start + 2 * hour), { saved: true })
  assert.equal((await pool.dashboard()).accounts[0].resetAt, start + 2 * hour)
  state.now += 60000
  await pool.setSchedule(accountKey, null)
  assert.equal((await pool.dashboard()).accounts[0].resetAt, start + hour)
  await pool.exhaust("A", start + 4 * hour, "provider")
  await once(start + 5 * hour)
  assert.equal((await pool.dashboard()).accounts[0].resetAt, start + 5 * hour)
  await once(start + 2 * hour)
  const a = (await pool.dashboard()).accounts[0]
  assert.equal(a.resetAt, start + 4 * hour)
  assert.equal(a.source, "provider")
  assert.equal(state.active, "B")
})

test("manual return preserves the schedule; a one-off reset expires permanently", async () => {
  const { pool, makePool, state } = fixture()
  const key = (await pool.dashboard()).accounts[0].accountKey
  await pool.setSchedule(key, { anchor: start + 60000, repeat: "once" })
  await pool.exhaust("A", start + hour, "fallback")
  const a = (await pool.dashboard()).accounts[0]
  assert.equal(a.resetAt, start + 60000)
  await pool.resume(a.pauseId!)
  const reloaded = makePool()
  assert.deepEqual((await reloaded.dashboard()).accounts[0].schedule, a.schedule)
  state.now += 60000
  await reloaded.exhaust("A", state.now + hour, "fallback")
  const after = (await reloaded.dashboard()).accounts[0]
  assert.equal(after.resetAt, state.now + hour)
  assert.equal(after.schedule, null)
})

test("manual return clears just the selected pause, persists, and does not activate the account", async () => {
  const { pool, makePool, deadlines, state, switches } = fixture()
  deadlines.set("cooldown/C", { until: start + 5000, blockedAt: start, source: "fallback" })
  await pool.exhaust("A", start + 5000, "provider")
  const before = await pool.dashboard()
  assert.equal(before.accounts[1].pauseId, null)
  const id = before.accounts[3].pauseId!
  assert.ok(id)
  const results = await Promise.all([pool.resume(id), pool.resume(id)])
  assert.deepEqual(results, [{ resumed: true }, { resumed: false }])
  const after = await makePool().dashboard()
  assert.equal(after.accounts[3].resetAt, null)
  assert.equal(after.accounts[0].resetAt, start + 5000)
  assert.equal(state.active, "B")
  assert.deepEqual(switches, ["B"])
})

test("a stale button cannot remove a new pause for the same account", async () => {
  const { pool } = fixture()
  await pool.exhaust("A", start + 5000)
  const id = (await pool.dashboard()).accounts[0].pauseId!
  assert.deepEqual(await pool.resume(id), { resumed: true })
  await pool.exhaust("A", start + 5000)
  assert.deepEqual(await pool.resume(id), { resumed: false })
  assert.equal((await pool.status())[0].state, "cooldown")
})

test("dashboard: native quota data, safe account labels, fallback and switching", async () => {
  const { pool, deadlines } = fixture()
  deadlines.set("cooldown/C", start + 1000)
  const frame = JSON.stringify({ type: "codex.rate_limits", plan_type: "plus", rate_limits: {
    primary: { used_percent: 36.5, window_minutes: 300, reset_at: start / 1000 + 300 },
    secondary: { used_percent: 101 },
  } })
  const reading = parseReading(frame, start)!
  assert.equal(parseReading("not json", start), undefined)
  assert.equal(parseReading(frame.replace("codex.rate_limits", "response.delta"), start), undefined)
  assert.equal(parseReading(frame, start + 301000), undefined)
  pool.observe("A", reading)
  const data = await pool.dashboard()
  assert.equal(data.accounts.length, 4)
  assert.equal(data.accounts[0].label, "Личный")
  assert.equal(data.accounts[2].label, null)
  assert.equal(data.accounts[3].resetAt, start + 1000)
  assert.deepEqual(data.accounts[0].reading?.meters, [{ used: 36.5, minutes: 300, resetAt: start + 300000 }])
  const limit = quotaDeadline({ ...cap, response: undefined }, start)!
  await pool.exhaust("A", limit.time, limit.source)
  const updated = await pool.dashboard()
  assert.equal(updated.accounts[0].source, "fallback")
  assert.equal(updated.accounts[0].reading, null)
  assert.deepEqual(updated.lastSwitch, { from: 1, to: 3, at: start })
})

test("HTTP and streamed caps: epoch seconds, milliseconds, ISO, relative delay, fallback", () => {
  const end = start + 7 * 86400_000
  for (const resets_at of [end, end / 1000, String(end / 1000), new Date(end).toISOString()]) {
    const body = JSON.stringify({ type: "response.failed", response: { error: { code: "usage_limit_reached", resets_at } } })
    assert.equal(resetTime({ type: "provider.unknown", message: "", response: { body } }, start), end)
  }
  assert.equal(resetTime(cap, start), start + 90_000)
  assert.equal(resetTime({ ...cap, response: undefined, retryAfterMs: 1800 }, start), start + 1800)
  assert.equal(resetTime({ ...cap, response: { body: "bad json" } }, start), start + 3_600_000)
})

test("HTTP 200 stream: Subscription Sharing failure pauses A, activates B and retries once", async () => {
  const { ctx, hooks, switches, pool, state } = fixture()
  state.now = Date.now()
  const cleanup = await plugin.setup(ctx)
  const req = { sessionID: "stream", kind: "primary", model: { id: "gpt", providerID: "openai" } }
  const error = {
    type: "provider.chatgpt-limit", status: 200,
    message: "ChatGPT usage limit reached. Check ChatGPT Settings → Usage for details.",
    response: { body: JSON.stringify({ type: "error", sequence_number: 3, error: {
      type: "invalid_request_error", param: null, code: "subscription_sharing_usage_limit_exceeded",
      message: "The ChatGPT user has reached their Subscription Sharing usage limit.",
    } }) },
  }
  const event = { ...req, error, decision: { retry: false } }
  await hooks.get("experimental.model.resolve")!(req)
  await hooks.get("model.request")!(req)
  await hooks.get("retry")!(event)
  await hooks.get("retry")!(event)
  assert.deepEqual(event.decision, { retry: true, delay: 500 })
  assert.deepEqual(switches, ["B"])
  const dashboard = await pool.dashboard()
  assert.equal(dashboard.accounts[0].active, false)
  assert.equal(dashboard.accounts[0].source, "fallback")
  assert.equal(dashboard.accounts[2].active, true)
  assert.equal((await pool.status())[0].state, "cooldown")
  state.now = dashboard.accounts[0].resetAt!
  assert.equal((await pool.status())[0].state, "available")
  assert.equal(await pool.active(), "B")
  await cleanup?.()
})

test("stream cap recognized by native type or service code, never by HTTP 200 text alone", () => {
  const error = { status: 200, message: "ChatGPT usage limit reached", type: "provider.unknown" }
  assert.equal(quotaDeadline(error, start), undefined)
  assert.equal(quotaDeadline({ ...error, type: "provider.chatgpt-limit", message: "" }, start)?.source, "fallback")
  const body = JSON.stringify({ error: { code: "subscription_sharing_usage_limit_exceeded", resets_in_seconds: 45 } })
  assert.equal(resetTime({ ...error, message: "", response: { body } }, start), start + 45_000)
})

test("ChatGPT usage limit reached without HTTP status pauses A and retries on B", async () => {
  const { ctx, hooks, switches, deadlines } = fixture()
  const cleanup = await plugin.setup(ctx)
  const req = { sessionID: "limit", kind: "primary", model: { id: "gpt", providerID: "openai" } }
  const event = { ...req, error: { type: "provider.unknown", message: "ChatGPT usage limit reached" }, decision: { retry: false } }
  await hooks.get("experimental.model.resolve")!(req)
  await hooks.get("model.request")!(req)
  const before = Date.now()
  await hooks.get("retry")!(event)
  assert.deepEqual(switches, ["B"])
  assert.equal(event.decision.retry, true)
  const pause = deadlines.get("cooldown/A") as { blockedAt: number; until: number; source: string }
  assert.equal(pause.source, "fallback")
  assert.ok(pause.until >= before + hour && pause.until <= pause.blockedAt + hour)
  assert.deepEqual([...deadlines.keys()].sort(), ["cooldown/A", "switch-history"])
  await cleanup?.()
})

test("terminal ChatGPT error without a retry hook still pauses the account and switches", async () => {
  let fail!: () => void
  const failure = new Promise<void>(resolve => { fail = resolve })
  let finish!: () => void
  const processed = new Promise<void>(resolve => { finish = resolve })
  async function* events() {
    await failure
    yield { type: "session.execution.failed", created: Date.now(), data: {
      sessionID: "final", error: { type: "provider.unknown", message: "ChatGPT usage limit reached", retryAfterMs: 90_000 },
    } }
    finish()
  }
  const { ctx, hooks, switches, deadlines } = fixture(events())
  const cleanup = await plugin.setup(ctx)
  const req = { sessionID: "final", kind: "primary", model: { id: "gpt", providerID: "openai" } }
  await hooks.get("experimental.model.resolve")!(req)
  await hooks.get("model.request")!(req)
  fail()
  await processed
  assert.deepEqual(switches, ["B"])
  assert.equal((deadlines.get("cooldown/A") as { source: string }).source, "provider")
  await cleanup?.()
})

test("ChatGPT cap can be in plain text or nested; use the reported reset", () => {
  for (const body of [
    "ChatGPT usage limit reached. Try again later.",
    '{"error":"ChatGPT usage limit reached"}',
    '{"response":{"error":{"message":"ChatGPT usage limit reached","resets_in_seconds":90}}}',
  ]) {
    const error = { type: "provider.unknown", message: "Failed", response: { body }, retryAfterMs: 2000 }
    assert.equal(resetTime(error, start), start + (body.includes("resets_in_seconds") ? 90_000 : 2000))
  }
})

test("throttling, billing, authentication and transport errors are not account caps", () => {
  for (const error of [
    { type: "provider.rate-limit", status: 429, message: "Too many requests" },
    { type: "provider.quota", status: 429, message: "Plan does not include this model" },
    { type: "provider.rate-limit", status: 429, message: "You've reached your usage limit per minute" },
    { type: "provider.unknown", message: "ChatGPT usage limit reached per minute" },
    { type: "provider.unknown", message: "Failed", response: { body: '{"input":"ChatGPT usage limit reached"}' } },
    { ...cap, response: { body: '{"error":{"code":"rate_limit_exceeded"}}' } },
    { ...cap, response: { body: '{"error":{"code":"insufficient_quota"}}' } },
    { ...cap, message: "insufficient_quota: Check your plan and billing details", response: undefined },
    { ...cap, status: 401 }, { ...cap, status: 503 },
  ]) assert.equal(resetTime(error, start), undefined)
})

test("A → B → C; A rejoins at its deadline without preempting C, even after reload", async () => {
  const { pool, switches, makePool, state } = fixture()
  assert.equal(await pool.exhaust("A", start + 1000), "B")
  assert.equal(await pool.exhaust("B", start + 2000), "C")
  const reloaded = makePool()
  state.now += 999
  assert.equal((await reloaded.status())[0].state, "cooldown")
  state.now += 1
  assert.equal((await reloaded.status())[0].state, "available")
  assert.equal(await reloaded.prepare(), "C")
  assert.equal(await reloaded.exhaust("C", start + 5000), "A")
  assert.deepEqual(switches, ["B", "C", "A"])
})

test("no retry loop when all blocked; first recovered account is used on the next request", async () => {
  const { pool, state, switches } = fixture()
  await pool.exhaust("A", start + 2000)
  await pool.exhaust("B", start + 1000)
  assert.equal(await pool.exhaust("C", start + 3000), undefined)
  assert.equal(await pool.prepare(), null)
  assert.deepEqual(switches, ["B", "C"])
  state.now += 1000
  assert.equal(await pool.prepare(), "B")
})

test("concurrent failures of A switch once; a later manual selection wins", async () => {
  const { pool, state, switches } = fixture()
  const calls = Array.from({ length: 10 }, () => pool.exhaust("A", start + 60_000))
  assert.deepEqual(await Promise.all(calls), Array(10).fill("B"))
  state.active = "C"
  await pool.exhaust("A", start + 60_000)
  assert.deepEqual(switches, ["B"])
  assert.equal(state.active, "C")
})

test("skip an unavailable candidate; do not activate OAuth over an API key", async () => {
  const { pool, switches, state } = fixture()
  state.fail = "B"
  assert.equal(await pool.exhaust("A", start + 5000), "C")
  state.active = "key"
  assert.equal(await pool.prepare(), undefined)
  assert.equal(await pool.exhaust("C", start + 5000), undefined)
  assert.deepEqual(switches, ["C"])
})

test("saved priorities select lower numbers first, skip paused accounts and fall back to reserve", async () => {
  const { pool, makePool, state, switches } = fixture()
  const [a, , b, c] = (await pool.dashboard()).accounts
  assert.deepEqual(await pool.setPriority(a.accountKey, 0), { saved: false })
  assert.deepEqual(await pool.setPriority(b.accountKey, 2), { saved: true })
  assert.deepEqual(await pool.setPriority(c.accountKey, 1), { saved: true })

  const reloaded = makePool()
  assert.equal(await reloaded.prepare(), "C")
  assert.equal(await reloaded.exhaust("C", start + 1000), "B")
  assert.equal(await reloaded.exhaust("B", start + 2000), "A")
  state.now += 1000
  assert.equal(await reloaded.prepare(), "C")
  assert.deepEqual(switches, ["C", "B", "A", "C"])
})

test("equal ranks keep the active account and rotate past excluded accounts", async () => {
  const { pool, switches } = fixture()
  const [a, , b, c] = (await pool.dashboard()).accounts
  await pool.setPriority(a.accountKey, 1)
  await pool.setPriority(b.accountKey, "disabled")
  await pool.setPriority(c.accountKey, 1)
  assert.equal(await pool.prepare(), "A")
  assert.equal(await pool.exhaust("A", start + 5000), "C")
  assert.equal(await pool.exhaust("C", start + 5000), undefined)
  assert.equal(await pool.prepare(), null)
  assert.equal((await pool.status())[2].state, "disabled")
  await pool.setPriority(b.accountKey, null)
  assert.equal(await pool.prepare(), "B")
  assert.deepEqual(switches, ["C", "B"])
})

test("the model resolver blocks an excluded account when no replacement is available", async () => {
  const { pool, ctx, hooks, state, switches } = fixture()
  const [a, , b, c] = (await pool.dashboard()).accounts
  await pool.setPriority(a.accountKey, "disabled")
  await pool.setPriority(c.accountKey, "disabled")
  state.fail = "B"
  const cleanup = await plugin.setup(ctx)
  const resolve = hooks.get("experimental.model.resolve")!
  const request = { sessionID: "excluded", model: { id: "gpt", providerID: "openai" } }
  await assert.rejects(() => resolve({ ...request, kind: "primary" }), /no eligible account/)
  await assert.rejects(() => resolve({ ...request, kind: "title" }), /no eligible account/)
  assert.deepEqual(switches, [])
  state.active = "key"
  await resolve({ ...request, kind: "primary" })
  assert.deepEqual(switches, [])
  await cleanup?.()
})

test("manual selection holds across reload, and automatic mode uses the saved priority again", async () => {
  const { pool, makePool, state, switches } = fixture()
  const [a, , b] = (await pool.dashboard()).accounts
  await pool.setPriority(a.accountKey, 1)
  await pool.setPriority(b.accountKey, 2)

  assert.deepEqual(await pool.setManualAccount(b.accountKey, true), { saved: true })
  assert.equal(state.active, "B")
  const reloaded = makePool()
  assert.equal((await reloaded.dashboard()).manualAccountKey, b.accountKey)
  assert.equal(await reloaded.prepare(), "B")

  assert.deepEqual(await reloaded.setManualAccount(a.accountKey, false), { saved: false })
  assert.deepEqual(await reloaded.setManualAccount(b.accountKey, false), { saved: true })
  assert.equal((await reloaded.dashboard()).manualAccountKey, null)
  assert.equal(await reloaded.prepare(), "A")
  assert.deepEqual(switches, ["B", "A"])
})

test("manual switching validates eligibility and restores the previous hold after failed activation", async () => {
  const { pool, state, switches, deadlines } = fixture()
  const [a, auth, b, c] = (await pool.dashboard()).accounts
  await pool.setPriority(a.accountKey, 1)
  await pool.setManualAccount(b.accountKey, true)
  await pool.setPriority(c.accountKey, "disabled")
  assert.deepEqual(await pool.setManualAccount(c.accountKey, true), { saved: false })
  assert.deepEqual(await pool.setManualAccount(auth.accountKey, true), { saved: false })
  deadlines.set("cooldown/A", start + hour)
  assert.deepEqual(await pool.setManualAccount(a.accountKey, true), { saved: false })
  deadlines.delete("cooldown/A")

  state.fail = "A"
  assert.deepEqual(await pool.setManualAccount(a.accountKey, true), { saved: false })
  assert.equal((await pool.dashboard()).manualAccountKey, b.accountKey)
  assert.equal(await pool.prepare(), "B")
  assert.deepEqual(switches, ["B"])

  state.fail = ""
  assert.equal(await pool.exhaust("B", start + hour), "A")
  assert.equal((await pool.dashboard()).manualAccountKey, null)
  state.now += hour
  assert.equal(await pool.prepare(), "A")
  assert.deepEqual(switches, ["B", "A"])
})

test("an external selection or exclusion ends the manual override", async () => {
  const { pool, state } = fixture()
  const [a, , b] = (await pool.dashboard()).accounts
  await pool.setPriority(a.accountKey, 1)
  await pool.setManualAccount(b.accountKey, true)
  state.active = "key"
  assert.equal(await pool.prepare(), undefined)
  state.active = "B"
  assert.equal(await pool.prepare(), "A")

  await pool.setManualAccount(b.accountKey, true)
  await pool.setPriority(b.accountKey, "disabled")
  assert.equal((await pool.dashboard()).manualAccountKey, null)
  assert.equal(await pool.prepare(), "A")
  await pool.setPriority(b.accountKey, null)
  assert.equal(await pool.prepare(), "A")
})

test("request hooks preserve non-quota policy, ignore stale attribution and retry on verified switch", async () => {
  const { ctx, state, hooks, switches, deadlines } = fixture()
  const cleanup = await plugin.setup(ctx)
  const req = { sessionID: "test", kind: "primary", model: { id: "gpt", providerID: "openai" } }
  const resolve = hooks.get("experimental.model.resolve")!
  const send = hooks.get("model.request")!
  const retry = hooks.get("retry")!
  const event = { ...req, error: cap, decision: { retry: false } }
  await resolve(req)
  state.active = "B"
  await send(req)
  await retry(event)
  assert.equal(deadlines.size, 0)
  await resolve(req)
  await send(req)
  await send({ ...req, kind: "title" })
  const throttle = { ...event, error: { status: 429, type: "provider.rate-limit", message: "Slow down" } }
  await retry(throttle)
  assert.deepEqual(throttle.decision, { retry: false })
  assert.deepEqual(switches, [])
  await retry(event)
  assert.deepEqual(switches, ["C"])
  assert.equal(event.decision.retry, true)
  await cleanup?.()
})

test("corrupt cooldown dates cannot break status, routing or a later schedule edit", async () => {
  const { pool, deadlines } = fixture()
  const schedule = { anchor: start + hour, repeat: "daily" }
  deadlines.set("cooldown/A", { until: 1e30, schedule })
  deadlines.set("cooldown/B", 1e30)
  deadlines.set("cooldown/C", { until: start + hour, blockedAt: -1e30, providerUntil: 1e30, source: "schedule" })
  const rows = await pool.status()
  assert.equal(rows[0].resetAt, null)
  assert.equal(rows[2].resetAt, null)
  assert.equal(await pool.prepare(), "A")
  const [a, , , c] = (await pool.dashboard()).accounts
  assert.deepEqual(a.schedule, schedule)
  assert.equal(c.blockedAt, null)
  await pool.setSchedule(c.accountKey, null)
  assert.equal((await pool.status())[3].resetAt, new Date(start + hour).toISOString())
})

test("history drops raw identifiers and extra fields on read and rewrite", async () => {
  const { pool, deadlines } = fixture()
  const [a, , b] = (await pool.dashboard()).accounts
  const entry = { from: null, to: a.accountKey, at: start, reason: "manual" }
  deadlines.set("switch-history", [
    { ...entry, from: "private-name" }, { ...entry, to: "sk-fake-secret" },
    { ...entry, at: 1e30 }, { ...entry, label: "private-name" },
  ])
  assert.deepEqual((await pool.dashboard()).history, [entry])
  await pool.exhaust("A", start + hour)
  assert.deepEqual(deadlines.get("switch-history"), [
    { from: a.accountKey, to: b.accountKey, at: start, reason: "quota" }, entry,
  ])
})

test("a failed cooldown write does not switch or poison another session's queued request", async t => {
  const { ctx, pool, makePool, switches, deadlines } = fixture()
  const other = makePool()
  t.mock.method(ctx.storage, "set", async () => { throw new Error("storage unavailable") }, { times: 1 })
  const failure = pool.exhaust("A", start + hour)
  const queued = other.prepare()
  await assert.rejects(failure, /storage unavailable/)
  assert.equal(await queued, "A")
  assert.deepEqual(switches, [])
  assert.equal(deadlines.size, 0)
  assert.equal(await other.exhaust("A", start + hour), "B")
})

test("an unverified activation is skipped and a history write error cannot undo a verified switch", async t => {
  const { ctx, pool, switches, deadlines } = fixture()
  const warn = t.mock.method(console, "warn", () => {})
  t.mock.method(ctx.credential, "activate", async () => {}, { times: 1 })
  const set = t.mock.method(ctx.storage, "set")
  set.mock.mockImplementationOnce(async () => { throw new Error("private-error") }, 1)
  assert.equal(await pool.exhaust("A", start + hour), "C")
  assert.deepEqual(switches, ["C"])
  assert.ok(deadlines.has("cooldown/A"))
  assert.equal(deadlines.has("switch-history"), false)
  assert.equal(warn.mock.callCount(), 1)
  assert.doesNotMatch(JSON.stringify(warn.mock.calls[0].arguments), /private-error/)
})

test("competing ordinary and weekly failures keep the weekly schedule and latest provider floor", async () => {
  for (const weeklyFirst of [true, false]) {
    const { pool, makePool, switches } = fixture()
    const other = makePool()
    const { accountKey } = (await pool.dashboard()).accounts[0]
    await pool.setSchedule(accountKey, { anchor: start + hour, repeat: "daily" })
    await pool.setSchedule(accountKey, { anchor: start + 6 * hour, repeat: "weekly" }, true)
    await Promise.all([
      pool.exhaust("A", start + hour, "fallback", weeklyFirst),
      other.exhaust("A", start + 2 * hour, "provider", !weeklyFirst),
    ])
    const paused = (await pool.dashboard()).accounts[0]
    assert.equal(paused.weeklyPause, true)
    assert.equal(paused.resetAt, start + 6 * hour)
    await Promise.all([
      other.exhaust("A", start + 8 * hour, "provider", false),
      pool.exhaust("A", start + 3 * hour, "provider", true),
    ])
    assert.deepEqual(await pool.resume(paused.pauseId!), { resumed: false })
    const reloaded = await makePool().dashboard()
    assert.equal(reloaded.accounts[0].weeklyPause, true)
    assert.equal(reloaded.accounts[0].resetAt, start + 8 * hour)
    assert.equal(reloaded.history.length, 1)
    assert.deepEqual(switches, ["B"])
  }
})

test("manual verification errors restore the previous hold before queued priority routing", async t => {
  const { ctx, pool, makePool, switches } = fixture()
  const [a, , b, c] = (await pool.dashboard()).accounts
  await pool.setPriority(a.accountKey, 1)
  await pool.setManualAccount(b.accountKey, true)
  t.mock.method(ctx.credential, "activate", async () => {
    t.mock.method(ctx.integration.connection, "active", async () => { throw new Error("verification failed") }, { times: 1 })
  }, { times: 1 })
  const change = pool.setManualAccount(c.accountKey, true)
  const queued = makePool().prepare()
  await assert.rejects(change, /verification failed/)
  assert.equal(await queued, "B")
  const dashboard = await pool.dashboard()
  assert.equal(dashboard.manualAccountKey, b.accountKey)
  assert.equal(dashboard.history.length, 1)
  assert.deepEqual(switches, ["B"])
})

test("late provider corrections do not roll a crossed daily or weekly boundary forward", async () => {
  const minute = 60_000
  for (const weekly of [false, true]) {
    const { pool, makePool, state } = fixture()
    state.now = start + 10 * hour - minute
    const { accountKey } = (await pool.dashboard()).accounts[0]
    const schedule = { anchor: start + 10 * hour, repeat: weekly ? "weekly" : "daily", timeZone: "UTC" } as const
    await pool.setSchedule(accountKey, schedule, weekly)
    await pool.exhaust("A", start + 12 * hour, "provider", weekly)
    state.now += 2 * minute
    const reloaded = makePool()
    const corrected = start + 12 * hour + 5 * minute
    await reloaded.exhaust("A", corrected, "provider", weekly)
    assert.equal((await reloaded.dashboard()).accounts[0].resetAt, corrected)

    const edited = start + 14 * hour
    await reloaded.setSchedule(accountKey, { ...schedule, anchor: edited }, weekly)
    await makePool().exhaust("A", start + 13 * hour, "provider", weekly)
    assert.equal((await pool.dashboard()).accounts[0].resetAt, edited)
    await pool.setSchedule(accountKey, null, weekly)
    assert.equal((await pool.dashboard()).accounts[0].resetAt, start + 13 * hour)
  }
})

test("the first provider deadline can shorten a fallback after reload", async () => {
  const { pool, makePool } = fixture()
  await pool.exhaust("A", start + hour, "fallback")
  await makePool().exhaust("A", start + 60_000, "provider")
  assert.equal((await pool.dashboard()).accounts[0].resetAt, start + 60_000)
})

test("ordinary and unspecified failures share weekly evidence only for the same pause, in either order", async () => {
  for (const ordinaryFirst of [true, false]) {
    const { pool, switches } = fixture()
    const resetAt = start + 48 * hour
    const reading = { observedAt: start, plan: "plus", meters: [{ used: 100, minutes: 10080, resetAt }] }
    pool.observe("A", reading)
    const ordinary = () => pool.exhaust("A", start + 2 * hour, "provider", false)
    const unspecified = () => pool.exhaust("A", start + hour, "fallback")
    await Promise.all(ordinaryFirst ? [ordinary(), unspecified()] : [unspecified(), ordinary()])
    const paused = (await pool.dashboard()).accounts[0]
    assert.equal(paused.reading, null)
    assert.equal(paused.weeklyPause, true)
    assert.equal(paused.resetAt, resetAt)
    assert.deepEqual(switches, ["B"])

    await pool.resume(paused.pauseId!)
    pool.observe("A", reading)
    await ordinary()
    const short = (await pool.dashboard()).accounts[0]
    assert.equal(short.weeklyPause, false)
    assert.equal(short.reading, null)
    // A request sent before the ordinary pause delivers a late weekly frame.
    pool.observe("A", reading)
    assert.deepEqual(await pool.resume(paused.pauseId!), { resumed: false })
    assert.deepEqual((await pool.dashboard()).accounts[0].reading, reading)
    assert.deepEqual(await pool.resume(short.pauseId!), { resumed: true })
    assert.equal((await pool.dashboard()).accounts[0].reading, null)
    await unspecified()
    assert.equal((await pool.dashboard()).accounts[0].resetAt, start + hour)
  }
})

test("prepare releases a revoked manual account and selects the preferred available backup", async () => {
  const { ctx, pool, deadlines, switches } = fixture()
  const [, , b, c] = (await pool.dashboard()).accounts
  await pool.setPriority(c.accountKey, 1)
  await pool.setManualAccount(b.accountKey, true)
  const selected = await ctx.integration.connection.active("openai")
  assert.ok(selected)
  Object.assign(selected, { status: { status: "needs_auth" } })
  assert.equal(await pool.prepare(), "C")
  assert.equal(deadlines.has("manual-account"), false)
  assert.deepEqual(switches, ["B", "C"])
  assert.equal((await pool.dashboard()).history[0].reason, "unavailable")
})

test("resolve sanitizes a storage failure in both the error and warning, then recovers", async t => {
  const { ctx, hooks } = fixture()
  const cleanup = await plugin.setup(ctx)
  t.after(async () => { await cleanup?.() })
  const warn = t.mock.method(console, "warn", () => {})
  t.mock.method(ctx.storage, "get", async () => { throw new Error("private-storage-details") }, { times: 1 })
  const resolve = hooks.get("experimental.model.resolve")!
  const req = { sessionID: "resolve", kind: "primary", model: { id: "gpt", providerID: "openai" } }
  await assert.rejects(resolve(req), { message: "OpenAI Pool: could not check account availability. Try again or check /openai-pool." })
  await resolve(req)
  assert.equal(warn.mock.callCount(), 1)
  assert.deepEqual(warn.mock.calls[0].arguments, ["[openai-oauth-pool] Could not inspect or switch the OpenAI connection."])
})

test("WebSocket telemetry follows the sent request, not the current selection or unrelated frames", async t => {
  const { ctx, hooks, state } = fixture()
  const register = t.mock.method(ctx.rpc, "register")
  const cleanup = await plugin.setup(ctx)
  t.after(async () => { await cleanup?.() })
  const { dashboard } = register.mock.calls[0].arguments[1] as unknown as Pick<ReturnType<typeof createPool>, "dashboard">
  const receive = hooks.get("experimental.ws.receive")!
  const req = { sessionID: "ws", kind: "primary", model: { id: "gpt", providerID: "openai" } }
  const frame = JSON.stringify({ type: "codex.rate_limits", rate_limits: {
    secondary: { used_percent: 100, window_minutes: 10080, reset_at: Math.floor(Date.now() / 1000) + 3600 },
  } })
  await hooks.get("experimental.model.resolve")!(req)
  await receive({ ...req, frame })
  await hooks.get("model.request")!(req)
  await receive({ ...req, frame, sessionID: "other" })
  await receive({ ...req, frame, kind: "compaction" })
  await receive({ ...req, frame, model: { ...req.model, id: "other" } })
  await receive({ ...req, frame: frame.replace("codex.rate_limits", "response.delta") })
  assert.ok((await dashboard()).accounts.every(c => c.reading === null))
  state.active = "B"
  await receive({ ...req, frame })
  const [a, , b] = (await dashboard()).accounts
  assert.equal(a.reading?.meters[0].minutes, 10080)
  assert.equal(b.reading, null)
})
