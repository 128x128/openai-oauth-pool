import { createHash, randomUUID } from "node:crypto"
import type { Plugin } from "@opencode/plugin"
import type { Account, Dashboard, Priority, Reading, Schedule, SwitchReason } from "./rpc.ts"
import { historyLimit, readSwitches } from "./history.ts"
import { priorityQueue, priorityRank } from "./priority.ts"
import { fallbackMs, retryMs, weeklyMinutes } from "./quota.ts"
import { localInput, nextReset, parseLocalInput, repeats, resetFromCountdown, systemTimeZone, validTimeZone } from "./schedule.ts"
import { isSubscriptionDate, isSubscriptionTimestamp } from "./subscription.ts"
import { displayLabel } from "./telemetry.ts"

type Host = Pick<Plugin.Context, "integration" | "credential" | "storage">
const key = (id: string) => `cooldown/${id}`
const priorityKey = (id: string) => `priority/${id}`
const subscriptionKey = (id: string) => `subscription/${id}`
const accountKey = (id: string) => createHash("sha256").update(`pool/${id}`).digest("hex")
const manualKey = "manual-account"
const historyKey = "switch-history"
type Pause = {
  until: number
  blockedAt: number | null
  source: Account["source"]
  pauseId: string | null
  providerUntil: number | null
  weekly: boolean
}
type Schedules = { schedule: Schedule | null; weeklySchedule: Schedule | null }

function validTime(value: unknown): value is number {
  return typeof value === "number" && value > 0 && value <= 8.64e15
}

function scheduledReset(schedules: Schedules, weekly: boolean, time: number) {
  return nextReset(weekly ? schedules.weeklySchedule ?? schedules.schedule : schedules.schedule, time)
}

function readSchedule(raw: unknown, time: number, weekly = false): Schedule | null {
  if (!raw || typeof raw !== "object" || !("anchor" in raw) || typeof raw.anchor !== "number" ||
      !("repeat" in raw) || typeof raw.repeat !== "string" || !Object.hasOwn(repeats, raw.repeat) ||
      (weekly && raw.repeat !== "weekly")) return null
  const zone = "timeZone" in raw ? raw.timeZone : undefined
  if (zone !== undefined && (typeof zone !== "string" || !validTimeZone(zone))) return null
  const schedule = { anchor: raw.anchor, repeat: raw.repeat as Schedule["repeat"] }
  const candidate = zone === undefined ? schedule : { ...schedule, timeZone: zone }
  return nextReset(candidate, time) ? candidate : null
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
  const readings = new Map<string, { reading: Reading; pauseId?: string }>()
  function readingFor(id: string, pauseId?: string | null) {
    const observed = readings.get(id)
    return !observed?.pauseId || observed.pauseId === pauseId ? observed?.reading : undefined
  }

  const history = async () => readSwitches(await ctx.storage.get(historyKey))

  async function recordSwitch(from: string | undefined, to: string, reason: SwitchReason) {
    const entry = { from: from ? accountKey(from) : null, to: accountKey(to), at: now(), reason }
    try {
      const recent = await history()
      await ctx.storage.set(historyKey, [entry, ...recent.slice(0, historyLimit - 1)])
    } catch {
      console.warn("[openai-oauth-pool] Could not store the account switch history.")
    }
    changed()
  }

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
  async function readState(id: string): Promise<Schedules & { pause?: Pause }> {
    const raw = await ctx.storage.get(key(id))
    const time = now()
    if (validTime(raw) && raw > time) {
      return { schedule: null, weeklySchedule: null, pause: {
        until: raw, blockedAt: null, source: "unknown", pauseId: null, providerUntil: null, weekly: false,
      } }
    }
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { schedule: null, weeklySchedule: null }
    const value = raw as Record<string, unknown>
    const schedules = {
      schedule: readSchedule(value.schedule, time),
      weeklySchedule: readSchedule(value.weeklySchedule, time, true),
    }
    if (!validTime(value.until) || value.until <= time) return schedules
    const source = value.source === "provider" || value.source === "fallback" || value.source === "schedule" ? value.source : "unknown"
    const pauseId = typeof value.pauseId === "string" ? value.pauseId : null
    const providerUntil = source === "provider" ? value.until :
      validTime(value.providerUntil) && value.providerUntil <= value.until ? value.providerUntil : null
    return { ...schedules, pause: {
      until: value.until, blockedAt: validTime(value.blockedAt) && value.blockedAt < value.until ? value.blockedAt : null,
      source, pauseId, providerUntil, weekly: value.weekly === true,
    } }
  }

  async function writeState(id: string, { schedule, weeklySchedule }: Schedules, pause?: Pause) {
    if (!schedule && !weeklySchedule && !pause) await ctx.storage.remove(key(id))
    else await ctx.storage.set(key(id), {
      ...pause,
      schedule: schedule ? { ...schedule } : null,
      weeklySchedule: weeklySchedule ? { ...weeklySchedule } : null,
    })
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
      const [{ pause, ...schedules }, priority] = await Promise.all([readState(c.id), readPriority(c.id)])
      // Older pauses lack a UUID. Bind the button to that exact pause, not the row number.
      const pauseId = !pause || c.needsAuth ? null : pause.pauseId ??
        createHash("sha256").update(JSON.stringify([c.id, pause.blockedAt, pause.until])).digest("hex")
      return { ...c, ...schedules, ...pause, pause, pauseId, priority, accountKey: accountKey(c.id) }
    }))
  }

  type Entry = Awaited<ReturnType<typeof inventory>>[number]

  function available(account: Entry | undefined) {
    return !!account && !account.needsAuth && !account.until && account.priority !== "disabled"
  }

  function preferredAccounts(accounts: Entry[], index: number, usable: boolean) {
    const current = accounts[index]
    return priorityQueue(accounts, index).filter(c =>
      available(c) && (!usable || priorityRank(c.priority) < priorityRank(current.priority)))
  }

  function selection(accounts: Entry[], selected: string | undefined, held: Entry | undefined): Dashboard["selection"] {
    const index = accounts.findIndex(c => c.id === selected)
    if (index < 0) return { reason: "noOAuth", nextRequest: null, nextOnLimit: null, higherPriority: [] }
    const current = accounts[index]
    const usable = available(current)
    const best = held ? undefined : preferredAccounts(accounts, index, usable)[0]
    const next = best ?? (usable ? current : undefined)
    const reason = held ? "manual"
      : current.priority === "disabled" ? "disabled"
      : current.needsAuth ? "auth"
      : current.until ? "wait"
      : best ? "priority" : "staying"
    const standby = next && priorityQueue(accounts, accounts.indexOf(next)).find(available)
    const higherPriority = accounts.filter(c => typeof c.priority === "number" &&
        c.priority < priorityRank(next?.priority ?? null) && (c.needsAuth || c.until))
      .sort((a, b) => priorityRank(a.priority) - priorityRank(b.priority))
      .map(c => c.accountKey)
    return { reason, nextRequest: next?.accountKey ?? null, nextOnLimit: standby?.accountKey ?? null, higherPriority }
  }

  async function activateAccount(id: string) {
    try {
      await ctx.credential.activate({ credentialID: id })
    } catch {
      return false
    }
    return await active() === id
  }

  async function activateNext(from: string, accounts: Entry[], candidates: Entry[], reason: SwitchReason) {
    for (const candidate of candidates) {
      // Another session or the user may have switched since dispatch.
      const current = (await selectedOAuth())?.id
      if (current !== from) return available(accounts.find(c => c.id === current)) ? current : undefined
      if (signal.aborted) return
      if (await activateAccount(candidate.id)) {
        await recordSwitch(from, candidate.id, reason)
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
      const next = await activateNext(current.id, accounts, preferredAccounts(accounts, index, usable),
        usable ? "priority" : "unavailable")
      if (next) return next

      const actual = await selectedOAuth()
      if (!actual) return undefined
      const fallback = accounts.find(c => c.id === actual.id)
      if (available(fallback)) return actual.id
      return null
    })
  }

  function exhaust(id: string, reset: number, source: Account["source"] = "unknown", reportedWeekly?: boolean) {
    return serial(async () => {
      if (signal.aborted || reset <= now()) return
      const { pause, ...schedules } = await readState(id)
      const time = now()
      const observed = readings.get(id)
      const reading = readingFor(id, pause?.pauseId)
      const meter = reportedWeekly !== false && reading
        ? reading.meters.find(m => m.minutes === weeklyMinutes && m.used === 100 &&
            (m.resetAt === null ? time - reading.observedAt <= 5 * 60_000 : m.resetAt > time))
        : undefined
      const weekly = !!(pause?.weekly || reportedWeekly || meter)
      const provider = Math.max(source === "provider" ? reset : 0, meter?.resetAt ?? 0, pause?.providerUntil ?? 0)
      // Repeated failures from parallel requests must not push back a fixed reset.
      if (!pause || weekly !== pause.weekly || provider > (pause.providerUntil ?? 0)) {
        const blockedAt = pause?.blockedAt ?? time
        const base = provider || (pause && source === "fallback" ? blockedAt + fallbackMs : reset)
        const scheduled = pause && weekly === pause.weekly
          ? pause.source === "schedule" ? pause.until : null
          : scheduledReset(schedules, weekly, time)
        const next = deadline(base, provider ? "provider" : source, scheduled)
        const pauseId = randomUUID()
        await writeState(id, schedules, { ...next, weekly, blockedAt, pauseId })
        // Hide spent telemetry, but keep it for parallel failures with an unspecified window.
        if (observed && readings.get(id) === observed) {
          if (reading && reportedWeekly === false) observed.pauseId = pauseId
          else readings.delete(id)
        }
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
      return activateNext(current, accounts, priorityQueue(accounts, index).filter(available),
        current === id ? "quota" : "unavailable")
    })
  }

  function resume(pauseId: string) {
    return serial(async () => {
      const account = (await inventory()).find(c => c.pauseId === pauseId)
      if (signal.aborted || !account?.until || account.until <= now()) return { resumed: false }
      await writeState(account.id, account)
      readings.delete(account.id)
      return { resumed: true }
    })
  }

  function setSchedule(target: string, schedule: Schedule | null, weekly = false) {
    return serial(async () => {
      const account = (await inventory()).find(c => c.accountKey === target)
      const time = now()
      if (schedule?.timeZone !== undefined && !validTimeZone(schedule.timeZone)) return { saved: false }
      if (signal.aborted || !account || (schedule && (!nextReset(schedule, time) || (weekly && schedule.repeat !== "weekly")))) {
        return { saved: false }
      }
      const schedules = { schedule: weekly ? account.schedule : schedule, weeklySchedule: weekly ? schedule : account.weeklySchedule }
      let pause = account.pause
      if (pause && (weekly ? pause.weekly : !pause.weekly || !account.weeklySchedule)) {
        const blockedAt = pause.blockedAt ?? time
        const provider = pause.providerUntil
        const next = deadline(provider ?? blockedAt + fallbackMs, provider ? "provider" : "fallback",
          scheduledReset(schedules, pause.weekly, time))
        pause = next.until > time ? { ...next, weekly: pause.weekly, blockedAt, pauseId: randomUUID() } : undefined
      }
      await writeState(account.id, schedules, pause)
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

  async function setLocalSchedule(input: {
    accountKey: string; date: string; repeat: Schedule["repeat"]; timeZone: string; weekly?: boolean
  }) {
    const { accountKey, date, repeat, timeZone, weekly } = input
    if (!validTimeZone(timeZone)) return { saved: false }
    const local = date.trim().replace(/^(\d{4}-\d{2}-\d{2})\s+/, "$1T")
    const anchor = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(local)
      ? parseLocalInput(local, timeZone) : resetFromCountdown(local, now())
    if (anchor === null) return { saved: false }
    return setSchedule(accountKey, { anchor, repeat, timeZone }, weekly)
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
      if (from !== account.id) await recordSwitch(from, account.id, "manual")
      else changed()
      return { saved: true }
    })
  }

  function setSubscription(target: string, until: string | null) {
    return serial(async () => {
      if (signal.aborted || (until !== null && !isSubscriptionDate(until))) return { saved: false }
      const account = (await inventory()).find(c => c.accountKey === target)
      if (signal.aborted || !account) return { saved: false }
      if (until === null) await ctx.storage.remove(subscriptionKey(account.id))
      else await ctx.storage.set(subscriptionKey(account.id), until)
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
    readings.set(id, { reading })
    changed()
  }

  async function dashboard(): Promise<Dashboard> {
    const [current, accounts, manual, recent] = await Promise.all([
      selectedOAuth(), inventory(), manualAccount(), history().catch(() => []),
    ])
    const checkedAt = now()
    const held = accounts.find(c => c.id === manual && c.id === current?.id && available(c))
    const lastSwitch = recent[0]
    const from = accounts.findIndex(c => c.accountKey === lastSwitch?.from) + 1
    const to = accounts.findIndex(c => c.accountKey === lastSwitch?.to) + 1
    const today = localInput(checkedAt).slice(0, 10)
    const subscriptions = await Promise.all(accounts.map(async c => {
      const until = await ctx.storage.get(subscriptionKey(c.id))
      const date = isSubscriptionDate(until) ? until : null
      return {
        subscriptionUntil: date,
        legacySubscriptionCountdownAt: isSubscriptionTimestamp(until) ? until : null,
        subscriptionExpired: date !== null && date < today,
      }
    }))
    return {
      checkedAt, timeZone: systemTimeZone, fallbackMs, retryMs,
      manualAccountKey: held?.accountKey ?? null,
      lastSwitch: lastSwitch && from && to ? { from, to, at: lastSwitch.at } : null,
      history: recent,
      selection: selection(accounts, current?.id, held),
      accounts: accounts.map((c, i) => ({
        accountKey: c.accountKey, credentialID: c.id, schedule: c.schedule, priority: c.priority,
        scheduleLocal: c.schedule ? localInput(c.schedule.anchor, c.schedule.timeZone) : null,
        scheduleNextAt: nextReset(c.schedule, checkedAt),
        weeklySchedule: c.weeklySchedule,
        weeklyScheduleLocal: c.weeklySchedule ? localInput(c.weeklySchedule.anchor, c.weeklySchedule.timeZone) : null,
        weeklyScheduleNextAt: nextReset(c.weeklySchedule, checkedAt),
        weeklyPause: c.weekly ?? false,
        ...subscriptions[i],
        number: i + 1, label: c.label, active: current?.id === c.id,
        needsAuth: c.needsAuth, resetAt: c.until ?? null, blockedAt: c.blockedAt ?? null,
        pauseId: c.pauseId, source: c.source ?? "unknown", reading: readingFor(c.id) ?? null,
      })),
    }
  }
  return { prepare, active, exhaust, status, dashboard, observe, resume, setSchedule, setLocalSchedule, setPriority, setManualAccount, setSubscription }
}
