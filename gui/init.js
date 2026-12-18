// @ts-check
const plugin = require("@opencode/plugin")
const ui = require("@opencode/ui")
const texts = require("./text")
const { accountName, accountStatus, overview, history } = require("./overview")
const rpcID = "openai-oauth-pool"

/** @typedef {import("../src/rpc.ts").Account} Account */
/** @typedef {import("../src/rpc.ts").Dashboard} Dashboard */
/** @typedef {{server: string, directory: string, sessionId: string}} Scope */

/** @param {number} ms @param {string} dayUnit */
function countdown(ms, dayUnit) {
  const seconds = Math.max(0, Math.ceil(ms / 1000))
  const days = Math.floor(seconds / 86400)
  const time = [Math.floor(seconds / 3600) % 24, Math.floor(seconds / 60) % 60, seconds % 60]
    .map(n => String(n).padStart(2, "0")).join(":")
  return days ? `${days} ${dayUnit} ${time}` : time
}

/** @param {unknown} value */
function stableVersion(value) {
  if (typeof value !== "string" || value.length > 64) return false
  const match = value.match(/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)/)
  return !!match && match[0] === value
}

module.exports = plugin.defineWindow(ctx => {
  const { Server, Sessions, Layout, Store, I18n, Dialog, Toast, System } = ctx.services
  const language = Store.Value("language", "ru")
  const text = () => language.Get() === "en" ? texts.en : texts.ru
  const changed = ctx.CreateSignal()
  /** @type {Dashboard | null} */
  let data = null
  let failed = false
  let loading = false
  let saving = false
  let picking = false
  let historyExpanded = false
  let generation = 0
  let refreshPending = false
  const guiVersion = "0.3.0"
  /** @type {{current: string, status: string, version?: string, mode?: string, reason?: string} | null} */
  let update = null
  let updateLoading = false
  let updateError = false
  let updateNext = 0
  let updateSequence = 0
  /** @type {{target: Scope, generation: number, current: string, version: string} | null} */
  let updateDialog = null

  function closeUpdateDialog() {
    updateDialog = null
    if (Dialog.IsOpen("update")) Dialog.Close()
  }

  function validUpdateDialog() {
    const item = updateDialog
    return !!item && item.generation === generation &&
      current(item.target) && Server.IsLocal() && !updateError &&
      update?.status === "available" && update.mode === "local" && !update.reason &&
      update.current === guiVersion && update.current === item.current && update.version === item.version &&
      stableVersion(item.version)
  }

  /** @param {boolean} force */
  async function checkUpdate(force) {
    const target = scope()
    if (!target || updateLoading || (!force && System.Now() < updateNext)) return
    const id = generation
    const request = ++updateSequence
    updateLoading = true
    updateError = false
    changed.Fire()
    try {
      const response = await Server.RpcAsync(rpcID, "update", force ? { force: true } : {}, options(target))
      const value = response.json?.output
      if (!response.ok || !value || typeof value !== "object" ||
          !stableVersion(value.current) ||
          !["current", "available", "unavailable"].includes(value.status) ||
          (value.version !== undefined && !stableVersion(value.version)) ||
          (value.mode !== undefined && !["local", "manual"].includes(value.mode)) ||
          (value.reason !== undefined && !["git", "asset", "unsupported"].includes(value.reason)) ||
          (value.status === "available" && !value.version)) throw new Error("Invalid update response")
      if (id !== generation || request !== updateSequence || !current(target)) return
      update = { current: value.current, status: value.status, version: value.version, mode: value.mode, reason: value.reason }
      updateError = value.status === "unavailable"
      updateNext = System.Now() + (updateError ? 60000 : 3600000)
      if (updateDialog && !validUpdateDialog()) closeUpdateDialog()
    } catch {
      if (id === generation && request === updateSequence && current(target)) {
        update = null
        updateError = true
        updateNext = System.Now() + 60000
        closeUpdateDialog()
      }
    } finally {
      if (id === generation && request === updateSequence && current(target)) {
        updateLoading = false
        changed.Fire()
      }
    }
  }

  function scope() {
    const session = Sessions.Routed()
    return session ? { server: session.serverId, directory: session.directory, sessionId: session.id } : null
  }

  /** @param {Scope} target */
  function current(target) {
    const session = scope()
    return session?.sessionId === target.sessionId && session.server === target.server && session.directory === target.directory
  }

  /** @param {Scope} target */
  function options(target) {
    return { server: target.server, directory: target.directory, timeout: 8 }
  }

  /** @param {Scope} target @returns {Promise<Dashboard>} */
  async function getDashboard(target) {
    const response = await Server.RpcAsync(rpcID, "dashboard", {}, options(target))
    if (!response.ok || !Array.isArray(response.json?.output?.accounts)) throw new Error("Dashboard unavailable")
    return response.json.output
  }

  async function refresh() {
    const target = scope()
    if (!target) return
    if (loading) {
      refreshPending = true
      return
    }
    const id = generation
    loading = true
    changed.Fire()
    try {
      const snapshot = await getDashboard(target)
      if (id !== generation || !current(target)) return
      data = snapshot
      failed = false
    } catch {
      if (id === generation && current(target)) failed = true
    } finally {
      if (id === generation) {
        loading = false
        changed.Fire()
        if (refreshPending) {
          refreshPending = false
          void refresh()
        }
      }
    }
  }

  function visible() {
    const state = Layout.PanelState("pool")
    return state === "visible" || state === "selected"
  }

  Sessions.RoutedChanged.Connect(() => {
    generation++
    data = null
    failed = false
    loading = false
    saving = false
    picking = false
    historyExpanded = false
    refreshPending = false
    updateSequence++
    update = null
    updateLoading = false
    updateError = false
    updateNext = 0
    closeUpdateDialog()
    changed.Fire()
    if (visible()) void refresh()
    if (Layout.PanelState("pool") === "visible") void checkUpdate(false)
  })
  Server.OnEvent(`rpc.${rpcID}.changed`).Connect(() => {
    if (visible()) void refresh()
  })
  Server.Connected.Connect(connected => {
    if (connected && visible()) void refresh()
  })
  const refreshTimer = setInterval(() => {
    if (visible() && !loading && !saving) void refresh()
    if (Layout.PanelState("pool") === "visible") void checkUpdate(false)
  }, 30000)
  const clockTimer = setInterval(() => {
    if (!visible() || !data) return
    const now = System.Now()
    if (now >= data.checkedAt && data.accounts.some(account =>
      account.resetAt !== null && account.resetAt > data.checkedAt && account.resetAt <= now)) {
      if (!loading && !saving && !failed) void refresh()
    }
    if (data.accounts.some(account => account.resetAt !== null || account.reading)) changed.Fire()
  }, 1000)
  ctx.Disposing.Connect(() => {
    generation++
    updateSequence++
    closeUpdateDialog()
    clearInterval(refreshTimer)
    clearInterval(clockTimer)
  })

  /** @param {Scope} target @param {() => Promise<boolean>} action */
  async function mutate(target, action) {
    const id = generation
    if (saving || !current(target)) return false
    saving = true
    changed.Fire()
    try {
      if (!await action()) throw new Error("Update rejected")
      return true
    } catch {
      if (id === generation && current(target)) Toast.Error(text().saveFailed)
      return false
    } finally {
      if (id === generation && current(target)) {
        saving = false
        await refresh()
      }
    }
  }

  /** @param {string} method @param {object} input @param {string} [result] @param {Scope | null} [target] */
  async function rpc(method, input, result = "saved", target = scope()) {
    if (!target) return false
    return mutate(target, async () => {
      const response = await Server.RpcAsync(rpcID, method, input, options(target))
      return response.ok && response.json?.output?.[result] === true
    })
  }

  /** @param {Account} account @param {string} timeZone */
  async function scheduleDialog(account, timeZone, weekly = false) {
    const target = scope()
    const id = generation
    if (!target || saving) return
    const copy = text()
    const saved = weekly ? account.weeklySchedule : account.schedule
    const savedLocal = weekly ? account.weeklyScheduleLocal : account.scheduleLocal
    const title = weekly ? copy.weeklyReset : copy.reset
    const choices = weekly ? [{ value: "weekly", label: copy.repeats.weekly }]
      : Object.entries(copy.repeats).map(([value, label]) => ({ value, label }))
    if (saved) choices.push({ value: "remove", label: copy.remove })
    const repeat = weekly && !saved ? "weekly"
      : await Dialog.SelectAsync({ title: weekly ? title : copy.scheduleRepeat, options: choices, value: saved?.repeat ?? "once" })
    if (!repeat || id !== generation || !current(target)) return
    if (repeat === "remove") {
      await rpc("setSchedule", { accountKey: account.accountKey, schedule: null, weekly }, "saved", target)
      return
    }
    const zone = saved?.timeZone ?? timeZone
    const date = await Dialog.PromptAsync({
      title, body: `${copy.scheduleHint} · ${zone}`,
      placeholder: copy.scheduleInput, initial: savedLocal?.replace("T", " "),
      confirmLabel: copy.save, cancelLabel: copy.cancel,
    })
    if (date === null || date === undefined || id !== generation || !current(target)) return
    const local = date.trim().replace(/^(\d{4}-\d{2}-\d{2})\s+/, "$1T")
    if (saved && local === savedLocal) {
      await rpc("setSchedule", { accountKey: account.accountKey, schedule: { ...saved, timeZone: zone, repeat }, weekly }, "saved", target)
    } else {
      await rpc("setLocalSchedule", { accountKey: account.accountKey, date: local, repeat, timeZone: zone, weekly }, "saved", target)
    }
  }

  /** @param {Account} account */
  async function editSubscription(account) {
    const target = scope()
    const id = generation
    if (!target || saving) return
    const copy = text()
    const until = await Dialog.PromptAsync({
      title: copy.subscriptionEdit, body: copy.subscriptionHint, placeholder: "YYYY-MM-DD",
      initial: account.subscriptionUntil ?? "", confirmLabel: copy.save, cancelLabel: copy.cancel,
    })
    if (until == null || id !== generation || !current(target)) return
    await rpc("setSubscription", { accountKey: account.accountKey, until: until.trim() }, "saved", target)
  }

  async function chooseAccount() {
    const target = scope()
    const id = generation
    if (!target || saving || picking) return
    const copy = text()
    picking = true
    try {
      const snapshot = await getDashboard(target)
      if (id !== generation || !current(target)) return
      const now = Math.max(System.Now(), snapshot.checkedAt)
      const eligible = snapshot.accounts.filter(account => {
        const state = accountStatus(account, now)
        return state === "active" || state === "ready"
      }).sort((a, b) => (typeof a.priority === "number" ? a.priority : Infinity) -
        (typeof b.priority === "number" ? b.priority : Infinity))
      if (!eligible.length) {
        Toast.Error(copy.noEligible)
        return
      }
      const key = await Dialog.SelectAsync({
        title: copy.choose, placeholder: copy.searchAccount, value: eligible.find(account => account.active)?.accountKey,
        options: eligible.map(account => ({
          value: account.accountKey, label: account.label ? `${account.label} · №${account.number}` : accountName(account, copy),
          description: `${copy[accountStatus(account, now)]} · ${account.priority === null ? copy.reserve : `${copy.priority} ${account.priority}`}`,
        })),
      })
      if (!key || id !== generation || !current(target)) return
      const account = eligible.find(account => account.accountKey === key)
      if (!account) return
      const saved = await rpc("setManualAccount", { accountKey: key, enabled: true }, "saved", target)
      if (saved && id === generation && current(target)) Toast.Success(`${copy.changedAccount}: ${accountName(account, copy)}`)
    } catch {
      if (id === generation && current(target)) Toast.Error(copy.failed)
    } finally {
      if (id === generation) picking = false
    }
  }

  /** @param {Account} account */
  async function rename(account) {
    const target = scope()
    const id = generation
    if (!target || saving) return
    const copy = text()
    const value = await Dialog.PromptAsync({
      title: copy.rename, body: copy.renameHint, initial: account.label ?? "",
      confirmLabel: copy.save, cancelLabel: copy.cancel,
    })
    if (value === null || value === undefined || id !== generation || !current(target)) return
    const label = value.trim()
    if (!label || label === account.label) return
    if (label.length > 100 || /[\u0000-\u001f\u202a-\u202e\u2066-\u2069]|sk[-_]|gh[pousr]_|github_pat_|xox[baprs]-|bearer\s|eyJ\S+\.|api[-_ ]?key|secret|token|password|authorization|credential|[A-Za-z0-9+/=_-]{40}/i.test(label)) {
      Toast.Error(copy.renameHint)
      return
    }
    await mutate(target, async () => {
      const path = `/api/credential/${Server.EncodeUri(account.credentialID)}`
      return (await Server.RequestAsync("PATCH", path, { label }, options(target))).ok
    })
  }

  /** @param {Account} account @param {Dashboard} snapshot @param {number} now */
  function card(account, snapshot, now) {
    const copy = text()
    const state = accountStatus(account, now)
    const held = snapshot.manualAccountKey === account.accountKey && state === "active"
    const eligible = state === "ready" || state === "active"
    const tone = state === "wait" ? "status-warning" : state === "active" ? "status-success" : "text-weak"
    const priorities = Array.from({ length: snapshot.accounts.length }, (_, i) => ({ value: String(i + 1), label: String(i + 1) }))
    if (typeof account.priority === "number" && account.priority > priorities.length) {
      priorities.push({ value: String(account.priority), label: String(account.priority) })
    }
    const meters = account.reading?.meters.filter(meter => !meter.resetAt || meter.resetAt > now) ?? []
    const legacyCountdown = account.legacySubscriptionCountdownAt ?? null
    const hasSubscription = account.subscriptionUntil !== null || legacyCountdown !== null
    let subscription = copy.subscription
    if (account.subscriptionUntil !== null) {
      subscription = `${copy.subscription}: ${account.subscriptionUntil}`
      if (account.subscriptionExpired) subscription += ` · ${copy.subscriptionExpired}`
    } else if (legacyCountdown !== null) {
      subscription = `${copy.previousCountdown} · ${I18n.Date(legacyCountdown, "monthDayYearTime")}`
    }
    return ui.col({ key: account.accountKey, w: "full", pad: 10, gap: 7, fill: "surface-1", radius: 8 }, [
      ui.row({ gap: 6, align: "center", wrap: true }, [
        ui.text(`${account.label ?? copy.account} · №${account.number}`, { size: 14, wrap: true, grow: 1 }),
        ui.text(copy[state], { size: 12, color: tone }),
        ui.button({ text: copy.rename, size: "small", disabled: saving, onPress: () => rename(account) }),
      ]),
      ui.text(["OAuth", account.reading?.plan, held ? copy.manual : account.active && state !== "active" ? copy.selected : null]
        .filter(Boolean).join(" · "), { size: 12, color: "text-weak", wrap: true }),
      state === "auth" && ui.text(copy.signIn, { wrap: true }),
      state === "wait" && account.resetAt !== null && ui.col({ gap: 4 }, [
        ui.text(`${copy.returns} ${countdown(account.resetAt - now, copy.day)}`, { size: 14, color: "status-warning" }),
        ui.text(`${account.weeklyPause ? `${copy.weeklyPause} · ` : ""}${copy.source[account.source]} · ${
          I18n.Date(account.resetAt, "monthDayYearTime")}`, { size: 12, wrap: true }),
        account.blockedAt && ui.text(`${copy.blocked} · ${I18n.Date(account.blockedAt, "monthDayTime")}`, { size: 12, wrap: true }),
        account.pauseId && ui.button({ text: copy.resume, size: "small", disabled: saving,
          onPress: () => rpc("resume", { pauseId: account.pauseId }, "resumed") }),
      ]),
      eligible && (meters.length
        ? ui.col({ gap: 3 }, [...meters.map(meter => {
          let window = copy.quota
          if (meter.minutes === 10080) window = copy.week
          else if (meter.minutes) window = meter.minutes % 60 === 0
            ? `${meter.minutes / 60} ${copy.hour}` : `${meter.minutes} ${copy.minute}`
          const date = meter.resetAt ? ` · ${I18n.Date(meter.resetAt, "monthDayTime")}` : ""
          return ui.text(`${window} · ${I18n.Number(Math.round((100 - meter.used) * 10) / 10)}%${date}`, { size: 12, wrap: true })
        }), account.reading && ui.text(`${copy.observed} · ${I18n.Date(account.reading.observedAt, "monthDayTime")}`,
          { size: 12, color: "text-weak", wrap: true })])
        : ui.text(copy.quotaUnknown, { size: 12, color: "text-weak" })),
      (state === "ready" || held) && ui.button({
        text: held ? copy.auto : copy.makeActive, size: "small", disabled: saving,
        onPress: () => rpc("setManualAccount", { accountKey: account.accountKey, enabled: !held }),
      }),
      ui.row({ gap: 6, wrap: true, align: "center", justify: "between" }, [
        ui.text(copy.priority, { size: 12 }),
        ui.select({ value: String(account.priority ?? "reserve"), disabled: saving,
          options: [{ value: "reserve", label: copy.reserve }, ...priorities, { value: "disabled", label: copy.exclude }],
          onChange: event => {
            if (!event.value) return
            const priority = event.value === "reserve" ? null : event.value === "disabled" ? "disabled" : Number(event.value)
            return rpc("setPriority", { accountKey: account.accountKey, priority })
          } }),
      ]),
      ui.row({ gap: 6, align: "center", wrap: true, justify: "between" }, [
        ui.text(account.schedule && account.scheduleNextAt
          ? `${copy.repeats[account.schedule.repeat]} · ${I18n.Date(account.scheduleNextAt, "monthDayTime")}` : copy.reset,
          { size: 12, wrap: true }),
        ui.button({ text: account.schedule ? copy.edit : copy.configure,
          size: "small", disabled: saving, onPress: () => scheduleDialog(account, snapshot.timeZone) }),
      ]),
      ui.row({ gap: 6, align: "center", wrap: true, justify: "between" }, [
        ui.text(account.weeklyScheduleNextAt
          ? `${copy.weeklyReset} · ${I18n.Date(account.weeklyScheduleNextAt, "monthDayTime")}` : copy.weeklyReset,
          { size: 12, wrap: true }),
        ui.button({ text: account.weeklySchedule ? copy.edit : copy.configure, label: copy.weeklyReset,
          size: "small", disabled: saving, onPress: () => scheduleDialog(account, snapshot.timeZone, true) }),
      ]),
      ui.row({ gap: 6, align: "center", wrap: true, justify: "between" }, [
        ui.text(subscription, { size: 12, wrap: true, color: account.subscriptionExpired ? "status-warning" : "text-base" }),
        ui.row({ gap: 6 }, [
          ui.button({ text: hasSubscription ? copy.edit : copy.configure, label: copy.subscriptionEdit,
            size: "small", disabled: saving, onPress: () => editSubscription(account) }),
          hasSubscription && ui.button({ text: copy.clearDate, size: "small", disabled: saving,
            onPress: () => rpc("setSubscription", { accountKey: account.accountKey, until: null }) }),
        ]),
      ]),
    ])
  }

  ctx.AddCommand({
    id: "open", title: text().open, slash: { name: "openai-pool" },
    requiresSession: true, keywords: "oauth accounts limits quota лимиты аккаунты квота",
    run: async () => {
      Layout.OpenPanel("pool")
      void checkUpdate(false)
      if (!loading) await refresh()
    },
  })
  ctx.AddDialog({
    id: "update", title: text().updateDialogTitle,
    onDismiss: () => { updateDialog = null },
    render() {
      const copy = text()
      const item = updateDialog
      if (!item || !validUpdateDialog()) return null
      const command = `node scripts/update.mjs ${item.version}`
      return ui.col({ gap: 10, pad: 12 }, [
        ui.text(copy.updateDialogTitle, { size: 17 }),
        ui.text(`${copy.updateVersions}: ${item.current} → ${item.version}`, { wrap: true }),
        ui.text(copy.updateLocal.split("VERSION").join(item.version), { wrap: true }),
        ui.text(copy.updateWindows, { wrap: true }),
        ui.text(command, { wrap: true }),
        ui.row({ gap: 6 }, [
          ui.button({ text: copy.updateCopy, onPress: () => {
            if (updateLoading || !validUpdateDialog() || updateDialog !== item) return
            try { System.CopyText(command) } catch { Toast.Error(text().updateCopyFailed) }
          } }),
          ui.button({ text: copy.cancel, onPress: closeUpdateDialog }),
        ]),
      ])
    },
  })
  ctx.AddCommand({
    id: "choose", title: text().choose, slash: { name: "openai-account" },
    requiresSession: true, keywords: "oauth account switch выбрать сменить аккаунт", run: chooseAccount,
  })
  ctx.AddPanel({
    id: "pool", title: text().title, width: 364, icon: "status",
    tabTitle: () => text().title,
    mobile: { kind: "drawer", title: text().title, icon: "status", order: 46 },
    onFocus: () => { if (!loading) void refresh(); void checkUpdate(false) },
    render(view, props) {
      return view.Memo("pool", `${props.sessionId}:${props.width}:${changed.Version()}:${language.Version()}`, () => {
        const copy = text()
        const snapshot = data
        const now = Math.max(System.Now(), snapshot?.checkedAt ?? 0)
        return ui.col({ w: "full", h: "full", pad: 12, gap: 10, scrollY: true }, [
          ui.text(copy.title, { size: 17 }),
          snapshot && ui.text(`${copy.checked} · ${I18n.Date(snapshot.checkedAt, "time")}`, { size: 12, color: "text-weak" }),
          ui.row({ gap: 6, align: "center", wrap: true }, [
            ui.text("Language", { size: 12 }),
            ui.select({ value: language.Get(), options: [{ label: "Русский", value: "ru" }, { label: "English", value: "en" }],
              onChange: event => language.Set(event.value === "en" ? "en" : "ru") }),
            ui.button({ text: copy.refresh, loading, size: "small", onPress: refresh }),
          ]),
          ui.col({ gap: 5 }, [
            ui.button({ text: copy.updateCheck, size: "small", loading: updateLoading,
              onPress: () => checkUpdate(true) }),
            updateLoading && ui.text(copy.updateChecking, { size: 12, wrap: true }),
            updateError && ui.text(copy.updateFailed, { size: 12, wrap: true }),
            !updateLoading && !updateError && update?.status === "current" && ui.text(copy.updateCurrent, { size: 12, wrap: true }),
            !updateLoading && !updateError && update?.status === "available" && update.version && ui.col({ gap: 5 }, [
              ui.text(`${copy.updateAvailable}: ${update.current} → ${update.version}`, { size: 12, wrap: true }),
              ui.text(update.current !== guiVersion || !Server.IsLocal() ? copy.updateMismatch :
                update.mode === "local" && !update.reason ? copy.updateLocalHint : copy.updateManual, { size: 12, wrap: true }),
              ui.button({ text: copy.updateOpen, size: "small", onPress: () => {
                if (!updateLoading && update?.status === "available" && update.version && stableVersion(update.version))
                  System.OpenExternal(`https://github.com/128x128/openai-oauth-pool/releases/tag/v${update.version}`)
              } }),
              update.mode === "local" && !update.reason && update.current === guiVersion && Server.IsLocal() &&
                ui.button({ text: copy.updateInstructions, size: "small", onPress: () => {
                  const target = scope()
                  if (!target || updateLoading || updateError || update?.status !== "available" ||
                      update.mode !== "local" || update.reason || update.current !== guiVersion ||
                      !update.version || !Server.IsLocal()) return
                  updateDialog = { target, generation, current: update.current, version: update.version }
                  if (validUpdateDialog()) Dialog.Open("update")
                } }),
            ]),
          ]),
          failed && ui.text(copy.failed, { color: "status-danger", wrap: true }),
          !snapshot && loading && ui.text(copy.loading, { wrap: true }),
          snapshot && !snapshot.accounts.length && ui.text(copy.empty, { wrap: true }),
          snapshot && snapshot.accounts.length > 0 && overview(snapshot, now, copy, I18n),
          snapshot && history(snapshot, copy, I18n, historyExpanded, () => {
            historyExpanded = !historyExpanded
            changed.Fire()
          }),
          ...(snapshot?.accounts.map(account => card(account, snapshot, now)) ?? []),
          snapshot && ui.col({ gap: 4 }, [
            ui.divider(), ui.text(copy.settings, { size: 13 }),
            ui.text(`${copy.fallback}: ${snapshot.fallbackMs / 3600000} ${copy.hour} · ${copy.retry}: ${snapshot.retryMs} ms`, { size: 12, wrap: true }),
            ui.text(copy.settingsHint, { size: 12, color: "text-weak", wrap: true }),
          ]),
        ])
      })
    },
  })
})
