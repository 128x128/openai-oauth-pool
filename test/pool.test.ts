import assert from "node:assert/strict"
import test from "node:test"
import type { Plugin } from "@opencode/plugin"
import plugin from "../src/index.ts"
import { createPool } from "../src/pool.ts"
import { quotaDeadline, type Failure } from "../src/quota.ts"
import { parseReading } from "../src/telemetry.ts"
import { hour, nextReset, parseLocalInput } from "../src/schedule.ts"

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
  assert.equal(deadlines.size, 1)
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
