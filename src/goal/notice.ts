import { safeHook } from "../hooks.ts"
import type { Warn } from "../hooks.ts"
import type { GoalSnapshot, todoRpc } from "../rpc.ts"
import type { RpcRegistration } from "@opencode/plugin/promise/rpc"
import type { GoalStore } from "./store.ts"
import type { Goal } from "./types.ts"

type SessionID = Parameters<GoalStore["get"]>[0]
export type Notice = {
  readonly variant: "info" | "warning"
  readonly title: string
  readonly message: string
}

/** The goal as our RPC shows it to connected clients. */
export function goalSnapshot(goal: Goal | undefined): GoalSnapshot | null {
  if (goal === undefined) return null
  const reason = goal.blockedReason ?? goal.pausedReason
  return { id: goal.id, objective: goal.objective, status: goal.status, ...(reason === undefined ? {} : { reason }) }
}

/** Shows a notice in every connected TUI; nothing is stored, so a TUI that connects later does not see it. */
export function createNotifier(rpc: Pick<RpcRegistration<typeof todoRpc>, "events">, warn: Warn) {
  return safeHook(warn, async (sessionID: string, notice: Notice) => {
    await rpc.events.emit("notice", { sessionID, ...notice })
  })
}

/** Wraps the store so every goal write is published to clients once it is stored. */
export function publishGoalWrites(
  store: GoalStore,
  publish: (sessionID: SessionID, goal: Goal | undefined) => Promise<void>,
): GoalStore {
  const after = async (sessionID: SessionID, goal: Goal | undefined) => {
    if (goal) await publish(sessionID, goal)
    return goal
  }
  return {
    get: store.get,
    async create(sessionID, objective) {
      const created = await store.create(sessionID, objective)
      await publish(sessionID, created.goal)
      return created
    },
    async update(sessionID, change) {
      const goal = await store.update(sessionID, change)
      await publish(sessionID, goal)
      return goal
    },
    updateIf: async (sessionID, expected, change) => after(sessionID, await store.updateIf(sessionID, expected, change)),
    replace: async (sessionID, expected, edit) => after(sessionID, await store.replace(sessionID, expected, edit)),
    async mutate(sessionID, fn) {
      let written: { readonly goal: Goal | undefined } | undefined
      const result = await store.mutate(sessionID, (current, write) =>
        fn(current, async (next) => {
          await write(next)
          written = { goal: next }
        }))
      if (written) await publish(sessionID, written.goal)
      return result
    },
    async delete(sessionID) {
      const existed = await store.delete(sessionID)
      if (existed) await publish(sessionID, undefined)
      return existed
    },
  }
}
