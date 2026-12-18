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
  scheduleLocal: Schema.NullOr(Schema.String),
  scheduleNextAt: optionalTime,
  weeklySchedule: Schema.NullOr(Schedule),
  weeklyScheduleLocal: Schema.NullOr(Schema.String),
  weeklyScheduleNextAt: optionalTime,
  weeklyPause: Schema.Boolean,
  subscriptionUntil: Schema.NullOr(Schema.String),
  legacySubscriptionCountdownAt: optionalTime,
  subscriptionExpired: Schema.Boolean,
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
const SwitchReason = Schema.Literals(["manual", "quota", "priority", "unavailable"])
export type SwitchReason = typeof SwitchReason.Type
export const SwitchRecord = Schema.Struct({
  from: Schema.NullOr(Schema.String),
  to: Schema.String,
  at: Schema.Number,
  reason: SwitchReason,
})
export type SwitchRecord = typeof SwitchRecord.Type
const Selection = Schema.Struct({
  reason: Schema.Literals(["manual", "priority", "staying", "wait", "auth", "disabled", "noOAuth"]),
  nextRequest: Schema.NullOr(Schema.String),
  nextOnLimit: Schema.NullOr(Schema.String),
  higherPriority: Schema.Array(Schema.String),
})
const Dashboard = Schema.Struct({
  checkedAt: Schema.Number,
  timeZone: Schema.String,
  accounts: Schema.Array(Account),
  manualAccountKey: Schema.NullOr(Schema.String),
  fallbackMs: Schema.Number,
  retryMs: Schema.Number,
  lastSwitch: Schema.NullOr(Schema.Struct({ from: Schema.Number, to: Schema.Number, at: Schema.Number })),
  history: Schema.Array(SwitchRecord),
  selection: Selection,
})
export type Dashboard = typeof Dashboard.Type
export type Account = typeof Account.Type
export type Reading = typeof Reading.Type

export const PoolRpc = Rpc.define({
  id: "openai-oauth-pool",
  methods: {
    dashboard: { input: Empty, output: Schema.toStandardSchemaV1(Dashboard) },
    update: {
      input: Schema.toStandardSchemaV1(Schema.Struct({ force: Schema.optional(Schema.Boolean) })),
      output: Schema.toStandardSchemaV1(Schema.Struct({
        current: Schema.String,
        status: Schema.Literals(["current", "available", "unavailable"]),
        version: Schema.optional(Schema.String),
        mode: Schema.optional(Schema.Literals(["local", "manual"])),
        reason: Schema.optional(Schema.Literals(["git", "asset", "unsupported"])),
      })),
    },
    setSchedule: {
      input: Schema.toStandardSchemaV1(Schema.Struct({
        accountKey: Schema.String, schedule: Schema.NullOr(Schedule), weekly: Schema.optional(Schema.Boolean),
      })),
      output: Schema.toStandardSchemaV1(Schema.Struct({ saved: Schema.Boolean })),
    },
    setLocalSchedule: {
      input: Schema.toStandardSchemaV1(Schema.Struct({
        accountKey: Schema.String, date: Schema.String, repeat: Schedule.fields.repeat, timeZone: Schema.String,
        weekly: Schema.optional(Schema.Boolean),
      })),
      output: Schema.toStandardSchemaV1(Schema.Struct({ saved: Schema.Boolean })),
    },
    setPriority: {
      input: Schema.toStandardSchemaV1(Schema.Struct({ accountKey: Schema.String, priority: Priority })),
      output: Schema.toStandardSchemaV1(Schema.Struct({ saved: Schema.Boolean })),
    },
    setSubscription: {
      input: Schema.toStandardSchemaV1(Schema.Struct({
        accountKey: Schema.String, until: Schema.NullOr(Schema.String),
      })),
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
