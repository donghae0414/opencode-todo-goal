import { Rpc } from "@opencode/plugin"
import { GOAL_STATUS_VALUES } from "./goal/types.ts"
import type { GoalStatus } from "./goal/types.ts"
import type { TodoPhase } from "./todo/state.ts"

export type GoalSnapshot = {
  readonly id: string
  readonly objective: string
  readonly status: GoalStatus
  readonly reason?: string
}

export type TodoSnapshot = {
  readonly phases: TodoPhase[]
  readonly rev: number
  readonly goal: GoalSnapshot | null
  readonly builtinGoalEnabled: boolean
}

const text = { type: "string" } as const
const snapshot = {
  phases: {
    type: "array",
    items: {
      type: "object",
      required: ["name", "tasks"],
      properties: {
        name: text,
        tasks: {
          type: "array",
          items: {
            type: "object",
            required: ["content", "status"],
            properties: {
              content: text,
              status: { enum: ["pending", "in_progress", "completed", "abandoned"] },
            },
          },
        },
      },
    },
  },
  rev: { type: "integer", minimum: 0 },
  goal: {
    anyOf: [
      { type: "null" },
      {
        type: "object",
        required: ["id", "objective", "status"],
        properties: { id: text, objective: text, status: { enum: GOAL_STATUS_VALUES }, reason: text },
      },
    ],
  },
  builtinGoalEnabled: { type: "boolean" },
} as const

export const todoRpc = Rpc.define({
  id: "opencode-todo-goal",
  methods: {
    get: {
      input: { type: "object", required: ["sessionID"], properties: { sessionID: text } },
      output: {
        type: "object",
        required: ["phases", "rev", "goal", "builtinGoalEnabled"],
        properties: snapshot,
      },
    },
  },
  events: {
    changed: {
      schema: {
        type: "object",
        required: ["sessionID", "phases", "rev", "goal", "builtinGoalEnabled"],
        properties: { sessionID: text, ...snapshot },
      },
    },
    notice: {
      schema: {
        type: "object",
        required: ["sessionID", "variant", "title", "message"],
        properties: { sessionID: text, variant: { enum: ["info", "warning"] }, title: text, message: text },
      },
    },
  },
})
