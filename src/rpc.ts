import { Rpc } from "@opencode/plugin/rpc"
import { Schema } from "effect"

const Empty = Schema.toStandardSchemaV1(Schema.Struct({}))
const optionalTime = Schema.NullOr(Schema.Number)
const Meter = Schema.Struct({
  used: Schema.Number,
  minutes: Schema.NullOr(Schema.Number),
  resetAt: optionalTime,
})
const Reading = Schema.Struct({
  observedAt: Schema.Number,
  plan: Schema.NullOr(Schema.String),
  meters: Schema.Array(Meter),
})
const Schedule = Schema.Struct({
  anchor: Schema.Number,
  repeat: Schema.Literals(["once", "fiveHours", "daily", "weekly"]),
  timeZone: Schema.optional(Schema.String),
})
export type Schedule = typeof Schedule.Type
const Priority = Schema.Union([Schema.Null, Schema.Literal("disabled"), Schema.Number])
export type Priority = typeof Priority.Type
const Account = Schema.Struct({
  accountKey: Schema.String,
  credentialID: Schema.String,
  schedule: Schema.NullOr(Schedule),
  priority: Priority,
  number: Schema.Number,
  label: Schema.NullOr(Schema.String),
  active: Schema.Boolean,
  needsAuth: Schema.Boolean,
  resetAt: optionalTime,
  blockedAt: optionalTime,
  pauseId: Schema.NullOr(Schema.String),
  source: Schema.Literals(["provider", "schedule", "fallback", "unknown"]),
  reading: Schema.NullOr(Reading),
})
const Dashboard = Schema.Struct({
  checkedAt: Schema.Number,
  timeZone: Schema.String,
  accounts: Schema.Array(Account),
  manualAccountKey: Schema.NullOr(Schema.String),
  fallbackMs: Schema.Number,
  retryMs: Schema.Number,
  lastSwitch: Schema.NullOr(Schema.Struct({ from: Schema.Number, to: Schema.Number, at: Schema.Number })),
})
export type Dashboard = typeof Dashboard.Type
export type Account = typeof Account.Type
export type Reading = typeof Reading.Type

export const PoolRpc = Rpc.define({
  id: "openai-oauth-pool",
  methods: {
    dashboard: { input: Empty, output: Schema.toStandardSchemaV1(Dashboard) },
    setSchedule: {
      input: Schema.toStandardSchemaV1(Schema.Struct({ accountKey: Schema.String, schedule: Schema.NullOr(Schedule) })),
      output: Schema.toStandardSchemaV1(Schema.Struct({ saved: Schema.Boolean })),
    },
    setPriority: {
      input: Schema.toStandardSchemaV1(Schema.Struct({ accountKey: Schema.String, priority: Priority })),
      output: Schema.toStandardSchemaV1(Schema.Struct({ saved: Schema.Boolean })),
    },
    setManualAccount: {
      input: Schema.toStandardSchemaV1(Schema.Struct({ accountKey: Schema.String, enabled: Schema.Boolean })),
      output: Schema.toStandardSchemaV1(Schema.Struct({ saved: Schema.Boolean })),
    },
    resume: {
      input: Schema.toStandardSchemaV1(Schema.Struct({ pauseId: Schema.String })),
      output: Schema.toStandardSchemaV1(Schema.Struct({ resumed: Schema.Boolean })),
    },
  },
  events: { changed: { schema: Empty } },
})
