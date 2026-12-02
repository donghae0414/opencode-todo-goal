export const GOAL_STATUS_VALUES = ["active", "paused", "blocked", "complete"] as const
export const MODEL_SETTABLE_GOAL_STATUS_VALUES = ["complete", "blocked"] as const

export type GoalStatus = (typeof GOAL_STATUS_VALUES)[number]
export type ModelSettableGoalStatus = (typeof MODEL_SETTABLE_GOAL_STATUS_VALUES)[number]
export type GoalUpdateSource = "model" | "user"

/** Upper bound of `Goal.recentToolFingerprints`; older fingerprints are dropped first. */
export const MAX_TOOL_FINGERPRINTS = 256

/** Times are epoch milliseconds from the injected clock. */
export type Goal = {
  id: string
  sessionID: string
  objective: string
  status: GoalStatus
  tokensUsed: number
  timeUsedSeconds: number
  consecutiveContinuations: number
  noProgressContinuations: number
  toollessStreak: number
  lastSignature?: string
  recentToolFingerprints: string[]
  createdAt: number
  updatedAt: number
  lastStartedAt?: number
  /** Session token total when the goal last entered `active`. */
  tokensAtStart?: number
  blockedReason?: string
  blockedAt?: number
  completedAt?: number
  pausedReason?: string
  /** Server process that last armed the goal; see `currentBoot`. */
  boot: string
}

export type GoalChange = {
  status: GoalStatus
  reason?: string
  source: GoalUpdateSource
}
