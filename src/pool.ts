import { createHash, randomUUID } from "node:crypto"
import type { Plugin } from "@opencode/plugin"
import type { Account, Dashboard, Priority, Reading, Schedule } from "./rpc.ts"
import { priorityQueue, priorityRank } from "./priority.ts"
import { fallbackMs, retryMs } from "./quota.ts"
import { nextReset, repeats, systemTimeZone, validTimeZone } from "./schedule.ts"
import { displayLabel } from "./telemetry.ts"

type Host = Pick<Plugin.Context, "integration" | "credential" | "storage">
const key = (id: string) => `cooldown/${id}`
const priorityKey = (id: string) => `priority/${id}`
const accountKey = (id: string) => createHash("sha256").update(`pool/${id}`).digest("hex")
const manualKey = "manual-account"
type Pause = {
  until: number
  blockedAt: number | null
  source: Account["source"]
  pauseId: string | null
  providerUntil: number | null
}

function deadline(base: number, source: Pause["source"], scheduled: number | null) {
  const providerUntil = source === "provider" ? base : null
  if (scheduled && (!providerUntil || scheduled >= providerUntil)) {
    return { until: scheduled, source: "schedule" as const, providerUntil }
  }
  return { until: base, source, providerUntil }
}

// Activation changes the whole server. Serialize check-and-switch across sessions.
let queue = Promise.resolve()
function serial<T>(work: () => Promise<T>) {
  const result = queue.then(work)
  queue = result.then(() => {}, () => {})
  return result
}

export function createPool(ctx: Host, signal: AbortSignal, now = Date.now, changed = () => {}) {
  const readings = new Map<string, Reading>()
  let lastSwitch: { from: string; to: string; at: number } | undefined
  async function selectedOAuth() {
    const c = await ctx.integration.connection.active("openai")
    return c?.type === "credential" && c.method === "oauth" ? c : undefined
  }

  async function active() {
    const c = await selectedOAuth()
    return c && !c.status ? c.id : undefined
  }

  async function manualAccount() {
    const id = await ctx.storage.get(manualKey)
    return typeof id === "string" ? id : undefined
  }

  // Persist the schedule and the chosen deadline together. Never recompute the
  // deadline on a read: crossing it must release the account, not roll it forward.
  async function readState(id: string): Promise<{ schedule: Schedule | null; pause?: Pause }> {
    const value = await ctx.storage.get(key(id))
    const time = now()
    if (typeof value === "number" && value > time) {
      return { schedule: null, pause: { until: value, blockedAt: null, source: "unknown", pauseId: null, providerUntil: null } }
    }
    if (!value || typeof value !== "object" || Array.isArray(value)) return { schedule: null }
    const raw = "schedule" in value ? value.schedule : null
    let schedule: Schedule | null = null
    if (raw && typeof raw === "object" && "anchor" in raw && "repeat" in raw &&
        typeof raw.anchor === "number" && typeof raw.repeat === "string" && Object.hasOwn(repeats, raw.repeat)) {
      const saved = { anchor: raw.anchor, repeat: raw.repeat as Schedule["repeat"] }
      const zone = "timeZone" in raw ? raw.timeZone : undefined
      if (zone === undefined || (typeof zone === "string" && validTimeZone(zone))) {
        const candidate = typeof zone === "string" ? { ...saved, timeZone: zone } : saved
        if (nextReset(candidate, time)) schedule = candidate
      }
    }
    if (!("until" in value) || typeof value.until !== "number" || value.until <= time) return { schedule }
    const source = value.source === "provider" || value.source === "fallback" || value.source === "schedule" ? value.source : "unknown"
    const pauseId = typeof value.pauseId === "string" ? value.pauseId : null
    const providerUntil = source === "provider" ? value.until :
      typeof value.providerUntil === "number" ? value.providerUntil : null
    return { schedule, pause: { until: value.until, blockedAt: typeof value.blockedAt === "number" ? value.blockedAt : null, source, pauseId, providerUntil } }
  }

  async function writeState(id: string, schedule: Schedule | null, pause?: Pause) {
    if (!schedule && !pause) await ctx.storage.remove(key(id))
    else await ctx.storage.set(key(id), { ...pause, schedule: schedule ? { ...schedule } : null })
    changed()
  }

  async function readPriority(id: string): Promise<Priority> {
    const value = await ctx.storage.get(priorityKey(id))
    if (value === "disabled" || (typeof value === "number" && Number.isSafeInteger(value) && value > 0)) return value
    return null
  }

  async function inventory() {
    const { data } = await ctx.integration.get({ integrationID: "openai" })
    const saved = data.connections.flatMap(c =>
      c.type === "credential" && c.method === "oauth" ? [{ id: c.id, label: displayLabel(c.label), needsAuth: !!c.status }] : [])
    return Promise.all(saved.map(async c => {
      const [{ pause, schedule }, priority] = await Promise.all([readState(c.id), readPriority(c.id)])
      // Older pauses lack a UUID. Bind the button to that exact pause, not the row number.
      const pauseId = !pause || c.needsAuth ? null : pause.pauseId ??
        createHash("sha256").update(JSON.stringify([c.id, pause.blockedAt, pause.until])).digest("hex")
      return { ...c, ...pause, pauseId, schedule, priority, accountKey: accountKey(c.id) }
    }))
  }

  type Entry = Awaited<ReturnType<typeof inventory>>[number]

  function available(account: Entry | undefined) {
    return !!account && !account.needsAuth && !account.until && account.priority !== "disabled"
  }

  async function activateAccount(id: string) {
    try {
      await ctx.credential.activate({ credentialID: id })
    } catch {
      return false
    }
    return await active() === id
  }

  async function activateNext(from: string, accounts: Entry[], candidates: Entry[]) {
    for (const candidate of candidates) {
      // Another session or the user may have switched since dispatch.
      const current = (await selectedOAuth())?.id
      if (current !== from) return available(accounts.find(c => c.id === current)) ? current : undefined
      if (signal.aborted) return
      if (await activateAccount(candidate.id)) {
        lastSwitch = { from, to: candidate.id, at: now() }
        changed()
        return candidate.id
      }
    }
  }

  function prepare() {
    return serial(async () => {
      if (signal.aborted) return undefined
      const [selected, manual] = await Promise.all([selectedOAuth(), manualAccount()])
      if (manual && manual !== selected?.id) {
        await ctx.storage.remove(manualKey)
        changed()
      }
      if (!selected) return undefined
      const accounts = await inventory()
      const index = accounts.findIndex(c => c.id === selected.id)
      const current = accounts[index]
      const usable = available(current)
      if (manual === selected.id) {
        if (usable) return current.id
        await ctx.storage.remove(manualKey)
        changed()
      }
      if (index < 0) return null
      const candidates = priorityQueue(accounts, index).filter(c =>
        available(c) && (!usable || priorityRank(c.priority) < priorityRank(current.priority)))
      const next = await activateNext(current.id, accounts, candidates)
      if (next) return next

      const actual = await selectedOAuth()
      if (!actual) return undefined
      const fallback = accounts.find(c => c.id === actual.id)
      if (available(fallback)) return actual.id
      return null
    })
  }

  function exhaust(id: string, reset: number, source: Account["source"] = "unknown") {
    return serial(async () => {
      if (signal.aborted || reset <= now()) return
      const { pause, schedule } = await readState(id)
      const time = now()
      const next = deadline(reset, source, nextReset(schedule, time))
      // Repeated failures from parallel requests must not push back a fixed reset.
      if (!pause || (source === "provider" && reset > (pause.providerUntil ?? 0))) {
        await writeState(id, schedule, { ...next, blockedAt: pause?.blockedAt ?? time, pauseId: randomUUID() })
        readings.delete(id)
      }
      if (await manualAccount() === id) {
        await ctx.storage.remove(manualKey)
        changed()
      }
      const [current, accounts] = await Promise.all([active(), inventory()])
      if (!current) return
      const index = accounts.findIndex(c => c.id === current)
      if (index < 0) return
      if (current !== id && available(accounts[index])) return current
      return activateNext(current, accounts, priorityQueue(accounts, index).filter(available))
    })
  }

  function resume(pauseId: string) {
    return serial(async () => {
      const account = (await inventory()).find(c => c.pauseId === pauseId)
      if (signal.aborted || !account?.until || account.until <= now()) return { resumed: false }
      await writeState(account.id, account.schedule)
      return { resumed: true }
    })
  }

  function setSchedule(target: string, schedule: Schedule | null) {
    return serial(async () => {
      const account = (await inventory()).find(c => c.accountKey === target)
      const time = now()
      if (schedule?.timeZone !== undefined && !validTimeZone(schedule.timeZone)) return { saved: false }
      const scheduled = nextReset(schedule, time)
      if (signal.aborted || !account || (schedule && !scheduled)) return { saved: false }
      let pause: Pause | undefined
      if (account.until && account.until > time) {
        const blockedAt = account.blockedAt ?? time
        const provider = account.providerUntil
        const next = deadline(provider ?? blockedAt + fallbackMs, provider ? "provider" : "fallback", scheduled)
        if (next.until > time) pause = { ...next, blockedAt, pauseId: randomUUID() }
      }
      await writeState(account.id, schedule, pause)
      return { saved: true }
    })
  }

  function setPriority(target: string, priority: Priority) {
    return serial(async () => {
      const accounts = await inventory()
      const account = accounts.find(c => c.accountKey === target)
      if (signal.aborted || !account ||
          (typeof priority === "number" && (!Number.isSafeInteger(priority) || priority < 1 || priority > accounts.length))) {
        return { saved: false }
      }
      if (priority === null) await ctx.storage.remove(priorityKey(account.id))
      else await ctx.storage.set(priorityKey(account.id), priority)
      if (priority === "disabled" && await manualAccount() === account.id) await ctx.storage.remove(manualKey)
      changed()
      return { saved: true }
    })
  }

  function setManualAccount(target: string, enabled: boolean) {
    return serial(async () => {
      if (signal.aborted) return { saved: false }
      const previous = await manualAccount()
      if (!enabled) {
        if (!previous || accountKey(previous) !== target) return { saved: false }
        await ctx.storage.remove(manualKey)
        changed()
        return { saved: true }
      }

      const account = (await inventory()).find(c => c.accountKey === target)
      const from = (await selectedOAuth())?.id
      if (signal.aborted || !account || !available(account)) return { saved: false }
      // Prepare and quota handling use the same queue, so they cannot observe a
      // half-finished switch. Restore the previous preference if activation fails.
      await ctx.storage.set(manualKey, account.id)
      let verified = false
      try {
        verified = from === account.id ? await active() === account.id : await activateAccount(account.id)
      } finally {
        if (!verified) {
          if (previous) await ctx.storage.set(manualKey, previous)
          else await ctx.storage.remove(manualKey)
        }
      }
      if (!verified) return { saved: false }
      if (from && from !== account.id) lastSwitch = { from, to: account.id, at: now() }
      changed()
      return { saved: true }
    })
  }

  async function status() {
    const [current, accounts, manual] = await Promise.all([active(), inventory(), manualAccount()])
    return accounts.map((c, i) => ({
      number: i + 1,
      active: current === c.id,
      manual: current === c.id && manual === c.id && available(c),
      priority: c.priority,
      state: c.priority === "disabled" ? "disabled" : c.needsAuth ? "needs_auth" : c.until ? "cooldown" : "available",
      resetAt: c.until ? new Date(c.until).toISOString() : null,
    }))
  }

  function observe(id: string, reading: Reading) {
    readings.set(id, reading)
    changed()
  }

  async function dashboard(): Promise<Dashboard> {
    const [current, accounts, manual] = await Promise.all([selectedOAuth(), inventory(), manualAccount()])
    const held = accounts.find(c => c.id === manual && c.id === current?.id)
    const from = accounts.findIndex(c => c.id === lastSwitch?.from) + 1
    const to = accounts.findIndex(c => c.id === lastSwitch?.to) + 1
    return {
      checkedAt: now(), timeZone: systemTimeZone, fallbackMs, retryMs,
      manualAccountKey: held && available(held) ? held.accountKey : null,
      lastSwitch: lastSwitch && from && to ? { from, to, at: lastSwitch.at } : null,
      accounts: accounts.map((c, i) => ({
        accountKey: c.accountKey, credentialID: c.id, schedule: c.schedule, priority: c.priority,
        number: i + 1, label: c.label, active: current?.id === c.id,
        needsAuth: c.needsAuth, resetAt: c.until ?? null, blockedAt: c.blockedAt ?? null,
        pauseId: c.pauseId, source: c.source ?? "unknown", reading: readings.get(c.id) ?? null,
      })),
    }
  }
  return { prepare, active, exhaust, status, dashboard, observe, resume, setSchedule, setPriority, setManualAccount }
}
