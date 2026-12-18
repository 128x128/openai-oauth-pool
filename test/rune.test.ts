import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { runInNewContext } from "node:vm"
import type { Account, Dashboard } from "../src/rpc.ts"

type Node = { kind: string; args: unknown[] }

function signal() {
  let version = 0
  let listener: (...args: unknown[]) => void = () => {}
  return {
    Version: () => version,
    Connect: (callback: typeof listener) => { listener = callback },
    Fire: (...args: unknown[]) => { version++; listener(...args) },
  }
}

function load(file: string, modules: Record<string, unknown> = {}, timers?: Map<number, () => void>) {
  const module = { exports: {} as unknown }
  runInNewContext(readFileSync(new URL(`../gui/${file}`, import.meta.url), "utf8"), {
    module, require: (name: string) => {
      assert.ok(Object.hasOwn(modules, name), `unexpected host module ${name}`)
      return modules[name]
    },
    setInterval: (callback: () => void, ms: number) => { timers?.set(ms, callback); return ms },
    clearInterval: (id: number) => { timers?.delete(id) },
  })
  return module.exports
}

function find(node: unknown, kind: string, key: string, value: string): Node | undefined {
  if (!node || typeof node !== "object") return
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = find(child, kind, key, value)
      if (found) return found
    }
    return
  }
  const element = node as Node
  if (!Array.isArray(element.args)) return
  const props = element.args[0] as Record<string, unknown>
  return element.kind === kind && props[key] === value ? element : find(element.args, kind, key, value)
}

type Scope = { server: string; directory: string; timeout: number }
type Prompt = { title: string; placeholder?: string; initial?: string; body?: string }
type Select = { options: { label: string; value: string }[]; placeholder?: string }

const now = Date.UTC(2026, 11, 17)
const target = { server: "local", directory: "/project", timeout: 8 }
const account: Account = {
  accountKey: "test-account", credentialID: "test-credential", label: "Backup", number: 1, priority: null,
  active: false, needsAuth: false, resetAt: null, blockedAt: null, pauseId: null, source: "unknown", reading: null,
  schedule: null, scheduleLocal: null, scheduleNextAt: null, weeklyPause: false,
  weeklySchedule: null, weeklyScheduleLocal: null, weeklyScheduleNextAt: null,
  subscriptionUntil: null, legacySubscriptionCountdownAt: null, subscriptionExpired: false,
}

function dashboard(accounts: Account[]): Dashboard {
  return {
    accounts, checkedAt: now, timeZone: "UTC", fallbackMs: 3600000, retryMs: 500,
    manualAccountKey: null, lastSwitch: null, history: [],
    selection: { reason: "noOAuth", nextRequest: null, nextOnLimit: null, higherPriority: [] },
  }
}

function ok(output: unknown) {
  return { ok: true, json: { output } }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: Error) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

function rune(options: {
  language?: string
  date?: (at: number, preset: string) => string
  select?: (spec: Select) => Promise<string | null>
  prompt?: (spec: Prompt) => Promise<string | null>
  local?: boolean
  rpc: (method: string, input: object, scope: Scope) => unknown
}) {
  let panel!: { onFocus: () => void; render: (view: object, props: object) => unknown }
  let dialog!: { render: (view: object, props: object) => unknown; onDismiss: () => void }
  let dialogOpen = false
  const commands = new Map<string, () => Promise<void>>()
  let opened = ""
  const calls: [string, string, object, Scope][] = []
  const errors: string[] = []
  const successes: string[] = []
  const links: string[] = []
  const copied: string[] = []
  const routedChanged = signal()
  const timers = new Map<number, () => void>()
  let time = now
  let panelState = "hidden"
  let session = { id: "session", serverId: target.server, directory: target.directory }
  const ui = new Proxy({}, { get: (_, kind) => (...args: unknown[]) => ({ kind, args }) })
  const setup = load("init.js", {
    "@opencode/plugin": { defineWindow: (callback: unknown) => callback },
    "@opencode/ui": ui,
    "./text": load("text.js"),
    "./overview": load("overview.js", { "@opencode/ui": ui }),
  }, timers) as (context: object) => void
  setup({
    CreateSignal: signal, Disposing: signal(),
    AddPanel: (spec: typeof panel) => { panel = spec },
    AddDialog: (spec: typeof dialog) => { dialog = spec },
    AddCommand: (spec: { slash: { name: string }; run: () => Promise<void> }) => { commands.set(spec.slash.name, spec.run) },
    services: {
      Layout: { OpenPanel: (id: string) => { opened = id; panelState = "visible" }, PanelState: () => panelState },
      Sessions: { Routed: () => session, RoutedChanged: routedChanged },
      Store: { Value: () => ({ Get: () => options.language ?? "en", Version: () => 0 }) },
      System: { Now: () => time, OpenExternal: (url: string) => links.push(url), CopyText: (value: string) => copied.push(value) },
      I18n: { Date: options.date ?? (() => "20:00") },
      Dialog: {
        IsOpen: (id: string) => id === "update" && dialogOpen,
        Open: (id: string) => { assert.equal(id, "update"); dialogOpen = true },
        Close: () => { dialogOpen = false },
        SelectAsync: options.select ?? (() => assert.fail("unexpected select")),
        PromptAsync: options.prompt ?? (() => assert.fail("unexpected prompt")),
      },
      Toast: { Error: (message: string) => errors.push(message), Success: (message: string) => successes.push(message) },
      Server: {
        IsLocal: () => options.local ?? true,
        Connected: signal(), OnEvent: signal,
        RpcAsync: async (id: string, method: string, input: object, scope: Scope) => {
          calls.push([id, method, structuredClone(input), structuredClone(scope)])
          return options.rpc(method, input, scope)
        },
      },
    },
  })
  const open = commands.get("openai-pool")
  const choose = commands.get("openai-account")
  assert.ok(open && choose)
  const memo = new Map<string, { version: string; tree: unknown }>()
  const view = { Memo: (key: string, version: string, draw: () => unknown) => {
    const cached = memo.get(key)
    if (cached?.version === version) return cached.tree
    const tree = draw()
    memo.set(key, { version, tree })
    return tree
  } }
  return {
    open, choose, calls, errors, successes, links, copied, opened: () => opened,
    route: (next: typeof session) => { session = next; routedChanged.Fire() },
    render: () => panel.render(view, { sessionId: session.id, width: 364 }),
    dialog: () => dialogOpen ? dialog.render(view, {}) : null,
    focus: () => panel.onFocus(),
    setVisible: (visible: boolean) => { panelState = visible ? "visible" : "listed" },
    advance: (ms: number) => { time += ms; timers.get(30000)?.() },
  }
}

function button(tree: unknown, key: "text" | "label", value: string) {
  const node = find(tree, "button", key, value)
  assert.ok(node, `missing button: ${value}`)
  return node.args[0] as { onPress: () => Promise<void>; disabled?: boolean; loading?: boolean }
}

test("update banner validates releases and opens only on an explicit action", async () => {
  const pool = rune({ rpc: method => ok(method === "dashboard" ? dashboard([]) :
    { current: "0.3.0", status: "available", version: "0.4.0", mode: "local" }) })
  await pool.open()
  let tree = pool.render()
  assert.equal(pool.links.length, 0)
  await button(tree, "text", "Update…").onPress()
  const dialog = pool.dialog()
  assert.match(JSON.stringify(dialog), /0.3.0 → 0.4.0/)
  assert.match(JSON.stringify(dialog), /Windows EBUSY:.*PowerShell.*another folder.*cd.*copied command.*full path/)
  await button(dialog, "text", "Copy command").onPress()
  assert.deepEqual(pool.copied, ["node scripts/update.mjs 0.4.0"])
  await button(tree, "text", "Open release").onPress()
  assert.deepEqual(pool.links, ["https://github.com/128x128/openai-oauth-pool/releases/tag/v0.4.0"])
  await button(tree, "text", "Check for updates").onPress()
  assert.deepEqual(pool.calls.filter(([, method]) => method === "update").map(([, , input]) => input), [{}, { force: true }])
})

test("updates reject unsafe versions and never suggest local helper on remote or mismatched servers", async () => {
  for (const [current, version, local, mode] of [
    ["0.3.0", "1.2.3/evil", true, "local"],
    ["0.3.0", "1.2.3\n", true, "local"],
    ["0.2.0", "1.2.3", true, "local"],
    ["0.3.0", "1.2.3", false, "local"],
    ["0.3.0", "1.2.3", true, "manual"],
  ] as const) {
    const pool = rune({ local, rpc: method => ok(method === "dashboard" ? dashboard([]) :
      { current, status: "available", version, mode }) })
    await pool.open()
    const tree = JSON.stringify(pool.render())
    assert.doesNotMatch(tree, /Update…/)
    if (version.includes("/") || version.includes("\n")) assert.match(tree, /Could not check for updates/)
  }
})

test("Russian update errors and git mode are safe", async () => {
  const pool = rune({ language: "ru", rpc: method => ok(method === "dashboard" ? dashboard([]) :
    { current: "0.3.0", status: "available", version: "0.4.0", mode: "manual", reason: "git" }) })
  await pool.open()
  const tree = JSON.stringify(pool.render())
  assert.match(tree, /Проверить обновления/)
  assert.match(tree, /Открыть релиз/)
  assert.doesNotMatch(tree, /Обновить…/)
})

test("update dialog is invalidated on route change, including stale copy handlers", async () => {
  const pool = rune({ rpc: method => ok(method === "dashboard" ? dashboard([]) :
    { current: "0.3.0", status: "available", version: "0.4.0", mode: "local" }) })
  await pool.open()
  await button(pool.render(), "text", "Update…").onPress()
  const stale = button(pool.dialog(), "text", "Copy command")
  pool.route({ id: "other", serverId: "remote", directory: "/other" })
  assert.equal(pool.dialog(), null)
  await stale.onPress()
  assert.deepEqual(pool.copied, [])
})

test("Russian dialog copies only the command and closes", async () => {
  const pool = rune({ language: "ru", rpc: method => ok(method === "dashboard" ? dashboard([]) :
    { current: "0.3.0", status: "available", version: "0.4.0", mode: "local" }) })
  await pool.open()
  await button(pool.render(), "text", "Обновить…").onPress()
  const dialog = pool.dialog()
  assert.match(JSON.stringify(dialog), /Текущая → новая/)
  assert.match(JSON.stringify(dialog), /Windows EBUSY:.*PowerShell.*другой папке.*cd.*скопированную команду.*полный путь/)
  await button(dialog, "text", "Скопировать команду").onPress()
  assert.deepEqual(pool.copied, ["node scripts/update.mjs 0.4.0"])
  await button(dialog, "text", "Отмена").onPress()
  assert.equal(pool.dialog(), null)
})

test("manual recheck does not duplicate a pending update request", async () => {
  const pending = deferred<unknown>()
  const pool = rune({ rpc: (method, input) => method === "dashboard" ? ok(dashboard([])) :
    "force" in input ? ok({ current: "0.3.0", status: "current" }) : pending.promise })
  await pool.open()
  await button(pool.render(), "text", "Check for updates").onPress()
  pending.resolve(ok({ current: "0.3.0", status: "available", version: "9.0.0", mode: "local" }))
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
  assert.match(JSON.stringify(pool.render()), /9\.0\.0/)
  assert.equal(pool.calls.filter(([, method]) => method === "update").length, 1)
})

test("visible TTL checks, hidden resume, backoff and dialog safety", async () => {
  let version = "0.4.0"
  let mode = "local"
  let failure = false
  const pool = rune({ rpc: method => method === "dashboard" ? ok(dashboard([])) :
    failure ? { ok: false } : ok({ current: "0.3.0", status: "available", version, mode }) })
  const count = () => pool.calls.filter(([, method]) => method === "update").length
  const flush = async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve() }
  await pool.open()
  assert.equal(count(), 1)
  const banner = JSON.stringify(pool.render())
  assert.match(banner, /0.3.0 → 0.4.0/)
  assert.doesNotMatch(banner, /Update manually using/)
  await button(pool.render(), "text", "Update…").onPress()
  pool.advance(3599999)
  pool.focus()
  assert.equal(count(), 1)
  pool.advance(1)
  await flush()
  assert.equal(count(), 2)
  assert.ok(pool.dialog())
  version = "0.4.1"
  pool.advance(3600000)
  await flush()
  assert.equal(count(), 3)
  assert.equal(pool.dialog(), null)
  await button(pool.render(), "text", "Update…").onPress()
  mode = "manual"
  pool.advance(3600000)
  await flush()
  assert.equal(count(), 4)
  assert.equal(pool.dialog(), null)
  pool.setVisible(false)
  version = "0.5.0"
  pool.advance(3600000)
  assert.equal(count(), 4)
  pool.setVisible(true)
  pool.advance(30000)
  await flush()
  assert.equal(count(), 5)
  failure = true
  pool.advance(3600000)
  await flush()
  assert.equal(count(), 6)
  pool.advance(30000)
  pool.focus()
  assert.equal(count(), 6)
  pool.advance(30000)
  await flush()
  assert.equal(count(), 7)
})

test("GUI version matches manifest", () => {
  const manifest = readFileSync(new URL("../gui/plugin.toml", import.meta.url), "utf8")
  const init = readFileSync(new URL("../gui/init.js", import.meta.url), "utf8")
  const version = /^version = "([^"]+)"$/m.exec(manifest)?.[1]
  assert.ok(version)
  assert.ok(init.includes(`const guiVersion = "${version}"`))
})

test("late update answers from a previous route are ignored", async () => {
  const pending = deferred<unknown>()
  const pool = rune({ rpc: (method, _, scope) => method === "dashboard" ? ok(dashboard([])) :
    scope.server === "local" ? pending.promise : ok({ current: "0.3.0", status: "current" }) })
  await pool.open()
  pool.route({ id: "other", serverId: "remote", directory: "/other" })
  await Promise.resolve()
  await Promise.resolve()
  pending.resolve(ok({ current: "0.3.0", status: "available", version: "9.0.0", mode: "local" }))
  await Promise.resolve()
  await Promise.resolve()
  assert.doesNotMatch(JSON.stringify(pool.render()), /9\.0\.0/)
})

test("Rune launcher scopes dashboard reads and account activation to the routed server", async () => {
  const blocked: Account = {
    ...account, accountKey: "paused", label: "Primary", number: 2, priority: 1, resetAt: Date.UTC(2026, 11, 18),
  }
  const pool = rune({
    select: async spec => {
      assert.deepEqual(Array.from(spec.options, option => option.label), ["Backup · №1"])
      assert.equal(spec.placeholder, "Search accounts…")
      return spec.options[0].value
    },
    rpc: method => ok(method === "dashboard" ? {
      ...dashboard([account, blocked]),
      selection: { reason: "wait", nextRequest: account.accountKey, nextOnLimit: null, higherPriority: [blocked.accountKey] },
      history: [{ from: blocked.accountKey, to: account.accountKey, reason: "quota", at: now }],
    } : { saved: true }),
  })
  const { open, choose, calls } = pool
  await choose()
  assert.equal(pool.opened(), "")
  await open()
  assert.equal(pool.opened(), "pool")
  const tree = pool.render()
  assert.match(JSON.stringify(tree), /Primary → Backup · Limit reached/)
  assert.match(JSON.stringify(tree), /Primary · Priority 1 · Paused · Available from 20:00/)
  await button(tree, "text", "Make active").onPress()
  assert.deepEqual(pool.errors, [])
  assert.deepEqual(pool.successes, ["Active account: Backup"])
  assert.deepEqual(calls.filter(([, method]) => method !== "update"), [
    ["openai-oauth-pool", "dashboard", {}, target],
    ["openai-oauth-pool", "setManualAccount", { accountKey: "test-account", enabled: true }, target],
    ["openai-oauth-pool", "dashboard", {}, target],
    ["openai-oauth-pool", "dashboard", {}, target],
    ["openai-oauth-pool", "setManualAccount", { accountKey: "test-account", enabled: true }, target],
    ["openai-oauth-pool", "dashboard", {}, target],
  ])
})

for (const copy of [
  {
    language: "en", legacy: "Previously saved countdown; enter an end date",
    subscription: "Subscription valid through: 2026-12-16 · Expired", editSubscription: "Edit subscription end date",
    configure: "Configure", reset: "Limit reset", weekly: "Weekly limit reset",
    placeholder: "YYYY-MM-DD HH:MM or 4h 11m", countdown: "4 days 11 hours", once: "Once",
  },
  {
    language: "ru", legacy: "Ранее сохранённый отсчёт; укажи дату окончания",
    subscription: "Подписка действует до: 2026-12-16 · Истекла", editSubscription: "Изменить дату окончания подписки",
    configure: "Настроить", reset: "Сброс лимита", weekly: "Сброс недельного лимита",
    placeholder: "ГГГГ-ММ-ДД ЧЧ:ММ или 4д 11ч", countdown: "4 дня 11 часов", once: "Один раз",
  },
]) {
  test(`Rune ${copy.language}: legacy subscription correction and reset inputs`, async () => {
    const legacyAt = Date.UTC(2026, 11, 16, 23)
    let subscription: Pick<Account, "subscriptionUntil" | "legacySubscriptionCountdownAt"> = {
      subscriptionUntil: null, legacySubscriptionCountdownAt: legacyAt,
    }
    const prompts: Prompt[] = []
    const answers = [" 2026-12-16 ", " 2027-01-03 04:05 ", ` ${copy.countdown} `, ` ${copy.countdown} `]
    // The fixture only echoes the subscription change; parsing and recurrence are server responsibilities.
    const pool = rune({
      language: copy.language,
      date: (at, preset) => `${preset}=${new Date(at).toISOString()}`,
      select: async spec => {
        assert.deepEqual(structuredClone(spec.options[0]), { value: "once", label: copy.once })
        return "once"
      },
      prompt: async spec => {
        prompts.push(spec)
        return answers.shift() ?? assert.fail("unexpected prompt")
      },
      rpc: (method, input) => {
        if (method === "dashboard") return ok(dashboard([{
          ...account, ...subscription, subscriptionExpired: subscription.subscriptionUntil !== null,
        }]))
        if (method === "setSubscription") {
          subscription = { subscriptionUntil: (input as { until: string }).until, legacySubscriptionCountdownAt: null }
        }
        return ok({ saved: true })
      },
    })
    await pool.open()
    const old = JSON.stringify(pool.render())
    assert.ok(old.includes(`${copy.legacy} · monthDayYearTime=2026-12-16T23:00:00.000Z`))
    assert.ok(!old.includes(copy.subscription))
    await button(pool.render(), "label", copy.editSubscription).onPress()
    const corrected = JSON.stringify(pool.render())
    assert.ok(corrected.includes(copy.subscription))
    assert.ok(!corrected.includes(copy.legacy))
    await button(pool.render(), "text", copy.configure).onPress()
    await button(pool.render(), "text", copy.configure).onPress()
    await button(pool.render(), "label", copy.weekly).onPress()
    assert.deepEqual(prompts.map(({ title, placeholder, initial }) => [title, placeholder, initial]), [
      [copy.editSubscription, "YYYY-MM-DD", ""],
      [copy.reset, copy.placeholder, undefined],
      [copy.reset, copy.placeholder, undefined],
      [copy.weekly, copy.placeholder, undefined],
    ])
    assert.ok(prompts.slice(1).every(prompt => prompt.body?.endsWith(" · UTC")))
    assert.deepEqual(pool.calls.filter(([, method]) => method !== "dashboard" && method !== "update"), [
      ["openai-oauth-pool", "setSubscription", { accountKey: account.accountKey, until: "2026-12-16" }, target],
      ...[["2027-01-03T04:05", "once", false], [copy.countdown, "once", false], [copy.countdown, "weekly", true]]
        .map(([date, repeat, weekly]) => ["openai-oauth-pool", "setLocalSchedule",
          { accountKey: account.accountKey, date, repeat, timeZone: "UTC", weekly }, target]),
    ])
    assert.deepEqual(pool.errors, [])
  })
}

test("Rune recovers from RPC errors and preserves the date when a subscription countdown is rejected", async () => {
  const initial = deferred<unknown>()
  const write = deferred<unknown>()
  const started = deferred<void>()
  const subscriptionUntil = "2026-12-17"
  let readCount = 0
  const pool = rune({
    prompt: async spec => {
      assert.equal(spec.initial, subscriptionUntil)
      return "4h 11m"
    },
    rpc: method => {
      if (method === "dashboard") {
        readCount++
        return readCount === 1 ? initial.promise : ok(dashboard([{ ...account, subscriptionUntil }]))
      }
      assert.equal(method, "setSubscription")
      started.resolve()
      return write.promise
    },
  })
  const opening = pool.open()
  assert.equal(button(pool.render(), "text", "Refresh").loading, true)
  assert.ok(JSON.stringify(pool.render()).includes("Loading accounts…"))
  initial.resolve(ok({})) // Invalid dashboard payload, even though transport succeeded.
  await opening
  assert.equal(button(pool.render(), "text", "Refresh").loading, false)
  assert.ok(JSON.stringify(pool.render()).includes("Could not read the pool."))
  await button(pool.render(), "text", "Refresh").onPress()
  assert.ok(!JSON.stringify(pool.render()).includes("Could not read the pool."))

  const edit = () => button(pool.render(), "label", "Edit subscription end date")
  const saving = edit().onPress()
  await started.promise
  assert.equal(edit().disabled, true)
  write.resolve(ok({ saved: false }))
  await saving
  assert.equal(edit().disabled, false)
  const restored = JSON.stringify(pool.render())
  assert.ok(restored.includes(`Subscription valid through: ${subscriptionUntil}`))
  assert.ok(!restored.includes("Expired"))
  assert.deepEqual(pool.errors, ["Could not save the change. Refresh and try again."])
  assert.deepEqual(pool.calls.slice(-2), [
    ["openai-oauth-pool", "setSubscription", { accountKey: account.accountKey, until: "4h 11m" }, target],
    ["openai-oauth-pool", "dashboard", {}, target],
  ])
})

test("Rune lets a new route choose an account without waiting for a stale RPC", async () => {
  const first = deferred<unknown>()
  const second = deferred<unknown>()
  const remote = { server: "other", directory: "/other", timeout: 8 }
  const next = { ...account, accountKey: "other-account", label: "Other" }
  let reads = 0
  const pool = rune({
    select: async spec => {
      assert.deepEqual(Array.from(spec.options, option => option.value), [next.accountKey])
      return spec.options[0].value
    },
    rpc: (method, _, scope) => {
      if (method !== "dashboard") return ok({ saved: true })
      if (scope.server === target.server) return first.promise
      return ++reads === 1 ? second.promise : ok(dashboard([next]))
    },
  })
  const stale = pool.choose()
  pool.route({ id: "other-session", serverId: remote.server, directory: remote.directory })
  const choosing = pool.choose()
  assert.equal(reads, 1)
  first.reject(new Error("old server disconnected"))
  await stale
  await pool.choose() // The stale completion must not release the new picker's lock.
  assert.equal(reads, 1)
  second.resolve(ok(dashboard([next])))
  await choosing
  assert.deepEqual(pool.calls, [
    ["openai-oauth-pool", "dashboard", {}, target],
    ["openai-oauth-pool", "dashboard", {}, remote],
    ["openai-oauth-pool", "setManualAccount", { accountKey: next.accountKey, enabled: true }, remote],
    ["openai-oauth-pool", "dashboard", {}, remote],
  ])
  assert.deepEqual(pool.errors, [])
  assert.deepEqual(pool.successes, ["Active account: Other"])
})
