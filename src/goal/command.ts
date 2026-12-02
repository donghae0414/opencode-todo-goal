import type { Plugin } from "@opencode/plugin"
import { continuationPrompt } from "./prompt.ts"
import type { GoalStore } from "./store.ts"
import type { Goal } from "./types.ts"

type Deps = {
  readonly store: GoalStore
  readonly session: Pick<Plugin.Context["session"], "get" | "synthetic">
}
type SessionID = Parameters<Deps["session"]["get"]>[0]["sessionID"]

// Command wording and parsing follow opencode's builtin goal plugin (core/src/plugin/goal.ts, 133aa05).
const USAGE = "Usage: /goal <objective> | pause | resume | clear"
const MAX_OBJECTIVE = 4_000
const SOURCE = "opencode-todo-goal"

export function registerGoalCommand(command: Pick<Plugin.Context["command"], "transform">, { store, session }: Deps) {
  // Setting or resuming a goal starts work, which a child session or a pending undo must not do.
  const assertStartable = async (sessionID: SessionID) => {
    const info = await session.get({ sessionID })
    if (info.parentID !== undefined) throw new Error("goals can only be set in a top-level session")
    if (info.revert) throw new Error("Finish or clear the pending revert before setting or resuming a goal.")
  }
  const continueGoal = (goal: Goal, text: string, extra: Omit<Parameters<Deps["session"]["synthetic"]>[0], "sessionID" | "text">) =>
    session.synthetic({ sessionID: goal.sessionID, text, ...extra, metadata: { source: SOURCE, goalID: goal.id } })

  return command.transform((editor) => editor.add({
    name: "goal",
    description: "keep working until an objective is met [pause|resume|clear]",
    async execute({ sessionID, prompt, delivery }) {
      const text = unquote(prompt.text.trim())
      const control = text.toLowerCase()
      const goal = await store.get(sessionID)
      if (text === "") throw new Error(goal ? `${describe(goal)}\n${USAGE}` : USAGE)

      if (control === "pause") {
        if (goal?.status !== "active") throw new Error("No active goal to pause.")
        await store.update(sessionID, { status: "paused", reason: "Paused by the user", source: "user" })
        return
      }
      if (control === "resume") {
        if (goal?.status !== "paused" && goal?.status !== "blocked") throw new Error("No paused goal to resume.")
        await assertStartable(sessionID)
        // Entering active re-arms the goal for this server boot and resets its continuation counters.
        const resumed = await store.update(sessionID, { status: "active", source: "user" })
        await continueGoal(resumed, `The user resumed the goal.\n\n${continuationPrompt(resumed)}`, {})
        return
      }
      if (control === "clear") {
        if (!goal) throw new Error("No goal is set.")
        await store.delete(sessionID)
        return
      }

      if (text.length > MAX_OBJECTIVE)
        throw new Error(`A goal objective is limited to ${MAX_OBJECTIVE} characters (got ${text.length}).`)
      await assertStartable(sessionID)
      // The user's objective replaces any goal, finished or not.
      if (goal) await store.delete(sessionID)
      const { goal: created } = await store.create(sessionID, text)
      await continueGoal(created, continuationPrompt(created), { description: `Goal: ${truncate(text, 120)}`, delivery })
    },
  }))
}

function describe(goal: Goal) {
  const status = {
    active: "Goal active",
    paused: "Goal paused",
    blocked: "Goal blocked",
    complete: "Goal achieved",
  }[goal.status]
  return [`${status}: ${goal.objective}`, goal.blockedReason ?? goal.pausedReason].filter(Boolean).join("\n")
}

// `/goal "Ship the release"` and `/goal Ship the release` set the same objective.
function unquote(text: string) {
  const quoted = /^(["'“‘])([\s\S]*)(["'”’])$/.exec(text)
  if (!quoted) return text
  const pairs: Record<string, string> = { '"': '"', "'": "'", "“": "”", "‘": "’" }
  return pairs[quoted[1] ?? ""] === quoted[3] ? (quoted[2] ?? "").trim() : text
}

function truncate(text: string, length: number) {
  const line = text.replace(/\s+/g, " ")
  return line.length > length ? `${line.slice(0, length - 1)}…` : line
}
