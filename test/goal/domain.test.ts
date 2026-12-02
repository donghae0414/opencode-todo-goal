import { describe, expect, test } from "bun:test"
import { createGoalStore, currentBoot, type GoalStore } from "../../src/goal/store"
import { transitionGoalStatus } from "../../src/goal/transitions"
import type { Goal, GoalStatus, GoalUpdateSource } from "../../src/goal/types"
import { MAX_OBJECTIVE_LENGTH, validateObjective } from "../../src/goal/validation"
import { createFakeServerContext, type FakeServerHarness, type SessionInfo } from "../helpers/fake-context"

const SESSION = "ses_1"
const START = 1_000_000

function goalWith(status: GoalStatus): Goal {
  return {
    id: "goal_1",
    sessionID: SESSION,
    objective: "ship it",
    status,
    tokensUsed: 0,
    timeUsedSeconds: 0,
    consecutiveContinuations: 0,
    noProgressContinuations: 0,
    toollessStreak: 0,
    recentToolFingerprints: [],
    createdAt: START,
    updatedAt: START,
    boot: "boot_1",
    ...(status === "active" ? { lastStartedAt: START } : {}),
    ...(status === "blocked" ? { blockedReason: "stuck", blockedAt: START } : {}),
    ...(status === "complete" ? { completedAt: START } : {}),
  }
}

function tokens(input: number, output = 0, reasoning = 0, read = 0, write = 0): SessionInfo["tokens"] {
  return { input, output, reasoning, cache: { read, write } }
}

function setup(): { harness: FakeServerHarness; store: GoalStore } {
  const harness = createFakeServerContext({ startTime: START })
  harness.setSessionTokens(SESSION, tokens(0))
  const store = createGoalStore({
    storage: harness.context.storage,
    session: harness.context.session,
    now: harness.clock.now,
  })
  return { harness, store }
}

describe("transitionGoalStatus", () => {
  const allowed: Array<[GoalUpdateSource, GoalStatus, GoalStatus, string | undefined]> = [
    ["model", "active", "blocked", "waiting on credentials"],
    ["model", "active", "complete", undefined],
    ["model", "blocked", "complete", undefined],
    ["user", "active", "paused", undefined],
    ["user", "paused", "active", undefined],
    ["user", "blocked", "active", undefined],
    ["user", "complete", "active", undefined],
  ]
  test.each(allowed)("%s may move %s -> %s", (source, from, to, reason) => {
    // given
    const current = goalWith(from)

    // when
    const next = transitionGoalStatus(current, to, source, reason, START + 5)

    // then
    expect(next.status).toBe(to)
    expect(next.updatedAt).toBe(START + 5)
  })

  const rejected: Array<[GoalUpdateSource, GoalStatus, GoalStatus]> = [
    ["model", "active", "paused"],
    ["model", "paused", "active"],
    ["model", "paused", "blocked"],
    ["model", "paused", "complete"],
    ["model", "blocked", "active"],
    ["model", "blocked", "paused"],
    ["model", "complete", "active"],
    ["model", "complete", "paused"],
    ["model", "complete", "blocked"],
    ["user", "active", "blocked"],
    ["user", "active", "complete"],
    ["user", "paused", "blocked"],
    ["user", "paused", "complete"],
    ["user", "blocked", "paused"],
    ["user", "blocked", "complete"],
    ["user", "complete", "paused"],
    ["user", "complete", "blocked"],
  ]
  test.each(rejected)("%s may not move %s -> %s", (source, from, to) => {
    // given
    const current = goalWith(from)

    // when
    const attempt = () => transitionGoalStatus(current, to, source, "a reason", START + 5)

    // then
    expect(attempt).toThrow(`illegal goal transition: ${from} -> ${to}`)
  })

  test("blocked without a reason is rejected", () => {
    // given
    const current = goalWith("active")

    // when
    const attempt = () => transitionGoalStatus(current, "blocked", "model", "   ", START + 5)

    // then
    expect(attempt).toThrow("reason is required when status is blocked")
  })

  test("complete with a reason is rejected", () => {
    // given
    const current = goalWith("active")

    // when
    const attempt = () => transitionGoalStatus(current, "complete", "model", "all done", START + 5)

    // then
    expect(attempt).toThrow("reason must not be provided when status is complete")
  })
})

describe("validateObjective", () => {
  test("an empty objective is rejected after trimming", () => {
    // given / when
    const attempt = () => validateObjective("  \n ")

    // then
    expect(attempt).toThrow("objective must not be empty")
  })

  test("4,001 code points are cut to 4,000 including the marker", () => {
    // given
    const objective = "😀".repeat(MAX_OBJECTIVE_LENGTH + 1)

    // when
    const result = validateObjective(objective)

    // then
    expect(result.truncated).toBe(true)
    expect([...result.objective]).toHaveLength(MAX_OBJECTIVE_LENGTH)
    expect(result.objective.endsWith("\n[objective truncated]")).toBe(true)
  })
})

describe("goal store", () => {
  test("creating a goal while an unfinished one exists is rejected", async () => {
    // given
    const { store } = setup()
    await store.create(SESSION, "first")

    // when
    const attempt = store.create(SESSION, "second")

    // then
    await expect(attempt).rejects.toThrow("cannot create a new goal because this thread already has a goal")
    expect((await store.get(SESSION))?.objective).toBe("first")
  })

  test("concurrent creates are serialized so only one goal is stored", async () => {
    // given
    const { store } = setup()

    // when
    const results = await Promise.allSettled([store.create(SESSION, "one"), store.create(SESSION, "two")])

    // then
    expect(results.map((result) => result.status)).toEqual(["fulfilled", "rejected"])
    expect((await store.get(SESSION))?.objective).toBe("one")
  })

  test("a complete goal is replaced by a new one armed with the current boot", async () => {
    // given
    const { store } = setup()
    await store.create(SESSION, "first")
    await store.update(SESSION, { status: "complete", source: "model" })

    // when
    const { goal } = await store.create(SESSION, "second")

    // then
    expect(goal.objective).toBe("second")
    expect(goal.status).toBe("active")
    expect(goal.boot).toBe(currentBoot())
    expect(globalThis.__opencodeTodoGoalBoot).toBe(currentBoot())
  })

  test("a loop write against an outdated goal is rejected and storage keeps the newer goal", async () => {
    // given
    const { store, harness } = setup()
    const { goal: seen } = await store.create(SESSION, "ship it")
    await harness.clock.advance(1_000)
    const paused = await store.update(SESSION, { status: "paused", reason: "Paused by the user", source: "user" })

    // when
    const result = await store.updateIf(SESSION, seen, { status: "blocked", reason: "no progress", source: "model" })

    // then
    expect(result).toBeUndefined()
    expect(await store.get(SESSION)).toEqual(paused)
  })

  test("time accrues only while active (30 s paused adds 0)", async () => {
    // given
    const { store, harness } = setup()
    await store.create(SESSION, "ship it")
    await harness.clock.advance(10_000)
    await store.update(SESSION, { status: "paused", source: "user" })
    await harness.clock.advance(30_000)

    // when
    const resumed = await store.update(SESSION, { status: "active", source: "user" })
    await harness.clock.advance(5_000)
    const paused = await store.update(SESSION, { status: "paused", source: "user" })

    // then
    expect(resumed.timeUsedSeconds).toBe(10)
    expect(resumed.lastStartedAt).toBe(START + 40_000)
    expect(paused.timeUsedSeconds).toBe(15)
    expect(paused.lastStartedAt).toBeUndefined()
  })

  test("tokens used are the session token delta since the goal entered active", async () => {
    // given
    const { store, harness } = setup()
    harness.setSessionTokens(SESSION, tokens(100, 10, 5, 1_000, 50))
    await store.create(SESSION, "ship it")
    harness.setSessionTokens(SESSION, tokens(300, 40, 25, 3_000, 70))

    // when
    const blocked = await store.update(SESSION, { status: "blocked", reason: "needs a key", source: "model" })

    // then
    expect(blocked.tokensUsed).toBe(200 + 30 + 20 + 2_000 + 20)
    expect(blocked.tokensAtStart).toBeUndefined()
  })

  test("a failed storage write rejects the update and leaves the stored goal unchanged", async () => {
    // given
    const { store, harness } = setup()
    const { goal } = await store.create(SESSION, "ship it")
    harness.failNext("storage.set")

    // when
    const attempt = store.update(SESSION, { status: "complete", source: "model" })

    // then
    await expect(attempt).rejects.toThrow("injected failure: storage.set")
    expect(await store.get(SESSION)).toEqual(goal)
  })

  test("deleteGoal removes the stored goal", async () => {
    // given
    const { store, harness } = setup()
    await store.create(SESSION, "ship it")

    // when
    const removed = await store.delete(SESSION)

    // then
    expect(removed).toBe(true)
    expect(harness.store.has(`goal:${SESSION}`)).toBe(false)
    expect(await store.get(SESSION)).toBeUndefined()
  })
})
