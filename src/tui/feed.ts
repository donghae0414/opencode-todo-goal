import type { Plugin } from "@opencode/plugin/tui"
import type { Notice } from "../goal/notice.ts"
import { safeHook } from "../hooks.ts"
import type { Warn } from "../hooks.ts"
import { todoRpc } from "../rpc.ts"
import type { GoalSnapshot, TodoSnapshot } from "../rpc.ts"
import type { TodoPhase } from "../todo/state.ts"

type Context = Plugin.Context

/** The parts of the TUI host the feed uses. */
export type FeedContext = {
  readonly client: Pick<Context["client"], "rpc">
  readonly data: Pick<Context["data"], "on"> & { readonly session: Pick<Context["data"]["session"], "get"> }
  readonly storage: Pick<Context["storage"], "memory">
  readonly ui: Pick<Context["ui"], "toast">
}

// The host checks every result and event against the schema in ../rpc.ts before a client sees it, while its Promise
// client types such JSON Schema payloads loosely; they are read here as the shapes the server part sends.
type OfSession<Payload> = Payload & { readonly sessionID: string }

/**
 * One sidebar showing one session. `turn` counts its fetches and pushed changes, so a late reply can be told apart.
 * `listed` tells whether it was last shown a list with phases or a goal, which is what a failed fetch has to take away.
 */
type Follower = {
  readonly sessionID: string
  readonly show: (phases: readonly TodoPhase[], goal: GoalSnapshot | null) => void
  turn: number
  listed: boolean
}

const BUILTIN_GOAL_WARNING = 'opencode built-in goal is still enabled; add "-opencode.goal" to plugins'
const REVERT_EVENTS = ["session.revert.staged", "session.revert.cleared", "session.revert.committed"] as const

/**
 * The TUI's live feed from the plugin's server part: the todo list and goal of every followed session, the server's notices
 * as toasts, and one warning per TUI launch while opencode's builtin goal is still enabled.
 */
export function createTodoFeed(context: FeedContext, warn: Warn) {
  const rpc = context.client.rpc(todoRpc)
  // Memory outlives a plugin reload and ends with the TUI, which makes it this launch's own record.
  const [warning, updateWarning] = context.storage.memory("builtin-goal-warning", { initial: { shown: false } })
  const followers = new Set<Follower>()

  const warnOfBuiltinGoal = (enabled: boolean) => {
    if (!enabled || warning.shown) return
    updateWarning((draft) => {
      draft.shown = true
    })
    context.ui.toast.show({ message: BUILTIN_GOAL_WARNING, variant: "warning" })
  }

  const load = (follower: Follower) => {
    // A change pushed while this reply is in flight is newer than the reply, so every fetch and change takes a turn.
    const turn = ++follower.turn
    const current = () => followers.has(follower) && follower.turn === turn
    const directory = context.data.session.get(follower.sessionID)?.location.directory
    void rpc.get({ sessionID: follower.sessionID }, directory ? { location: { directory } } : undefined).then(
      safeHook(warn, (output: unknown) => {
        const snapshot = output as TodoSnapshot
        warnOfBuiltinGoal(snapshot.builtinGoalEnabled)
        if (current()) follower.show(snapshot.phases, snapshot.goal)
      }),
      // A server or project instance without this plugin answers with an error, and its sessions show no list. A
      // list that was on display is taken away too: a fetch is made when the list may have changed, so after a
      // failed one it may be out of date.
      safeHook(warn, () => {
        if (current() && follower.listed) follower.show([], null)
      }),
    )
  }

  const listen = () => {
    const stops = [
      rpc.events.on("changed", safeHook(warn, (event) => {
        const change = event.data as OfSession<TodoSnapshot>
        warnOfBuiltinGoal(change.builtinGoalEnabled)
        for (const follower of followers) {
          if (follower.sessionID !== change.sessionID) continue
          follower.turn++
          follower.show(change.phases, change.goal)
        }
      })),
      rpc.events.on("notice", safeHook(warn, (event) => {
        const { title, message, variant, sessionID } = event.data as OfSession<Notice>
        context.ui.toast.show({ title, message, variant, sessionID })
      })),
    ]
    return () => stops.forEach((stop) => stop())
  }

  let unlisten = listen()
  const stops = [
    // The client ends its event subscriptions when the server's stream drops, so a reconnect needs new ones before
    // the lists that changed meanwhile are fetched again.
    context.data.on("server.connected", safeHook(warn, () => {
      unlisten()
      unlisten = listen()
      followers.forEach(load)
    })),
    // The server derives a list from the session's visible history and publishes no change when a revert moves it.
    ...REVERT_EVENTS.map((type) =>
      context.data.on(type, safeHook(warn, (event) => {
        for (const follower of followers) if (follower.sessionID === event.data.sessionID) load(follower)
      })),
    ),
  ]

  return {
    /**
     * Shows a session's list and goal through `show` now and after every change, and an empty list without a goal
     * once fetching them again has failed, until the returned function is called.
     */
    follow(sessionID: string, show: Follower["show"]) {
      const follower: Follower = {
        sessionID,
        turn: 0,
        listed: false,
        show: (phases, goal) => {
          follower.listed = phases.length > 0 || goal !== null
          show(phases, goal)
        },
      }
      followers.add(follower)
      load(follower)
      return () => void followers.delete(follower)
    },
    dispose() {
      unlisten()
      stops.forEach((stop) => stop())
      followers.clear()
    },
  }
}

export type TodoFeed = ReturnType<typeof createTodoFeed>
