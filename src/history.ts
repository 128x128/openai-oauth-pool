import { Schema } from "effect"
import { SwitchRecord, type SwitchRecord as Entry } from "./rpc.ts"

const decode = Schema.decodeUnknownOption(SwitchRecord)
const accountHash = /^[a-f0-9]{64}$/
export const historyLimit = 50

export function readSwitches(value: unknown): Entry[] {
  if (!Array.isArray(value)) return []
  return value.slice(0, historyLimit).flatMap(item => {
    const result = decode(item)
    if (result._tag === "None" || !Number.isSafeInteger(result.value.at) ||
        result.value.at <= 0 || result.value.at > 8.64e15) return []
    const { from, to } = result.value
    if ((from !== null && !accountHash.test(from)) || !accountHash.test(to)) return []
    return [result.value]
  })
}
