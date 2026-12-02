import type { Plugin } from "@opencode/plugin"
import { Rpc } from "@opencode/plugin"
import { safeHook } from "../hooks.ts"
import type { Warn } from "../hooks.ts"
import type { GoalStore } from "./store.ts"
import type { Goal } from "./types.ts"

/** The continuation cap opencode's goal indicator shows as `maxRounds`. */
export const MAX_ROUNDS = 8

type CompatState = {
  readonly id: string
  readonly objective: string
  readonly status: "active" | "paused" | "complete"
  readonly reason?: string
  readonly rounds: number
  readonly maxRounds: number
  readonly stalls?: number
  readonly boot: string
  readonly updatedAt: number
}

const text = { type: "string" } as const
const number = { type: "number" } as const
// JSON Schema equivalent of opencode's `Goal.State` (packages/schema/src/goal.ts).
const state = {
  type: "object",
  required: ["id", "objective", "status", "rounds", "maxRounds", "boot", "updatedAt"],
  properties: {
    id: text,
    objective: text,
    status: { enum: ["active", "paused", "complete"] },
    reason: text,
    rounds: number,
    maxRounds: number,
    stalls: number,
    boot: text,
    updatedAt: number,
  },
} as const
const nullableState = { anyOf: [{ type: "null" }, state] } as const

/** opencode's builtin goal RPC, served from our goal so its native indicator and dialog keep working. */
export const compatGoalRpc = Rpc.define({
  id: "opencode.goal",
  methods: {
    get: {
      input: { type: "object", required: ["sessionID"], properties: { sessionID: text } },
      output: nullableState,
    },
  },
  events: {
    changed: {
      schema: { type: "object", required: ["sessionID", "goal"], properties: { sessionID: text, goal: nullableState } },
    },
  },
})

export function compatGoalState(goal: Goal | undefined): CompatState | null {
  if (goal === undefined) return null
  const reason = goal.status === "blocked" ? `Blocked: ${goal.blockedReason}` : goal.pausedReason
  return {
    id: goal.id,
    objective: goal.objective,
    status: goal.status === "blocked" ? "paused" : goal.status,
    ...(reason === undefined ? {} : { reason }),
    rounds: goal.consecutiveContinuations,
    maxRounds: MAX_ROUNDS,
    stalls: goal.toollessStreak,
    boot: goal.boot,
    updatedAt: goal.updatedAt,
  }
}

/** Registers the compat RPC; a host that refuses it (the builtin still owns the id) only loses the native display. */
export async function registerCompatGoalRpc(
  rpc: Pick<Plugin.Context["rpc"], "register">,
  store: Pick<GoalStore, "get">,
  warn: Warn,
) {
  let registration: Awaited<ReturnType<typeof rpc.register<typeof compatGoalRpc>>> | undefined
  try {
    registration = await rpc.register(compatGoalRpc, {
      async get(input) {
        // The host validates the portable RPC schema before calling its Promise handler.
        const { sessionID } = input as { readonly sessionID: Parameters<GoalStore["get"]>[0] }
        return compatGoalState(await store.get(sessionID))
      },
    })
  } catch (error) { // no-excuse-ok: catch -- setup boundary: the plugin works without the native goal display
    await warn(error)
  }
  return safeHook(warn, async (sessionID: string, goal: Goal | undefined) => {
    await registration?.events.emit("changed", { sessionID, goal: compatGoalState(goal) })
  })
}
