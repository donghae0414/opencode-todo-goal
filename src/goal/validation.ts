import { GOAL_STATUS_VALUES, type Goal, type GoalStatus } from "./types.ts"

export const MAX_OBJECTIVE_LENGTH = 4_000
export const OBJECTIVE_TRUNCATION_MARKER = "\n[objective truncated]"

export type ValidatedObjective = {
  objective: string
  truncated: boolean
}

/** Trims the objective and cuts it to MAX_OBJECTIVE_LENGTH code points, marker included. */
export function validateObjective(value: string): ValidatedObjective {
  const objective = value.trim()
  if (objective.length === 0) throw new Error("objective must not be empty")
  const codePoints = [...objective]
  if (codePoints.length <= MAX_OBJECTIVE_LENGTH) return { objective, truncated: false }
  const payloadBudget = MAX_OBJECTIVE_LENGTH - [...OBJECTIVE_TRUNCATION_MARKER].length
  return { objective: `${codePoints.slice(0, payloadBudget).join("")}${OBJECTIVE_TRUNCATION_MARKER}`, truncated: true }
}

export function isGoalStatus(value: unknown): value is GoalStatus {
  return GOAL_STATUS_VALUES.some((status) => status === value)
}

/** Storage boundary: a stored value is a goal only when it carries an id and a known status. */
export function decodeGoal(value: unknown): Goal | undefined {
  if (typeof value !== "object" || value === null) return undefined
  const record = value as Record<string, unknown>
  if (typeof record.id !== "string" || !isGoalStatus(record.status)) return undefined
  return value as Goal
}
