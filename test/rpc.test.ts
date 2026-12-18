import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import test, { type TestContext } from "node:test"
import type { Plugin } from "@opencode/plugin"
import type { RpcHandlers } from "@opencode/plugin/promise/rpc"
import type { Rpc } from "@opencode/plugin/rpc"
import plugin from "../src/index.ts"
import { PoolRpc } from "../src/rpc.ts"

globalThis.fetch = async () => new Response(null, { status: 404 })

const credential = {
  type: "credential", method: "oauth", id: "fake-credential", label: "Fixture account", accessToken: "fake-token",
}
const resetAt = Date.now() + 86_400_000
const pauseId = "fixture-pause"
type StatusTool = () => Promise<{ content: string }>

async function fixture(t: TestContext) {
  const storage = new Map<string, unknown>()
  const changes: unknown[] = []
  const storageError = new Error("fixture storage unavailable")
  let fail: "get" | "set" | "remove" | undefined
  let handlers: RpcHandlers<typeof PoolRpc> | undefined
  let status: StatusTool | undefined
  const cleanup = await plugin.setup({
    integration: {
      get: async () => ({ data: { connections: [credential] } }),
      connection: { active: async () => credential },
    },
    storage: {
      get: async (key: string) => {
        if (fail === "get") throw storageError
        return storage.get(key)
      },
      set: async (key: string, value: unknown) => {
        if (fail === "set") throw storageError
        storage.set(key, value)
      },
      remove: async (key: string) => {
        if (fail === "remove") throw storageError
        storage.delete(key)
      },
    },
    session: { hook: async () => {} },
    event: { subscribe: async function* () {} },
    tool: {
      transform: async (edit: (editor: { add(tool: { name: string; execute: StatusTool }): void }) => void) => {
        edit({ add(tool) { if (tool.name === "openai_pool_status") status = tool.execute } })
      },
    },
    rpc: {
      register: async (definition: typeof PoolRpc, implementation: RpcHandlers<typeof PoolRpc>) => {
        assert.equal(definition, PoolRpc)
        assert.equal(definition.id, "openai-oauth-pool")
        handlers = implementation
        return { events: { emit: async (...args: unknown[]) => { changes.push(args) } }, dispose: async () => {} }
      },
    },
  } as unknown as Plugin.Context)
  t.after(() => cleanup?.())
  assert.ok(handlers)
  assert.ok(status)
  const registered = handlers
  const context = {
    signal: new AbortController().signal,
    error: () => { throw new Error("Unexpected typed RPC error") },
  }

  // Only the transport is fake: validate and invoke the handlers supplied to register.
  type Methods = typeof PoolRpc.methods
  function call<Name extends keyof Methods>(name: Name, input: unknown): Promise<Rpc.Output<Methods[Name]["output"]>>
  async function call(name: keyof Methods, input: unknown) {
    const method = PoolRpc.methods[name]
    const request = await method.input["~standard"].validate(input)
    if (request.issues) throw new Error(`Invalid RPC input: ${name}`)
    const response = await Reflect.apply(registered[name], undefined, [request.value, context])
    const result = await method.output["~standard"].validate(response)
    assert.equal(result.issues, undefined, `Invalid RPC output: ${name}`)
    return result.value
  }

  return {
    call, status, changes, storageError,
    failStorage: (operation?: typeof fail) => { fail = operation },
    pause: () => storage.set(`cooldown/${credential.id}`, { until: resetAt, source: "provider", pauseId }),
  }
}

test("registered RPC methods accept Standard Schema inputs and return valid outputs", async t => {
  const { call, changes, pause } = await fixture(t)
  const { version } = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"))
  assert.deepEqual(await call("update", {}), { current: version, status: "unavailable" })
  await assert.rejects(call("update", { force: "yes" }), /Invalid RPC input/)
  const { accounts: [{ accountKey }] } = await call("dashboard", {})
  const schedule = { anchor: resetAt, repeat: "weekly", timeZone: "UTC" }
  assert.deepEqual(await call("setSchedule", { accountKey, schedule, weekly: true }), { saved: true })
  assert.deepEqual(await call("setLocalSchedule", { accountKey, date: "1h", repeat: "once", timeZone: "UTC" }), { saved: true })
  assert.deepEqual(await call("setPriority", { accountKey, priority: 1 }), { saved: true })
  assert.deepEqual(await call("setSubscription", { accountKey, until: "2099-01-02" }), { saved: true })
  assert.deepEqual(await call("setManualAccount", { accountKey, enabled: true }), { saved: true })
  const dashboard = await call("dashboard", {})
  assert.equal(dashboard.manualAccountKey, accountKey)
  assert.equal(dashboard.accounts[0].schedule?.repeat, "once")
  assert.deepEqual(dashboard.accounts[0].weeklySchedule, schedule)
  assert.equal(dashboard.accounts[0].priority, 1)
  assert.equal(dashboard.accounts[0].subscriptionUntil, "2099-01-02")

  pause()
  assert.equal((await call("dashboard", {})).accounts[0].pauseId, pauseId)
  assert.deepEqual(await call("resume", { pauseId }), { resumed: true })
  assert.equal((await call("dashboard", {})).accounts[0].resetAt, null)
  assert.deepEqual(changes, Array(6).fill(["changed", {}]))
})

test("RPC schemas reject wrong shapes while domain refusals return false", async t => {
  const { call, changes } = await fixture(t)
  const dashboard = await call("dashboard", {})
  const [account] = dashboard.accounts
  await assert.rejects(call("setManualAccount", { accountKey: account.accountKey, enabled: "true" }), /Invalid RPC input/)
  const malformed = { ...dashboard, accounts: [{ ...account, active: "true" }] }
  assert.ok((await PoolRpc.methods.dashboard.output["~standard"].validate(malformed)).issues?.length)
  assert.deepEqual(await call("setManualAccount", { accountKey: "unknown", enabled: true }), { saved: false })
  assert.deepEqual(await call("resume", { pauseId: "unknown" }), { resumed: false })
  assert.deepEqual(changes, [])
})

test("storage errors reject RPC calls without blocking subsequent calls", async t => {
  const { call, changes, failStorage, pause, storageError } = await fixture(t)
  failStorage("get")
  await assert.rejects(call("dashboard", {}), error => error === storageError)
  failStorage()
  const { accounts: [{ accountKey }] } = await call("dashboard", {})
  const priority = { accountKey, priority: 1 }
  failStorage("set")
  await assert.rejects(call("setPriority", priority), error => error === storageError)
  pause()
  failStorage("remove")
  await assert.rejects(call("resume", { pauseId }), error => error === storageError)
  assert.deepEqual(changes, [])
  failStorage()
  const { accounts: [account] } = await call("dashboard", {})
  assert.equal(account.priority, null)
  assert.equal(account.pauseId, pauseId)
  assert.deepEqual(await call("setPriority", priority), { saved: true })
  assert.deepEqual(await call("resume", { pauseId }), { resumed: true })
})

test("registered status tool exposes only the public status fields", async t => {
  const { call, status, pause } = await fixture(t)
  pause()
  const { accounts: [account] } = await call("dashboard", {})
  assert.equal(account.label, credential.label)
  assert.equal(account.credentialID, credential.id)
  assert.equal(account.pauseId, pauseId)
  const { content, ...extra } = await status()
  assert.deepEqual(extra, {})
  assert.deepEqual(JSON.parse(content), [{
    number: 1, active: true, manual: false, priority: null,
    state: "cooldown", resetAt: new Date(resetAt).toISOString(),
  }])
})
