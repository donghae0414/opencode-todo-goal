import type { Plugin } from "@opencode/plugin"
import { transitionGoalStatus } from "./transitions.ts"
import type { Goal, GoalChange } from "./types.ts"
import { decodeGoal, validateObjective } from "./validation.ts"

declare global {
  // Outlives a re-import of this module within one server process.
  var __opencodeTodoGoalBoot: string | undefined
}

/** Identifies this server process; a goal armed by an earlier process carries another boot. */
export function currentBoot(): string {
  return (globalThis.__opencodeTodoGoalBoot ??= crypto.randomUUID())
}

export class GoalAlreadyExistsError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "GoalAlreadyExistsError"
  }
}

export class GoalNotFoundError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "GoalNotFoundError"
  }
}

export type GoalStoreDeps = {
  readonly storage: Pick<Plugin.Context["storage"], "get" | "set" | "remove">
  readonly session: Pick<Plugin.Context["session"], "get">
  /** Epoch milliseconds. */
  readonly now: () => number
}

/** Writes the session's goal (`undefined` removes it); only valid inside `mutate`. */
export type GoalWrite = (next: Goal | undefined) => Promise<void>

export type CreatedGoal = { goal: Goal; truncated: boolean }

export type GoalStore = {
  /** On read failure, identify the unchanged goal for recovery before propagating the error. */
  get(sessionID: string, onReadError?: (unchanged: Goal) => void): Promise<Goal | undefined>
  /** Throws GoalAlreadyExistsError while an unfinished goal exists; a complete goal is replaced. */
  create(sessionID: string, objective: string): Promise<CreatedGoal>
  /** A user or model status change; throws GoalNotFoundError when there is no goal. */
  update(sessionID: string, change: GoalChange): Promise<Goal>
  /** Match the revision for loop decisions, or just the active status for a session-wide stop. */
  updateIf(sessionID: string, expected: Goal | "active", change: GoalChange): Promise<Goal | undefined>
  /** A loop-originated field edit (counters, fingerprints): applied only while the stored goal still matches `expected`. */
  replace(sessionID: string, expected: Goal, edit: (current: Goal) => Goal): Promise<Goal | undefined>
  /** Runs `fn` with the stored goal, serialized with every other mutation of the same session. */
  mutate<T>(sessionID: string, fn: (current: Goal | undefined, write: GoalWrite) => Promise<T>): Promise<T>
  delete(sessionID: string): Promise<boolean>
}

const KEY_PREFIX = "goal:"

export function createGoalStore(deps: GoalStoreDeps): GoalStore {
  const tails = new Map<string, Promise<void>>()
  // A clear followed by a create may reuse updatedAt within the same millisecond.
  const revisions = new Map<string, symbol>()
  const key = (sessionID: string) => KEY_PREFIX + sessionID
  const read = async (sessionID: string) => decodeGoal(await deps.storage.get(key(sessionID)))
  const writer =
    (sessionID: string): GoalWrite =>
    async (next) => {
      if (next) {
        await deps.storage.set(key(sessionID), JSON.parse(JSON.stringify(next)))
        revisions.set(sessionID, Symbol())
      } else {
        await deps.storage.remove(key(sessionID))
        revisions.delete(sessionID)
      }
    }
  // Strictly increasing, so the stale-write guard sees every write even within one millisecond.
  const stamp = (previousUpdatedAt: number) => Math.max(deps.now(), previousUpdatedAt + 1)
  const sessionTokens = async (sessionID: string) => {
    const { tokens } = await deps.session.get({ sessionID })
    return tokens.input + tokens.output + tokens.reasoning + tokens.cache.read + tokens.cache.write
  }

  const mutate = <T>(sessionID: string, fn: (current: Goal | undefined, write: GoalWrite) => Promise<T>) => {
    const run = (tails.get(sessionID) ?? Promise.resolve()).then(async () => fn(await read(sessionID), writer(sessionID)))
    // The tail only orders the next mutation; `run` still delivers this one's failure to its caller.
    const tail = run.then(
      () => {},
      () => {},
    )
    tails.set(sessionID, tail)
    void tail.then(() => {
      if (tails.get(sessionID) === tail) tails.delete(sessionID)
    })
    return run
  }

  const transition = async (current: Goal, change: GoalChange): Promise<Goal> => {
    const now = stamp(current.updatedAt)
    const next = transitionGoalStatus(current, change.status, change.source, change.reason, now)
    const leaving = current.status === "active" && next.status !== "active"
    const entering = current.status !== "active" && next.status === "active"
    if (leaving || entering) {
      const tokens = await sessionTokens(current.sessionID)
      if (leaving) {
        next.timeUsedSeconds += (now - (current.lastStartedAt ?? now)) / 1000
        next.tokensUsed += tokens - (current.tokensAtStart ?? tokens)
        delete next.tokensAtStart
      } else {
        next.tokensAtStart = tokens
        next.boot = currentBoot()
      }
    }
    if (next.status !== current.status || (change.source === "user" && change.status === "active")) {
      next.consecutiveContinuations = 0
      next.noProgressContinuations = 0
      next.toollessStreak = 0
      delete next.lastSignature
    }
    if (next.status !== "paused") delete next.pausedReason
    else if (current.status !== "paused" && change.reason?.trim()) next.pausedReason = change.reason.trim()
    return next
  }

  const matches = (current: Goal | undefined, expected: Goal): current is Goal =>
    current?.id === expected.id && current.updatedAt === expected.updatedAt && current.status === expected.status

  return {
    async get(sessionID, onReadError) {
      if (!onReadError) return read(sessionID)
      const revision = revisions.get(sessionID)
      try {
        return await read(sessionID)
      } catch (error) {
        await mutate(sessionID, async current => {
          if (current && revisions.get(sessionID) === revision) onReadError(current)
        })
        throw error
      }
    },
    mutate,
    create: (sessionID, objective) =>
      mutate(sessionID, async (current, write) => {
        const validated = validateObjective(objective)
        if (current && current.status !== "complete")
          throw new GoalAlreadyExistsError("cannot create a new goal because this thread already has a goal")
        const now = stamp(current?.updatedAt ?? 0)
        const goal: Goal = {
          id: crypto.randomUUID(),
          sessionID,
          objective: validated.objective,
          status: "active",
          tokensUsed: 0,
          timeUsedSeconds: 0,
          consecutiveContinuations: 0,
          noProgressContinuations: 0,
          toollessStreak: 0,
          recentToolFingerprints: [],
          createdAt: now,
          updatedAt: now,
          lastStartedAt: now,
          tokensAtStart: await sessionTokens(sessionID),
          boot: currentBoot(),
        }
        await write(goal)
        return { goal, truncated: validated.truncated }
      }),
    update: (sessionID, change) =>
      mutate(sessionID, async (current, write) => {
        if (!current) throw new GoalNotFoundError("cannot update goal: no goal exists")
        const next = await transition(current, change)
        await write(next)
        return next
      }),
    updateIf: (sessionID, expected, change) =>
      mutate(sessionID, async (current, write) => {
        if (!current || (expected === "active" ? current.status !== "active" : !matches(current, expected))) return undefined
        const next = await transition(current, change)
        await write(next)
        return next
      }),
    replace: (sessionID, expected, edit) =>
      mutate(sessionID, async (current, write) => {
        if (!matches(current, expected)) return undefined
        const next = { ...edit(current), updatedAt: stamp(current.updatedAt) }
        await write(next)
        return next
      }),
    delete: (sessionID) =>
      mutate(sessionID, async (current, write) => {
        await write(undefined)
        return current !== undefined
      }),
  }
}
