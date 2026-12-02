import type { Plugin } from "@opencode/plugin"
import type { TodoReader } from "../todo/reader.ts"
import { openTodoCompletionError, openTodoTaskContents } from "./gate.ts"
import type { GoalStore } from "./store.ts"
import { MODEL_SETTABLE_GOAL_STATUS_VALUES } from "./types.ts"
import type { Goal, ModelSettableGoalStatus } from "./types.ts"

type Deps = {
  readonly store: GoalStore
  readonly reader: TodoReader
  readonly session: Pick<Plugin.Context["session"], "get">
}
type UpdateInput = { readonly status: ModelSettableGoalStatus; readonly reason?: string }

// Descriptions are senpi's tool-registration.ts (e9ae3e0); create_goal drops the side file and the archive.
const CREATE_GOAL_DESCRIPTION =
  "Register a goal for work that outlives this turn: it waits on external state, or the user's requested outcome needs more than one verify-and-fix round before it is true. A single answer, lookup, or one-shot edit needs no goal.\nObjectives over 4,000 characters are cut to at most 4,000 including a truncation marker (the full text is not kept). For longer instructions, put the full objective in a file and refer to that file.\nReplaces the current goal when it is complete; fails if an unfinished goal exists."
const OBJECTIVE_DESCRIPTION =
  "Required. The concrete objective to start pursuing. Text past 4,000 characters is truncated, not rejected. For longer instructions, put the full objective in a file and refer to that file."
const UPDATE_GOAL_DESCRIPTION =
  "Set the existing goal's status to `complete` or `blocked`; the completion audit and blocked audit in the goal continuation prompt decide which, and only a passing audit permits the call.\n`complete` is rejected while todo tasks are open, and stopping work is never by itself a reason to complete; after it succeeds, report the final elapsed time and token usage from the result to the user.\n`blocked` requires a non-empty `reason` (omit `reason` for `complete`); the tool checks only that, so the blocked audit is yours to pass first: never call it while any resumption channel can still deliver, or before the same blocker has survived three goal turns since the goal became active or the user last spoke; a user resume starts a fresh blocked audit.\nA missing user decision is a question for the question tool, not a blocked status, until the user fails to answer it. Retries themselves are unbounded.\nPausing and resuming are user or system actions, not this tool."
const STATUS_DESCRIPTION = "Required. Set to complete when achieved or blocked with a non-empty reason."
const REASON_DESCRIPTION = "Required and non-empty when status is blocked; rejected when status is complete."
const GET_GOAL_DESCRIPTION = "Get the current goal for this thread, including status, token and elapsed-time usage."
const TRUNCATION_NOTICE = "Objective was truncated; the full text is not kept."

function snapshot(goal: Goal) {
  return {
    sessionID: goal.sessionID,
    objective: goal.objective,
    status: goal.status,
    tokensUsed: goal.tokensUsed,
    timeUsedSeconds: goal.timeUsedSeconds,
    createdAt: goal.createdAt,
    updatedAt: goal.updatedAt,
    ...(goal.blockedReason === undefined ? {} : { blockedReason: goal.blockedReason }),
    ...(goal.blockedAt === undefined ? {} : { blockedAt: goal.blockedAt }),
  }
}

function respond(goal: Goal | undefined, notice?: string) {
  const response = { goal: goal === undefined ? null : snapshot(goal) }
  const text = JSON.stringify(response, null, 2)
  return { content: notice === undefined ? text : `${text}\n${notice}`, metadata: response }
}

export function registerGoalTools(tool: Plugin.Context["tool"], { store, reader, session }: Deps) {
  return tool.transform((editor) => {
    editor.add({
      name: "create_goal",
      description: CREATE_GOAL_DESCRIPTION,
      input: {
        type: "object",
        required: ["objective"],
        properties: { objective: { type: "string", description: OBJECTIVE_DESCRIPTION } },
        additionalProperties: false,
      },
      options: { codemode: false },
      async execute(input, { sessionID }) {
        // OpenCode validates the JSON Schema before execute; its Promise binding types the input as unknown.
        const { objective } = input as { readonly objective: string }
        if ((await session.get({ sessionID })).parentID !== undefined)
          throw new Error("goals can only be created in a top-level session")
        const current = await store.get(sessionID)
        if (current !== undefined && current.status !== "complete") {
          throw new Error(
            "cannot create a new goal because this thread already has an unfinished goal; use update_goal only when the existing goal is complete",
          )
        }
        const { goal, truncated } = await store.create(sessionID, objective)
        return respond(goal, truncated ? TRUNCATION_NOTICE : undefined)
      },
    })
    editor.add({
      name: "update_goal",
      description: UPDATE_GOAL_DESCRIPTION,
      input: {
        type: "object",
        required: ["status"],
        properties: {
          status: { type: "string", enum: MODEL_SETTABLE_GOAL_STATUS_VALUES, description: STATUS_DESCRIPTION },
          reason: { type: "string", description: REASON_DESCRIPTION },
        },
        additionalProperties: false,
      },
      options: { codemode: false },
      async execute(input, { sessionID, messageID }) {
        const params = input as UpdateInput
        const reason = typeof params.reason === "string" ? params.reason.trim() : undefined
        if (params.status === "blocked" && (reason === undefined || reason.length === 0))
          throw new Error("reason is required when status is blocked")
        if (params.status === "complete" && reason !== undefined && reason.length > 0)
          throw new Error("reason must not be provided when status is complete")
        if (params.status === "blocked")
          return respond(await store.update(sessionID, { status: "blocked", reason, source: "model" }))
        // The todo tool reads the goal under the same session queue, so an append and a completion are ordered.
        const goal = await reader.withSnapshot({ sessionID, messageID, settled: true }, async ({ phases }) => {
          const openTasks = openTodoTaskContents(phases)
          if (openTasks.length > 0) throw new Error(openTodoCompletionError(openTasks))
          return store.update(sessionID, { status: "complete", source: "model" })
        })
        return respond(goal)
      },
    })
    editor.add({
      name: "get_goal",
      description: GET_GOAL_DESCRIPTION,
      input: { type: "object", properties: {}, additionalProperties: false },
      options: { codemode: false },
      async execute(_input, { sessionID }) {
        return respond(await store.get(sessionID))
      },
    })
  })
}
