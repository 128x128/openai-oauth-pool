// @ts-check
const ui = require("@opencode/ui")

/** @typedef {import("../src/rpc.ts").Account} Account */
/** @typedef {import("../src/rpc.ts").Dashboard} Dashboard */
/** @typedef {typeof import("./text").en} Copy */

/** @param {Account} account @param {Copy} copy */
function accountName(account, copy) {
  return account.label ?? `${copy.account} №${account.number}`
}

/** @param {Account} account @param {number} now */
function accountStatus(account, now) {
  if (account.priority === "disabled") return "disabled"
  if (account.needsAuth) return "auth"
  if (account.resetAt !== null && account.resetAt > now) return "wait"
  return account.active ? "active" : "ready"
}

/** @param {Dashboard} snapshot @param {number} now @param {Copy} copy @param {I18nService} i18n */
function overview(snapshot, now, copy, i18n) {
  const { accounts, selection } = snapshot
  const byKey = new Map(accounts.map(account => [account.accountKey, account]))
  const next = selection.nextRequest && byKey.get(selection.nextRequest)
  const standby = selection.nextOnLimit && byKey.get(selection.nextOnLimit)
  const current = accounts.find(account => account.active)
  const states = accounts.map(account => accountStatus(account, now))
  const available = states.filter(state => state === "ready" || state === "active").length
  const unavailable = (/** @type {const} */ (["wait", "auth", "disabled"])).map(state =>
    `${copy[state]}: ${states.filter(value => value === state).length}`)
  return ui.col({ gap: 5, w: "full", pad: 10, fill: "surface-1", radius: 8 }, [
    ui.text(copy.why, { size: 14, wrap: true }),
    ui.text(`${copy.available}: ${available} / ${accounts.length} · ${unavailable.join(" · ")}`,
      { size: 12, color: "text-weak", wrap: true }),
    ui.text(current ? `${accountName(current, copy)}: ${copy.selection[selection.reason]}` : copy.noActive, { wrap: true }),
    ui.text(`${copy.nextRequest}: ${next ? accountName(next, copy) : copy.noEligible}`, { wrap: true }),
    standby && ui.text(`${copy.nextOnLimit}: ${accountName(standby, copy)}`, { size: 12, wrap: true }),
    selection.higherPriority.length > 0 && ui.text(copy.higherPriority, { size: 12, color: "text-weak" }),
    ...selection.higherPriority.flatMap(key => {
      const account = byKey.get(key)
      if (!account) return []
      const state = accountStatus(account, now)
      const availability = state === "wait" && account.resetAt !== null
        ? `${copy.wait} · ${copy.returnsAt} ${i18n.Date(account.resetAt, "monthDayTime")}`
        : copy[state]
      return [ui.text(`${accountName(account, copy)} · ${copy.priority} ${account.priority} · ${availability}`,
        { size: 12, wrap: true })]
    }),
  ])
}

/** @param {Dashboard} snapshot @param {Copy} copy @param {I18nService} i18n
 * @param {boolean} expanded @param {() => void} toggle */
function history(snapshot, copy, i18n, expanded, toggle) {
  const { accounts, history } = snapshot
  const names = new Map(accounts.map(account => [account.accountKey, accountName(account, copy)]))
  const events = expanded ? history : history.slice(0, 3)
  return ui.col({ w: "full", pad: 10, gap: 5, fill: "surface-1", radius: 8 }, [
    ui.row({ gap: 6, wrap: true, justify: "between", align: "center" }, [
      ui.text(copy.history, { size: 14, wrap: true }),
      history.length > 3 && ui.button({
        text: expanded ? copy.hideHistory : `${copy.showHistory} (${history.length})`, size: "small", onPress: toggle,
      }),
    ]),
    !events.length && ui.text(copy.emptyHistory, { size: 12, color: "text-weak", wrap: true }),
    ...events.map(event => {
      const from = event.from === null ? copy.previousConnection : names.get(event.from) ?? copy.removedAccount
      const to = names.get(event.to) ?? copy.removedAccount
      return ui.text(`${i18n.Date(event.at, "monthDayTime")} · ${from} → ${to} · ${copy.switchReason[event.reason]}`,
        { size: 12, wrap: true })
    }),
  ])
}

module.exports = { accountName, accountStatus, overview, history }
