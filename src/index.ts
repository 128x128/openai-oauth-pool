import { Plugin } from "@opencode/plugin"
import { createPool } from "./pool.ts"
import { quotaDeadline, retryMs } from "./quota.ts"
import { PoolRpc } from "./rpc.ts"
import { parseReading } from "./telemetry.ts"
import { checkUpdate, queueUpdateCheck } from "./update.ts"

const openai = { providerID: "openai" }
type Dispatch = { id: string; time: number; kind: "primary" | "compaction"; model: string; sent: boolean }

export default Plugin.define({
  id: "openai-oauth-pool",
  async setup(ctx) {
    const controller = new AbortController()
    const changed = () => { void registration.events.emit("changed", {}).catch(() => {}) }
    const pool = createPool(ctx, controller.signal, Date.now, changed)
    queueUpdateCheck()
    const registration = await ctx.rpc.register(PoolRpc, {
      dashboard: () => pool.dashboard(),
      update: ({ force }) => checkUpdate(force),
      setSchedule: ({ accountKey, schedule, weekly }) => pool.setSchedule(accountKey, schedule, weekly),
      setLocalSchedule: input => pool.setLocalSchedule(input),
      setPriority: ({ accountKey, priority }) => pool.setPriority(accountKey, priority),
      setSubscription: ({ accountKey, until }) => pool.setSubscription(accountKey, until),
      setManualAccount: ({ accountKey, enabled }) => pool.setManualAccount(accountKey, enabled),
      resume: ({ pauseId }) => pool.resume(pauseId),
    })
    const requests = new Map<string, Dispatch>()
    const warn = () => console.warn("[openai-oauth-pool] Could not inspect or switch the OpenAI connection.")

    // This runs before OpenCode resolves the account's model and transport.
    await ctx.session.hook("experimental.model.resolve", async event => {
      const tracksQuota = event.kind === "primary" || event.kind === "compaction"
      if (tracksQuota) requests.delete(event.sessionID)
      if (event.model.providerID !== "openai") return
      let id: Awaited<ReturnType<typeof pool.prepare>>
      try {
        id = await pool.prepare()
      } catch {
        warn()
        throw new Error("OpenAI Pool: could not check account availability. Try again or check /openai-pool.")
      }
      if (id === null) {
        throw new Error("OpenAI Pool: no eligible account. Check priorities, sign-in or cooldown in /openai-pool.")
      }
      if (id && (event.kind === "primary" || event.kind === "compaction")) requests.set(event.sessionID, {
        id, kind: event.kind, model: event.model.id, time: Date.now(), sent: false,
      })
    })

    // Don't blame a newly selected account for a request prepared on its predecessor.
    await ctx.session.hook("model.request", async event => {
      if (event.kind !== "primary" && event.kind !== "compaction") return
      const request = requests.get(event.sessionID)
      if (!request) return
      request.sent = false
      if (event.model.providerID !== "openai" || request.kind !== event.kind || request.model !== event.model.id) return
      try {
        request.sent = await pool.active() === request.id
      } catch { warn() }
    })

    await ctx.session.hook("experimental.ws.receive", event => {
      const request = requests.get(event.sessionID)
      if (!request?.sent || event.kind !== request.kind || event.model.id !== request.model) return
      const reading = parseReading(event.frame, Date.now())
      if (reading) pool.observe(request.id, reading)
    }, openai)

    await ctx.session.hook("retry", async event => {
      const request = requests.get(event.sessionID)
      if (!request?.sent || request.model !== event.model.id) return
      const reset = quotaDeadline(event.error, Date.now())
      if (!reset) return
      requests.delete(event.sessionID)
      event.decision = { retry: false }
      try {
        const next = await pool.exhaust(request.id, reset.time, reset.source, reset.weekly)
        // Let OpenCode rebuild a primary request. Compaction may reuse stale auth.
        event.decision = next && request.kind === "primary"
          ? { retry: true, delay: retryMs }
          : { retry: false }
      } catch { warn() }
    }, openai)

    // A terminal failure at the host retry ceiling can skip the retry hook.
    const events = (async () => {
      for await (const event of ctx.event.subscribe({
        types: ["session.execution.failed", "session.execution.succeeded", "session.execution.interrupted", "session.deleted",
          "credential.switched", "credential.updated", "integration.updated"],
        signal: controller.signal,
      })) {
        if (event.type === "integration.updated" || event.type === "credential.switched" || event.type === "credential.updated") {
          if (event.type === "integration.updated" || event.data.integrationID === "openai") changed()
          continue
        }
        const request = requests.get(event.data.sessionID)
        if (!request || event.created < request.time) continue
        requests.delete(event.data.sessionID)
        if (!request.sent || event.type !== "session.execution.failed") continue
        const reset = quotaDeadline(event.data.error, Date.now())
        if (reset) await pool.exhaust(request.id, reset.time, reset.source, reset.weekly).catch(warn)
      }
    })().catch(() => { if (!controller.signal.aborted) warn() })

    await ctx.tool.transform(editor => {
      editor.add({
        name: "openai_pool_status",
        description: "Show saved OpenAI OAuth accounts' availability and cooldown deadlines (UTC), without contacting OpenAI.",
        input: { type: "object", properties: {}, additionalProperties: false },
        options: { codemode: true },
        execute: async () => ({ content: JSON.stringify(await pool.status()) }),
      })
    })
    return async () => {
      controller.abort()
      requests.clear()
      await events
      await registration.dispose()
    }
  },
})
