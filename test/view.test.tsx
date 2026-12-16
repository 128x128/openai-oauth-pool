import { cleanup, fireEvent, render, screen } from "@solidjs/testing-library"
import { createSignal } from "solid-js"
import { afterEach, expect, test, vi } from "vitest"
import type { Language } from "../src/language.ts"
import type { Account, Dashboard } from "../src/rpc.ts"
import { PoolView } from "../src/view.tsx"
import { localInput, systemTimeZone } from "../src/schedule.ts"

afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

const now = Date.UTC(2026, 11, 16, 15)
const account: Account = {
  accountKey: "a", credentialID: "credential-a", schedule: null, priority: null, number: 1, active: true, needsAuth: false, label: "Рабочий",
  resetAt: null, blockedAt: null, pauseId: null, source: "unknown", reading: null,
}
const sample: Dashboard = {
  checkedAt: now, timeZone: systemTimeZone, fallbackMs: 3600000, retryMs: 500, lastSwitch: null, manualAccountKey: null,
  accounts: [
    { ...account, reading: { observedAt: now, plan: "plus", meters: [{ used: 28, minutes: 300, resetAt: now + 3000 }] } },
    { ...account, accountKey: "b", credentialID: "credential-b", active: false, number: 2, label: "Личный", pauseId: "pause-2", resetAt: now + 2000, blockedAt: now - 3598000, source: "fallback" },
    { ...account, accountKey: "c", credentialID: "credential-c", active: false, number: 3, label: null },
    { ...account, accountKey: "d", credentialID: "credential-d", active: false, number: 4, label: "Другой", needsAuth: true },
  ],
}
const russian = { language: "ru", setLanguage: () => {}, setManualAccount: vi.fn(), renameAccount: vi.fn() } as const
const savePriority = vi.fn()

test("language switch translates an open schedule editor without losing the draft", () => {
  vi.useFakeTimers()
  vi.setSystemTime(now)
  const [language, setLanguage] = createSignal<Language>("ru")
  render(() => <PoolView data={sample} busy={false} error={false} refresh={vi.fn()} resume={vi.fn()}
    saveSchedule={vi.fn()} savePriority={savePriority} setManualAccount={vi.fn()} renameAccount={vi.fn()}
    language={language()} setLanguage={setLanguage} resumeError="resumeChanged" />)

  fireEvent.click(screen.getByRole("button", { name: "Настроить сброс для аккаунта №2" }))
  const date = localInput(now + 7200000)
  fireEvent.input(screen.getByLabelText("Дата и время сброса"), { target: { value: date } })
  expect(screen.getByText("Language")).toBeTruthy()
  fireEvent.change(screen.getByRole("combobox", { name: "Language" }), { target: { value: "en" } })

  expect(screen.getByRole("region", { name: "OpenAI Pool" }).getAttribute("lang")).toBe("en")
  expect(screen.getByRole("button", { name: "Return account #2 to the pool" })).toBeTruthy()
  expect(screen.getByText("72% remaining")).toBeTruthy()
  expect(screen.getByRole("alert").textContent).toContain("The account status has changed.")
  expect((screen.getByLabelText("Reset date and time") as HTMLInputElement).value).toBe(date)
  expect(screen.getByText("Every 5 hours")).toBeTruthy()
  expect(screen.getByRole("combobox", { name: "Priority for account #2" })).toBeTruthy()
  expect(screen.getByRole("button", { name: "Make account #3 active" })).toBeTruthy()
  expect(screen.getByRole("button", { name: "Rename account #2" })).toBeTruthy()

  fireEvent.change(screen.getByRole("combobox", { name: "Language" }), { target: { value: "ru" } })
  expect(screen.getByRole("heading", { name: "Пул OpenAI" })).toBeTruthy()
  expect((screen.getByLabelText("Дата и время сброса") as HTMLInputElement).value).toBe(date)
})

test("renaming a paused account uses its credential ID and edits only its label", async () => {
  vi.useFakeTimers()
  vi.setSystemTime(now)
  const [data, setData] = createSignal(sample)
  const rename = vi.fn(async (id: string, label: string) => {
    setData(d => ({ ...d, accounts: d.accounts.map(a => a.credentialID === id ? { ...a, label } : a) }))
    return true
  })
  render(() => <PoolView {...russian} data={data()} busy={false} error={false} refresh={vi.fn()} resume={vi.fn()}
    saveSchedule={vi.fn()} savePriority={savePriority} renameAccount={rename} />)

  const edit = () => fireEvent.click(screen.getByRole("button", { name: "Переименовать аккаунт №2" }))
  edit()
  const input = screen.getByRole("textbox", { name: "Название аккаунта" }) as HTMLInputElement
  expect(input.value).toBe("Личный")
  fireEvent.input(input, { target: { value: "  Тестовый аккаунт  " } })
  fireEvent.click(screen.getByRole("button", { name: "Сохранить" }))
  await Promise.resolve()
  expect(rename).toHaveBeenCalledExactlyOnceWith("credential-b", "Тестовый аккаунт")
  expect(screen.getByText("Тестовый аккаунт")).toBeTruthy()
  expect(screen.getByRole("button", { name: "Вернуть в пул аккаунт №2" })).toBeTruthy()
  expect(screen.queryByRole("textbox", { name: "Название аккаунта" })).toBeNull()

  edit()
  fireEvent.input(screen.getByRole("textbox", { name: "Название аккаунта" }), { target: { value: "Не сохранять" } })
  fireEvent.click(screen.getByRole("button", { name: "Отмена" }))
  expect(screen.getByText("Тестовый аккаунт")).toBeTruthy()
  expect(rename).toHaveBeenCalledOnce()
})

test("available accounts can be selected manually and returned to automatic selection", () => {
  vi.useFakeTimers()
  vi.setSystemTime(now)
  const [data, setData] = createSignal(sample)
  const [switching, setSwitching] = createSignal<string>()
  const select = vi.fn((key: string) => setSwitching(key))
  render(() => <PoolView {...russian} data={data()} busy={false} error={false} refresh={vi.fn()} resume={vi.fn()}
    saveSchedule={vi.fn()} savePriority={savePriority} setManualAccount={select} switching={switching()} />)

  const button = screen.getByRole("button", { name: "Сделать активным аккаунт №3" })
  expect(screen.getAllByRole("button", { name: /Сделать активным аккаунт/ })).toHaveLength(1)
  fireEvent.click(button)
  expect(select).toHaveBeenLastCalledWith("c", true)
  expect(button.hasAttribute("disabled")).toBe(true)

  setData({
    ...sample, manualAccountKey: "c", accounts: sample.accounts.map(a => ({ ...a, active: a.accountKey === "c" })),
  })
  setSwitching(undefined)
  expect(screen.getByText(/Выбран вручную/)).toBeTruthy()
  fireEvent.click(screen.getByRole("button", { name: "Вернуть авто" }))
  expect(select).toHaveBeenLastCalledWith("c", false)
  setData(value => ({ ...value, manualAccountKey: null }))
  expect(screen.queryByRole("button", { name: "Вернуть авто" })).toBeNull()
})

test("saving a priority and then excluding an account updates the same queue", async () => {
  vi.useFakeTimers()
  vi.setSystemTime(now + 2100)
  const [data, setData] = createSignal(sample)
  const save = vi.fn(async (key: string, priority: Account["priority"]) => {
    setData(d => ({ ...d, accounts: d.accounts.map(a => a.accountKey === key ? { ...a, priority } : a) }))
    return true
  })
  render(() => <PoolView {...russian} data={data()} busy={false} error={false} refresh={vi.fn()}
    resume={vi.fn()} saveSchedule={vi.fn()} savePriority={save} />)

  const select = screen.getByRole("combobox", { name: "Приоритет аккаунта №3" }) as HTMLSelectElement
  expect(screen.getByText("Следующий: №2")).toBeTruthy()
  fireEvent.change(select, { target: { value: "1" } })
  await Promise.resolve()
  expect(save).toHaveBeenLastCalledWith("c", 1)
  expect(select.value).toBe("1")
  expect(screen.getByText("Следующий: №3")).toBeTruthy()

  fireEvent.change(select, { target: { value: "disabled" } })
  await Promise.resolve()
  expect(save).toHaveBeenLastCalledWith("c", "disabled")
  expect(select.value).toBe("disabled")
  expect(screen.getByText("Исключён")).toBeTruthy()
  expect(screen.getByText("Следующий: №2")).toBeTruthy()
})

test("schedule draft stays with its account during refresh and can be saved and removed", async () => {
  vi.useFakeTimers()
  vi.setSystemTime(now)
  const [data, setData] = createSignal(sample)
  const save = vi.fn(async (key: string, schedule: Account["schedule"]) => {
    setData(d => ({ ...d, accounts: d.accounts.map(a => a.accountKey === key ? { ...a, schedule } : a) }))
    return true
  })
  render(() => <PoolView {...russian} data={data()} busy={false} error={false} refresh={vi.fn()} resume={vi.fn()} saveSchedule={save} savePriority={savePriority} />)
  const edit = () => fireEvent.click(screen.getByRole("button", { name: "Настроить сброс для аккаунта №2" }))
  edit()
  const anchor = now + 7200000
  fireEvent.input(screen.getByLabelText("Дата и время сброса"), { target: { value: localInput(anchor) } })
  fireEvent.change(screen.getByRole("combobox", { name: "Повтор" }), { target: { value: "weekly" } })
  setData({ ...sample, accounts: sample.accounts.map(a => ({ ...a })) })
  fireEvent.click(screen.getByText("Сохранить"))
  await Promise.resolve()
  expect(save).toHaveBeenCalledWith("b", { anchor, repeat: "weekly", timeZone: systemTimeZone })
  expect(screen.getByText("Каждую неделю")).toBeTruthy()
  edit()
  expect((screen.getByRole("combobox", { name: "Повтор" }) as HTMLSelectElement).value).toBe("weekly")
  fireEvent.click(screen.getByText("Удалить"))
  expect(save).toHaveBeenLastCalledWith("b", null)
})

test("only paused rows have a return button; it targets that pause and updates the queue", () => {
  vi.useFakeTimers()
  vi.setSystemTime(now)
  const [data, setData] = createSignal(sample)
  const [pending, setPending] = createSignal<string>()
  const resume = vi.fn((id: string) => setPending(id))
  render(() => <PoolView {...russian} data={data()} busy={false} error={false} refresh={() => {}} resume={resume} resuming={pending()} saveSchedule={vi.fn()} savePriority={savePriority} />)
  const button = screen.getByRole("button", { name: /Вернуть в пул/ })
  expect(button.getAttribute("aria-label")).toContain("№2")
  fireEvent.click(button)
  expect(resume).toHaveBeenCalledWith("pause-2")
  expect(button.hasAttribute("disabled")).toBe(true)
  setData({ ...sample, accounts: sample.accounts.map(a => a.pauseId === pending()
    ? { ...a, resetAt: null, blockedAt: null, pauseId: null } : a) })
  setPending(undefined)
  expect(screen.queryByRole("button", { name: /Вернуть в пул/ })).toBeNull()
  expect(screen.getByText("Следующий: №2")).toBeTruthy()
})

test("the queue and remaining percentages update at the actual deadlines", () => {
  vi.useFakeTimers()
  vi.setSystemTime(now)
  render(() => <PoolView {...russian} data={sample} busy={false} error={false} refresh={() => {}} resume={vi.fn()} saveSchedule={vi.fn()} savePriority={savePriority} />)
  expect(screen.getByText("Следующий: №3")).toBeTruthy()
  expect(screen.getByText("Осталось 72%")).toBeTruthy()
  expect(screen.getByText("00:00:02")).toBeTruthy()
  expect(screen.getByText("Пробная попытка")).toBeTruthy()
  expect(screen.getByText(/Повтори вход/)).toBeTruthy()
  vi.advanceTimersByTime(2000)
  expect(screen.getByText("Следующий: №2")).toBeTruthy()
  expect(screen.queryByText("Пауза")).toBeNull()
  vi.advanceTimersByTime(1000)
  expect(screen.queryByRole("progressbar")).toBeNull()
  expect(screen.getAllByText("Остаток квоты неизвестен")).toHaveLength(3)
})

test("no sign-ins, offline warning and manual refresh", () => {
  const refresh = vi.fn()
  render(() => <PoolView {...russian} data={{ ...sample, accounts: [] }} busy={false} error={true} refresh={refresh} resume={vi.fn()} saveSchedule={vi.fn()} savePriority={savePriority} />)
  expect(screen.getByText(/Добавь аккаунт/)).toBeTruthy()
  expect(screen.getByRole("alert").textContent).toContain("последние данные")
  fireEvent.click(screen.getByRole("button", { name: "Обновить" }))
  expect(refresh).toHaveBeenCalledOnce()
})
