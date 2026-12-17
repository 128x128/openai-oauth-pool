export function isSubscriptionDate(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith("0000")) return false
  const date = new Date(`${value}T00:00:00Z`)
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value
}

export function isSubscriptionTimestamp(value: unknown): value is number {
  // Earlier local builds accepted a countdown here. Keep it visible for correction.
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= 8.64e15
}
