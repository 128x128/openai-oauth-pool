import { Temporal } from "@js-temporal/polyfill"
import type { Schedule } from "./rpc.ts"

export const hour = 3_600_000
const minute = hour / 60
const day = 24 * hour
const countdown = new RegExp(
  String.raw`^(?:(?:через|in)\s+)?` +
  String.raw`(?:(\d+)\s*(?:д(?:ень|н(?:я|ей)?)?|d(?:ays?)?)\.?\s*)?` +
  String.raw`(?:(\d+)\s*(?:ч(?:ас(?:а|ов)?)?|h(?:rs?|ours?)?)\.?\s*)?` +
  String.raw`(?:(\d+)\s*(?:м(?:ин(?:ут[аы]?)?)?|m(?:ins?|inutes?)?)\.?)?$`,
  "iu",
)
export const systemTimeZone = Intl.DateTimeFormat().resolvedOptions().timeZone
export const repeats = {
  once: "Один раз",
  fiveHours: "Каждые 5 часов",
  daily: "Каждый день",
  weekly: "Каждую неделю",
} as const

export function validTimeZone(timeZone: string) {
  try {
    new Intl.DateTimeFormat("en", { timeZone })
    return true
  } catch {
    return false
  }
}

// Always use the original anchor, not the last failure or app startup time.
export function nextReset(schedule: Schedule | null, now: number): number | null {
  if (!schedule) return null
  const { anchor, repeat } = schedule
  if (!Number.isSafeInteger(anchor) || anchor <= 0 || anchor >= 8.64e15 - 8 * 86400_000) return null
  if (anchor > now) return anchor
  if (repeat === "once") return null
  if (repeat === "fiveHours") {
    const interval = 5 * hour
    return anchor + (Math.floor((now - anchor) / interval) + 1) * interval
  }
  // Recurring wall-clock times are resolved in the zone used to enter them.
  const zone = schedule.timeZone ?? systemTimeZone
  const start = Temporal.Instant.fromEpochMilliseconds(anchor).toZonedDateTimeISO(zone)
  const date = Temporal.Instant.fromEpochMilliseconds(now).toZonedDateTimeISO(zone).toPlainDate()
  const step = repeat === "daily" ? 1 : 7
  const days = (start.dayOfWeek - date.dayOfWeek + 7) % step
  const at = (offset: number) => date.add({ days: offset })
    .toPlainDateTime(start.toPlainTime()).toZonedDateTime(zone).epochMilliseconds
  const candidate = at(days)
  return candidate > now ? candidate : at(days + step)
}

export function localInput(time: number, timeZone = systemTimeZone) {
  return Temporal.Instant.fromEpochMilliseconds(time).toZonedDateTimeISO(timeZone)
    .toPlainDateTime().toString({ smallestUnit: "minute" })
}

export function parseLocalInput(value: string, timeZone: string) {
  try {
    return Temporal.PlainDateTime.from(value).toZonedDateTime(timeZone, { disambiguation: "reject" }).epochMilliseconds
  } catch {
    return NaN
  }
}

export function resetFromCountdown(input: string, now: number): number | null {
  const match = countdown.exec(input.trim())
  if (!match) return null
  const [, days, hours, minutes] = match
  if (days === undefined && hours === undefined && minutes === undefined) return null
  // The displayed countdown can round down by up to one of the smallest shown units.
  const rounding = minutes !== undefined ? minute : hours !== undefined ? hour : day
  const at = now + Number(days ?? 0) * day + Number(hours ?? 0) * hour + Number(minutes ?? 0) * minute + rounding
  return Number.isSafeInteger(at) && at > now ? at : null
}
