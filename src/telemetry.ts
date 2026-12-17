import type { Reading } from "./rpc.ts"

export const maxLabelLength = 100

export function displayLabel(text?: string) {
  const label = text?.trim()
  if (!label || label.length > maxLabelLength || /[\u0000-\u001f\u202a-\u202e\u2066-\u2069]/.test(label)) return null
  if (/sk[-_]|gh[pousr]_|github_pat_|xox[baprs]-|bearer\s|eyJ\S+\.|api[-_ ]?key|secret|token|password|authorization|credential|[A-Za-z0-9+/=_-]{40}/i.test(label)) return null
  return label
}

// Inspect only native quota notifications. Never retain the frame or guess a
// window duration from its position; model-specific limits are not plan limits.
export function parseReading(frame: string, now: number): Reading | undefined {
  if (frame.length > 16384 || !frame.includes("codex.rate_limits")) return
  let event
  try { event = JSON.parse(frame) } catch { return }
  if (event?.type !== "codex.rate_limits" || !event.rate_limits) return
  if ([event.metered_limit_name, event.limit_name].some(name => name != null && name !== "codex")) return
  const meters = [event.rate_limits.primary, event.rate_limits.secondary].flatMap(w => {
    if (!Number.isFinite(w?.used_percent) || w.used_percent < 0 || w.used_percent > 100) return []
    const reset = Number.isFinite(w.reset_at) ? w.reset_at * 1000 : null
    if (reset !== null && (reset <= now || reset > now + 90 * 86400_000)) return []
    return [{
      used: Number(w.used_percent),
      minutes: Number.isInteger(w.window_minutes) && w.window_minutes > 0 ? Number(w.window_minutes) : null,
      resetAt: reset,
    }]
  })
  if (!meters.length) return
  const plan = typeof event.plan_type === "string" && /^(free|plus|pro|go|business|team|enterprise|edu)$/i.test(event.plan_type)
    ? event.plan_type : null
  return { observedAt: now, plan, meters }
}
