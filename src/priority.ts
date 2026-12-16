import type { Priority } from "./rpc.ts"

export function priorityRank(priority: Priority) {
  return typeof priority === "number" ? priority : Number.MAX_SAFE_INTEGER
}

// Equal priorities keep their circular order from the active account.
export function priorityQueue<T extends { priority: Priority }>(accounts: readonly T[], active: number) {
  const circular = active < 0 ? accounts : [...accounts.slice(active + 1), ...accounts.slice(0, active)]
  return circular.filter(a => a.priority !== "disabled").sort((a, b) => priorityRank(a.priority) - priorityRank(b.priority))
}
