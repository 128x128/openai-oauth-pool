import { Command, Panel, Plugin, Store, Style, type PanelTab, type MountedSession } from "@opencode/plugin/gui"
import { Schema } from "effect"
import { createEffect, createSignal, onCleanup } from "solid-js"
import { copy, type Language } from "./language.ts"
import { PoolRpc, type Dashboard, type Priority, type Schedule } from "./rpc.ts"
import { PoolView, type ResumeError } from "./view.tsx"
import css from "./panel.css?inline"

function PoolPanel(props: { session: MountedSession; language: Language; setLanguage: (language: Language) => void }) {
  const [data, setData] = createSignal<Dashboard>()
  const [busy, setBusy] = createSignal(false)
  const [error, setError] = createSignal(false)
  const [resuming, setResuming] = createSignal<string>()
  const [resumeError, setResumeError] = createSignal<ResumeError>()
  const [switching, setSwitching] = createSignal<string>()
  const [switchError, setSwitchError] = createSignal(false)
  let reload = () => {}
  let resume: (pauseId: string) => void = () => {}
  let saveSchedule: (accountKey: string, schedule: Schedule | null) => Promise<boolean> = async () => false
  let savePriority: (accountKey: string, priority: Priority) => Promise<boolean> = async () => false
  let renameAccount: (credentialID: string, label: string) => Promise<boolean> = async () => false
  let setManualAccount: (accountKey: string, enabled: boolean) => void = () => {}

  createEffect(() => {
    const client = props.session.server.client
    const session = props.session.key
    setData(undefined)
    setError(false)
    setResuming(undefined)
    setResumeError(undefined)
    setSwitching(undefined)
    setSwitchError(false)
    let disposed = false
    let pending: AbortController | undefined
    let action: AbortController | undefined
    const lifetime = new AbortController()
    let off: (() => void) | undefined
    let debounce: ReturnType<typeof setTimeout>
    const current = () => !disposed && props.session.key === session && client === props.session.server.client
    const refresh = async () => {
      if (!current()) return
      pending?.abort()
      const request = pending = new AbortController()
      const timeout = setTimeout(() => request.abort(), 8000)
      setBusy(true)
      try {
        const snapshot = await client.rpc(PoolRpc).dashboard({}, { signal: request.signal })
        if (current() && pending === request) {
          setData(snapshot)
          setError(false)
        }
      } catch {
        if (current() && pending === request) setError(true)
      } finally {
        clearTimeout(timeout)
        if (current() && pending === request) {
          pending = undefined
          setBusy(false)
        }
      }
    }
    reload = () => {
      setResumeError(undefined)
      setSwitchError(false)
      void refresh()
    }
    saveSchedule = async (accountKey, schedule) => {
      if (!current()) return false
      const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(8000)])
      const result = await client.rpc(PoolRpc).setSchedule({ accountKey, schedule }, { signal })
      if (current()) await refresh()
      return current() && result.saved
    }
    savePriority = async (accountKey, priority) => {
      if (!current()) return false
      const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(8000)])
      const result = await client.rpc(PoolRpc).setPriority({ accountKey, priority }, { signal })
      if (current()) await refresh()
      return current() && result.saved
    }
    renameAccount = async (credentialID, label) => {
      if (!current()) return false
      const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(8000)])
      await client.credential.update({ credentialID, label }, { signal })
      if (current()) await refresh()
      return current()
    }
    setManualAccount = async (accountKey, enabled) => {
      if (!current() || switching()) return
      setSwitching(accountKey)
      setSwitchError(false)
      const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(8000)])
      try {
        const result = await client.rpc(PoolRpc).setManualAccount({ accountKey, enabled }, { signal })
        if (current()) setSwitchError(!result.saved)
      } catch {
        if (current()) setSwitchError(true)
      } finally {
        if (current()) {
          await refresh()
          if (current()) setSwitching(undefined)
        }
      }
    }
    resume = async pauseId => {
      if (action || !current()) return
      action = new AbortController()
      const timeout = setTimeout(() => action?.abort(), 8000)
      setResuming(pauseId)
      setResumeError(undefined)
      try {
        const result = await client.rpc(PoolRpc).resume({ pauseId }, { signal: action.signal })
        if (current() && !result.resumed) setResumeError("resumeChanged")
      } catch {
        if (current()) setResumeError("resumeFailed")
      } finally {
        clearTimeout(timeout)
        if (current()) {
          await refresh()
          if (current()) setResuming(undefined)
        }
        action = undefined
      }
    }
    try {
      off = client.rpc(PoolRpc).events.on("changed", () => {
        clearTimeout(debounce)
        debounce = setTimeout(refresh, 200)
      })
    } catch { /* Timed refresh also handles reconnects. */ }
    void refresh()
    const timer = setInterval(() => { if (!pending) void refresh() }, 30_000)
    onCleanup(() => {
      disposed = true
      lifetime.abort()
      pending?.abort()
      action?.abort()
      clearTimeout(debounce)
      clearInterval(timer)
      off?.()
    })
  })

  return <PoolView data={data()} busy={busy()} error={error()} refresh={() => reload()}
    resume={id => resume(id)} resuming={resuming()} resumeError={resumeError()}
    saveSchedule={(key, schedule) => saveSchedule(key, schedule)}
    savePriority={(key, priority) => savePriority(key, priority)}
    renameAccount={(id, label) => renameAccount(id, label)}
    setManualAccount={(key, enabled) => setManualAccount(key, enabled)}
    switching={switching()} switchError={switchError()}
    language={props.language} setLanguage={props.setLanguage} />
}

export default Plugin.define({
  stores: {
    preferences: Store.global(Schema.Struct({ language: Schema.Literals(["ru", "en"]) }), { language: "ru" }),
  },
  setup(ctx) {
    const preferences = ctx.stores.preferences
    const language = () => preferences.value.language
    const setLanguage = (language: Language) => preferences.set({ language })
    const tab: PanelTab = { id: "pool", get title() { return copy[language()].title }, pinned: true, closable: false, tabbable: true }
    ctx.add(Style, css)
    ctx.add(Panel, {
      id: tab.id, region: "side", width: 364,
      mobile: { get title() { return tab.title }, kind: "menu", order: 46, icon: "status" },
      list: () => [tab],
      render: props => <PoolPanel session={props.session} language={language()} setLanguage={setLanguage} />,
    })
    ctx.add(Command, (): Command => ({
      id: "open", title: copy[language()].openCommand, section: "session",
      keywords: "oauth accounts limits quota лимиты аккаунты квота",
      slash: { name: "openai-pool" },
      enabled: !!ctx.sessions.current(),
      run: () => {
        const session = ctx.sessions.current()
        if (session) ctx.layout.open(`${ctx.id}:${tab.id}`, session)
      },
    }))
  },
})
