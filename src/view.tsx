import { createMemo, createSignal, For, onCleanup, Show } from "solid-js"
import { copy, format, type Language } from "./language.ts"
import { priorityQueue } from "./priority.ts"
import type { Account, Dashboard, Priority, Schedule } from "./rpc.ts"
import { hour, localInput, nextReset, parseLocalInput, repeats, systemTimeZone } from "./schedule.ts"
import { displayLabel, maxLabelLength } from "./telemetry.ts"

const repeatOptions = Object.keys(repeats) as Schedule["repeat"][]

function duration(ms: number, language: Language) {
  const seconds = Math.max(0, Math.ceil(ms / 1000))
  const two = (v: number) => String(v).padStart(2, "0")
  const days = Math.floor(seconds / 86400)
  const prefix = days ? `${days} ${copy[language].dayUnit} ` : ""
  return `${prefix}${two(Math.floor(seconds / 3600) % 24)}:${two(Math.floor(seconds / 60) % 60)}:${two(seconds % 60)}`
}

function windowName(minutes: number | null, language: Language) {
  const text = copy[language]
  if (!minutes) return text.limit
  if (minutes === 10080) return text.week
  return minutes % 60 === 0 ? `${minutes / 60} ${text.hourUnit}` : `${minutes} ${text.minuteUnit}`
}

function state(a: Account, now: number) {
  if (a.priority === "disabled") return "disabled"
  if (a.needsAuth) return "auth"
  if (a.resetAt && a.resetAt > now) return "wait"
  return a.active ? "active" : "ready"
}

type ResumeProps = { resume: (pauseId: string) => void; resuming?: string }
export type ResumeError = "resumeChanged" | "resumeFailed"
type ScheduleProps = { saveSchedule: (key: string, schedule: Schedule | null) => Promise<boolean> }
type PriorityProps = { savePriority: (key: string, priority: Priority) => Promise<boolean> }
type ManualProps = { setManualAccount: (key: string, enabled: boolean) => void; switching?: string }
type RenameProps = { renameAccount: (credentialID: string, label: string) => Promise<boolean> }
type AccountProps = { account: Account; now: number; language: Language }

function ScheduleEditor(props: ScheduleProps & AccountProps & { serverTimeZone: string }) {
  const [editing, setEditing] = createSignal(false)
  const [date, setDate] = createSignal("")
  const [repeat, setRepeat] = createSignal<Schedule["repeat"]>("once")
  const [timeZone, setTimeZone] = createSignal(systemTimeZone)
  let original: Schedule | null = null
  const [saving, setSaving] = createSignal(false)
  const [error, setError] = createSignal<"invalidDate" | "scheduleRejected" | "scheduleFailed">()
  const text = () => copy[props.language]
  const dateFormat = () => format[props.language].date
  const next = () => {
    const schedule = props.account.schedule
    return nextReset(schedule && { ...schedule, timeZone: schedule.timeZone ?? props.serverTimeZone }, props.now)
  }
  const draft = (): Schedule => ({
    anchor: original && date() === localInput(original.anchor, timeZone())
      ? original.anchor : parseLocalInput(date(), timeZone()),
    repeat: repeat(),
    timeZone: timeZone(),
  })
  const preview = () => nextReset(draft(), props.now)
  function open() {
    original = props.account.schedule
    const zone = original ? original.timeZone ?? props.serverTimeZone : systemTimeZone
    setTimeZone(zone)
    setDate(original ? localInput(original.anchor, zone) : "")
    setRepeat(original?.repeat ?? "once")
    setError(undefined)
    setEditing(true)
  }
  async function save(schedule: Schedule | null) {
    if (saving()) return
    if (schedule && !preview()) {
      setError("invalidDate")
      return
    }
    setSaving(true)
    setError(undefined)
    try {
      if (await props.saveSchedule(props.account.accountKey, schedule)) setEditing(false)
      else setError("scheduleRejected")
    } catch {
      setError("scheduleFailed")
    } finally { setSaving(false) }
  }
  return <div class="opp-schedule">
    <Show when={editing()} fallback={
      <div class="opp-line">
        <Show when={next()} fallback={<small>{text().limitReset}</small>}>{time =>
          <div><small>{text().repeats[props.account.schedule!.repeat]}</small><strong>{dateFormat().format(time())}</strong></div>
        }</Show>
        <button type="button" onClick={open} aria-label={text().configureReset(props.account.number)}>
          {next() ? text().edit : text().configure}
        </button>
      </div>
    }>
      <form onSubmit={event => { event.preventDefault(); void save(draft()) }}>
        <label>{text().resetDate}
          <input type="datetime-local" required value={date()} onInput={e => setDate(e.currentTarget.value)} />
        </label>
        <label>{text().repeat}
          <select value={repeat()} onChange={e => setRepeat(e.currentTarget.value as Schedule["repeat"])}>
            <For each={repeatOptions}>{value => <option value={value}>{text().repeats[value]}</option>}</For>
          </select>
        </label>
        <small>{text().localTime} · {timeZone()}</small>
        <Show when={preview()}>{time => <small>{text().nextReset(dateFormat().format(time()))}</small>}</Show>
        <small>{text().providerDeadlineHint}</small>
        <Show when={error()}>{key => <p role="alert">{text()[key()]}</p>}</Show>
        <div class="opp-line">
          <button type="submit" class="opp-save" disabled={saving() || !date()}>{saving() ? text().saving : text().save}</button>
          <button type="button" disabled={saving()} onClick={() => setEditing(false)}>{text().cancel}</button>
          <Show when={props.account.schedule}>
            <button type="button" disabled={saving()} onClick={() => void save(null)}>{text().remove}</button>
          </Show>
        </div>
      </form>
    </Show>
  </div>
}

function PrioritySelector(props: PriorityProps & { account: Account; count: number; language: Language }) {
  const [saving, setSaving] = createSignal(false)
  const [failed, setFailed] = createSignal(false)
  const text = () => copy[props.language]
  const selected = () => String(props.account.priority ?? "")
  const ranks = createMemo(() => {
    const values = Array.from({ length: props.count }, (_, index) => index + 1)
    if (typeof props.account.priority === "number" && props.account.priority > props.count) values.push(props.account.priority)
    return values
  })

  async function save(select: HTMLSelectElement) {
    const value = select.value
    const priority = value === "disabled" ? value : value === "" ? null : Number(value)
    setSaving(true)
    setFailed(false)
    try {
      setFailed(!await props.savePriority(props.account.accountKey, priority))
    } catch {
      setFailed(true)
    } finally {
      select.value = selected()
      setSaving(false)
    }
  }

  return <div class="opp-priority">
    <label class="opp-line">
      <small>{text().priority}</small>
      <select aria-label={text().accountPriority(props.account.number)} value={selected()} disabled={saving()}
        onChange={event => void save(event.currentTarget)}>
        <option value="">{text().reserve}</option>
        <For each={ranks()}>{rank => <option value={String(rank)}>{text().priorityRank(rank)}</option>}</For>
        <option value="disabled">{text().disableAccount}</option>
      </select>
    </label>
    <Show when={failed()}><p role="alert">{text().priorityFailed}</p></Show>
  </div>
}

function AccountRow(props: ResumeProps & ScheduleProps & PriorityProps & ManualProps & RenameProps & AccountProps & {
  next: boolean; count: number; manual: boolean; serverTimeZone: string
}) {
  const a = () => props.account
  const status = () => state(a(), props.now)
  const text = () => copy[props.language]
  const locale = () => format[props.language]
  const [renaming, setRenaming] = createSignal(false)
  const [name, setName] = createSignal("")
  const [savingName, setSavingName] = createSignal(false)
  const [nameError, setNameError] = createSignal<"invalid" | "failed">()
  const meters = createMemo(() => a().reading?.meters.filter(m => !m.resetAt || m.resetAt > props.now) ?? [])

  function startRename() {
    setName(a().label ?? "")
    setNameError(undefined)
    setRenaming(true)
  }

  async function saveName() {
    if (savingName()) return
    const label = displayLabel(name())
    if (!label) {
      setNameError("invalid")
      return
    }
    if (label === a().label) {
      setRenaming(false)
      return
    }
    setSavingName(true)
    setNameError(undefined)
    try {
      if (await props.renameAccount(a().credentialID, label)) setRenaming(false)
      else setNameError("failed")
    } catch {
      setNameError("failed")
    } finally {
      setSavingName(false)
    }
  }

  return (
    <article data-state={status()}>
      <div class="opp-ident">
        <span class="opp-index">{String(a().number).padStart(2, "0")}</span>
        <div class="opp-name">
          <div class="opp-account-name">
            <strong>{a().label || text().account(a().number)}</strong>
            <Show when={!renaming()}>
              <button type="button" class="opp-rename" title={text().renameAccount(a().number)}
                aria-label={text().renameAccount(a().number)} onClick={startRename}>
                <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor"
                  stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                  <path d="m3 10-.7 3.7L6 13l7-7a2.1 2.1 0 0 0-3-3L3 10Zm6-6 3 3" />
                </svg>
              </button>
            </Show>
          </div>
          <small>OAuth{a().reading?.plan ? ` · ${a().reading?.plan}` : ""}
            {props.manual ? ` · ${text().manual}` : props.next ? ` · ${text().next}` :
              a().active && status() !== "active" ? ` · ${text().selected}` : ""}
          </small>
        </div>
        <span class="opp-badge">{text().status[status()]}</span>
      </div>
      <Show when={renaming()}>
        <form class="opp-rename-form" onSubmit={event => { event.preventDefault(); void saveName() }}
          onKeyDown={event => {
            if (event.key === "Escape" && !savingName()) {
              event.stopPropagation()
              setRenaming(false)
            }
          }}>
          <label>
            <small>{text().accountName}</small>
            <input type="text" value={name()} maxLength={maxLabelLength} required disabled={savingName()}
              placeholder={text().account(a().number)} onInput={event => setName(event.currentTarget.value)}
              ref={input => queueMicrotask(() => {
                if (!input.isConnected) return
                input.focus()
                input.select()
              })} />
          </label>
          <Show when={nameError()}>{error =>
            <p role="alert">{error() === "invalid" ? text().invalidName(maxLabelLength) : text().renameFailed}</p>
          }</Show>
          <div class="opp-rename-actions">
            <button type="submit" disabled={savingName() || !name().trim()}>{savingName() ? text().saving : text().save}</button>
            <button type="button" disabled={savingName()} onClick={() => setRenaming(false)}>{text().cancel}</button>
          </div>
        </form>
      </Show>
      <Show when={status() === "auth"}><p>{text().signInAgain}</p></Show>
      <Show when={status() === "wait"}>
        <div class="opp-line opp-count"><span>{text().returnIn}</span><strong>{duration(a().resetAt! - props.now, props.language)}</strong></div>
        <div class="opp-line"><small>{text().source[a().source]}</small>
          <small>{locale().date.format(a().resetAt!)}</small></div>
        <Show when={a().blockedAt}>{t => <small>{text().limitReached(locale().date.format(t()))}</small>}</Show>
        <Show when={a().pauseId}>{id =>
          <button type="button" class="opp-resume" disabled={!!props.resuming}
            aria-label={text().returnAccount(a().number)}
            title={text().returnHint}
            onClick={() => props.resume(id())}>
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true">
              <path d="M6 3 2 7l4 4M2 7h8a4 4 0 0 1 4 4v2" stroke-linecap="round" stroke-linejoin="round"/>
            </svg>
            {props.resuming === id() ? text().returning : text().returnToPool}
          </button>
        }</Show>
      </Show>
      <Show when={status() === "ready" || status() === "active"}>
        <Show when={meters().length} fallback={<small class="opp-empty">{text().quotaUnknown}</small>}>
          <For each={meters()}>{m => {
            const left = Math.round((100 - m.used) * 10) / 10
            const name = () => windowName(m.minutes, props.language)
            return <div class="opp-meter">
              <div class="opp-line"><span>{name()}</span><strong>{text().remaining(`${locale().number.format(left)}%`)}</strong></div>
              <progress max="100" value={left} aria-label={text().remainingLabel(name())} data-low={left <= 15} />
              <Show when={m.resetAt}>{t => <small>{text().resetAt(locale().date.format(t()))}</small>}</Show>
            </div>
          }}</For>
          <small>{text().openAIData} · {locale().date.format(a().reading!.observedAt)}</small>
        </Show>
      </Show>
      <Show when={status() === "ready"}>
        <button type="button" class="opp-account-action" disabled={!!props.switching}
          aria-label={text().activateAccount(a().number)} onClick={() => props.setManualAccount(a().accountKey, true)}>
          {props.switching === a().accountKey ? text().activating : text().activate}
        </button>
      </Show>
      <Show when={props.manual}>
        <div class="opp-line opp-account-action">
          <small>{text().manualHint}</small>
          <button type="button" disabled={!!props.switching} onClick={() => props.setManualAccount(a().accountKey, false)}>
            {props.switching === a().accountKey ? text().returningToAuto : text().automatic}
          </button>
        </div>
      </Show>
      <PrioritySelector account={a()} count={props.count} language={props.language} savePriority={props.savePriority} />
      <ScheduleEditor account={a()} now={props.now} language={props.language}
        serverTimeZone={props.serverTimeZone} saveSchedule={props.saveSchedule} />
    </article>
  )
}

export function PoolView(props: ResumeProps & ScheduleProps & PriorityProps & ManualProps & RenameProps & {
  data?: Dashboard
  busy: boolean
  error: boolean
  refresh: () => void
  resumeError?: ResumeError
  switchError?: boolean
  language: Language
  setLanguage: (language: Language) => void
}) {
  const [tick, setTick] = createSignal(Date.now())
  const timer = setInterval(() => setTick(Date.now()), 1000)
  onCleanup(() => clearInterval(timer))
  const now = () => Math.max(tick(), props.data?.checkedAt ?? 0)
  const text = () => copy[props.language]
  const locale = () => format[props.language]
  const accounts = () => props.data?.accounts ?? []
  const stats = createMemo(() => {
    const all = accounts()
    const active = all.findIndex(a => a.active)
    const order = active < 0 ? [] : priorityQueue(all, active)
    const next = order.find(a => state(a, now()) === "ready")
    const waiting = all.filter(a => state(a, now()) === "wait")
    const auth = all.filter(a => state(a, now()) === "auth").length
    const excluded = all.filter(a => a.priority === "disabled").length
    return { next, active, auth, excluded, waiting: waiting.length, ready: all.length - auth - waiting.length - excluded,
      firstReset: Math.min(...waiting.map(a => a.resetAt!)) }
  })
  return (
    <section class="opp-panel" lang={props.language} aria-label={text().title}>
      <header class="opp-line">
        <div><h2>{text().title}</h2><small>{props.data ? text().updated(locale().clock.format(props.data.checkedAt)) : text().connections}</small></div>
        <div class="opp-header-actions">
          <label class="opp-language">
            <span lang="en">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor"
                stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <path d="m5 8 6 6M4 14l6-6 2-3M2 5h12M7 2h1m14 20-5-10-5 10m2-4h6" />
              </svg>
              Language
            </span>
            <select value={props.language}
              onChange={event => props.setLanguage(event.currentTarget.value === "en" ? "en" : "ru")}>
              <option value="ru" lang="ru">Русский</option>
              <option value="en" lang="en">English</option>
            </select>
          </label>
          <button type="button" onClick={props.refresh} disabled={props.busy}>
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true">
              <path d="M14 2v5H9M14 7a6 6 0 1 0-1.6 5" stroke-linecap="round" stroke-linejoin="round"/>
            </svg>{props.busy ? text().loading : text().refresh}
          </button>
        </div>
      </header>
      <Show when={props.error}><p role="alert">{text().refreshFailed} {props.data ? text().staleData : text().checkConnection}</p></Show>
      <Show when={props.resumeError}>{key => <p role="alert">{text()[key()]}</p>}</Show>
      <Show when={props.switchError}><p role="alert">{text().manualFailed}</p></Show>
      <Show when={props.data}>{data => <>
        <div class="opp-summary">
          <div><strong>{stats().ready}<span> / {accounts().length}</span></strong>{text().available}</div>
          <div><strong>{stats().waiting}</strong>{text().paused}</div>
          <div><strong>{stats().auth}</strong>{text().status.auth}</div>
          <div><strong>{stats().excluded}</strong>{text().excluded}</div>
        </div>
        <Show when={accounts().length} fallback={<p>{text().noAccounts}</p>}>
          <Show when={stats().active < 0}><p>{text().noActive}</p></Show>
          <Show when={!stats().ready && stats().waiting}>
            <p>{text().earliestReturn(duration(stats().firstReset - now(), props.language))}</p>
          </Show>
          <Show when={!stats().ready && !stats().waiting && stats().excluded}><p>{text().noEligible}</p></Show>
          <div class="opp-line opp-heading"><h3>{text().accounts}</h3>
            <small>{stats().next ? text().nextAccount(stats().next!.number) : text().noQueue}</small>
          </div>
          <small class="opp-priority-hint">{text().priorityHint}</small>
          {/* Stable keys keep the form open across snapshots and account reordering. */}
          <For each={accounts().map(a => a.accountKey)}>{(key, index) =>
            <AccountRow account={accounts()[index()]} count={accounts().length} now={now()} language={props.language}
              serverTimeZone={data().timeZone}
              next={key === stats().next?.accountKey} resume={props.resume} resuming={props.resuming}
              manual={key === data().manualAccountKey} switching={props.switching} setManualAccount={props.setManualAccount}
              saveSchedule={props.saveSchedule} savePriority={props.savePriority} renameAccount={props.renameAccount} />
          }</For>
          <small>{text().availabilityHint}</small>
        </Show>
        <Show when={data().lastSwitch}>{s => <div class="opp-line opp-history">
          <span>{text().switched(s().from, s().to)}</span><small>{locale().date.format(s().at)}</small>
        </div>}</Show>
        <details>
          <summary>{text().settings}</summary>
          <dl>
            <dt>{text().mode}</dt><dd>{text().untilLimit}</dd>
            <dt>{text().selection}</dt><dd>{text().roundRobin}</dd>
            <dt>{text().scope}</dt><dd>{text().allSessions}</dd>
            <dt>{text().retry}</dt><dd>{text().retryAfter(data().retryMs)}</dd>
            <dt>{text().noDeadline}</dt><dd>{text().fallbackPause(`${data().fallbackMs / hour} ${text().hourUnit}`)}</dd>
          </dl>
          <small>{text().settingsHint}</small>
        </details>
      </>}</Show>
    </section>
  )
}
