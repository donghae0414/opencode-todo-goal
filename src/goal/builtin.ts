import type { Plugin } from "@opencode/plugin"
import type { Warn } from "../hooks.ts"

const BUILTIN_GOAL_ID = "opencode.goal"

/**
 * Whether opencode's builtin goal plugin is still active next to ours. The host fills its plugin inventory only after
 * every plugin's setup, so the answer is fetched on the first request after `arm()` and kept for this instance.
 */
export function createBuiltinGoalDetector(plugin: Pick<Plugin.Context["plugin"], "list">, warn: Warn) {
  let armed = false
  let answer: Promise<boolean> | undefined
  const fetch = () =>
    plugin.list().then(
      ({ data }) => data.some((info) => info.id === BUILTIN_GOAL_ID && info.state.status === "active"),
      async (error: unknown) => {
        answer = undefined
        await warn(error)
        return false
      },
    )
  return {
    arm() {
      armed = true
    },
    enabled: (): Promise<boolean> => (armed ? (answer ??= fetch()) : Promise.resolve(false)),
  }
}
