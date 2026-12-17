import { hour } from "./schedule.ts"

export type Failure = {
  type: string
  message: string
  status?: number
  response?: { body: string }
  retryAfterMs?: number
}

const cap = /^(?:(?:chatgpt_)?usage_limit_reached|usage_limit_exceeded|quota_exceeded|plan_limit_reached|subscription_limit_reached)$/i
const notSubscription = /^(?:rate_limit_exceeded|too_many_requests|token_quota_exceeded|insufficient_quota|billing_hard_limit_reached|invalid_api_key)$/i
const sharingLimit = /^subscription_sharing_usage_limit_exceeded$/i
const chatGptLimit = /\bChatGPT\s+usage\s+limit\s+reached\b/i
const explicitMessage = /\b(?:hit|reached|exceeded) (?:your |the |a )?(?:\w+ )?(?:usage limit|quota)\b|\b(?:usage limit|quota) (?:has been |is )?(?:reached|exceeded|exhausted)\b/i

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? value as Record<string, unknown> : {}
}

function decode(text: string) {
  try {
    return record(JSON.parse(text))
  } catch {
    return {}
  }
}

export const fallbackMs = hour
export const retryMs = 500
export const weeklyMinutes = 7 * 24 * 60

/** Only subscription exhaustion, never a generic 429, network error or rate throttle. */
export function quotaDeadline(error: Failure, now: number) {
  // An SSE stream can open successfully and then deliver a ChatGPT cap.
  if (error.status !== undefined && error.status !== 429 && error.status !== 200) return
  const raw = error.response?.body ?? error.message
  const body = decode(raw)
  const nested = record(body.response).error
  const parts = [record(body.error), record(nested), body]
  const codes = parts.flatMap(p => [p.type, p.code]).filter((s): s is string => typeof s === "string")
  const messageCode = error.message.split(":")[0].trim()
  if ([...codes, messageCode].some(code => notSubscription.test(code))) return
  const subscriptionLimit = error.type === "provider.chatgpt-limit" ||
    codes.some(code => sharingLimit.test(code))
  // A generic HTTP 200 carrying text about limits is not a quota signal.
  if (error.status === 200 && !subscriptionLimit) return
  // OpenCode can surface the ChatGPT cap as plain text with no status or quota
  // classification. In JSON, inspect error fields only, not echoed input.
  const message = [error.message, raw, body.error, nested, ...parts.map(p => p.message)]
    .filter((s): s is string => typeof s === "string" && !/^\s*[\[{]/.test(s))
    .join("\n")
  const classified = error.status === 429 || /quota|usage[_-]limit/i.test(error.type)
  const byCode = codes.some(code => cap.test(code)) || cap.test(messageCode)
  const byMessage = chatGptLimit.test(message) || (classified && explicitMessage.test(message))
  if (!subscriptionLimit && !byCode && (!byMessage || /rate limit|per minute|per second/i.test(message))) return

  const window = parts.map(p => p.window_minutes)
    .find(value => (typeof value === "number" || (typeof value === "string" && /^\d+$/.test(value.trim()))) &&
      Number.isSafeInteger(Number(value)) && Number(value) > 0)
  const weekly = window === undefined ? undefined : Number(window) === weeklyMinutes
  const valid = (time: number) => Number.isFinite(time) && time > now && time <= now + 90 * 86400_000
  for (const part of parts) {
    for (const value of [part.resets_at, part.reset_at, part.resetAt]) {
      if (typeof value !== "string" && typeof value !== "number") continue
      const n = Number(value)
      const time = Number.isFinite(n) ? (n < 1e12 ? n * 1000 : n) : Date.parse(String(value))
      if (valid(time)) return { time, source: "provider" as const, weekly }
    }
  }
  for (const part of parts) {
    for (const value of [part.resets_in_seconds, part.reset_after_seconds, part.retry_after]) {
      if (typeof value !== "number" && typeof value !== "string") continue
      const time = now + Number(value) * 1000
      if (valid(time)) return { time, source: "provider" as const, weekly }
    }
  }
  const retry = now + (error.retryAfterMs ?? 0)
  return valid(retry)
    ? { time: retry, source: "provider" as const, weekly }
    : { time: now + fallbackMs, source: "fallback" as const, weekly }
}
