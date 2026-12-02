import { expect, test } from "bun:test"
import { openTodoCompletionError, staleGoalTodoReminder } from "../../src/goal/gate.ts"
import { continuationPrompt } from "../../src/goal/prompt.ts"
import { setupPlugin } from "../../src/server.ts"
import { formatSummary } from "../../src/todo/rendering.ts"
import type { TodoPhase } from "../../src/todo/state.ts"
import { createFakeServerContext } from "../helpers/fake-context.ts"
import type { FakeServerContext, ServerEvent, SessionInfo, SessionMessages } from "../helpers/fake-context.ts"

type Handlers = Record<string, (input: unknown) => Promise<unknown>>
type Command = Parameters<Parameters<Parameters<FakeServerContext["command"]["transform"]>[0]>[0]["add"]>[0]

const tokens = { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }
const session = (id: string, fields: object = {}) => ({ id, tokens, ...fields } as SessionInfo)
const message = (fields: object) => fields as SessionMessages[number]
const prompt = (id: string) => message({ id, type: "user", text: "work", time: { created: 0 } })
const legacy = (id: string, todos: readonly object[]) => message({
  id, type: "assistant", time: { created: 0, completed: 1 },
  content: [{ type: "tool", name: "todowrite", state: { status: "completed", input: { todos }, content: [] } }],
})
const event = (type: ServerEvent["type"], data: object) => ({ type, data } as ServerEvent)

async function fixture({ plugins = [] as object[], failCompat = false } = {}) {
  const host = createFakeServerContext({ plugins: { data: plugins } as never })
  host.setSession("s", session("s"))
  const rpcs = new Map<string, Handlers>()
  let listCalls = 0
  const context: FakeServerContext = {
    ...host.context,
    // The fake routes RPC calls by method name only; keep the todo and compat `get` apart by RPC id.
    rpc: {
      register: async (definition, handlers) => {
        if (failCompat && definition.id === "opencode.goal") throw new Error("rpc id already registered")
        rpcs.set(definition.id, handlers as unknown as Handlers)
        return host.context.rpc.register(definition, handlers)
      },
    },
    plugin: { list: (...args) => (listCalls++, host.context.plugin.list(...args)) },
  }
  const warnings: unknown[] = []
  let waiting = Promise.withResolvers<void>()
  const plugin = await setupPlugin(context, {
    boot: "this-boot", warn: (error) => { warnings.push(error) },
    clock: { ...host.clock, setTimeout(fn, ms) { const id = host.clock.setTimeout(fn, ms); waiting.resolve(); return id } },
  })
  const setupListCalls = listCalls
  const call = (name: string, input: object, messageID = "a-1", sessionID = "s") => {
    const tool = host.tools().find((candidate) => candidate.name === name)
    if (!tool) throw new Error(`${name} was not registered`)
    return tool.execute(input, { sessionID, messageID } as Parameters<typeof tool.execute>[1])
  }
  const goal = (text: string, sessionID = "s") => host.commands().find(({ name }) => name === "goal")!
    .execute({ sessionID, prompt: { text }, delivery: "queue" } as Parameters<Command["execute"]>[0])
  const parsed = async (result: Promise<{ readonly content?: unknown }>) => JSON.parse(String((await result).content))
  const turn = async (messageID = "a-1", promptID = `p-${messageID}`) => {
    await host.deliver(event("session.inbox.delivered", { sessionID: "s", inboxID: promptID }))
    await host.deliver(event("session.step.started", { sessionID: "s", assistantMessageID: messageID }))
  }
  const rpc = (id: string, sessionID = "s") => rpcs.get(id)!.get!({ sessionID })
  const blocked = async () => {
    await waiting.promise
    waiting = Promise.withResolvers<void>()
  }
  return {
    ...host, plugin, warnings, call, goal, parsed, turn, rpc, blocked, setupListCalls, listCalls: () => listCalls,
    stored: () => plugin.store.get("s" as Parameters<typeof plugin.store.get>[0]),
  }
}

const tasks = (result: { readonly metadata?: unknown }) => (result.metadata as { readonly phases: TodoPhase[] }).phases

test("registers the todo and three goal tools on the native tool list", async () => {
  // given / when
  const host = await fixture()

  // then
  expect(host.tools().map(({ name, options }) => [name, options])).toEqual([
    ["todo", { codemode: false }], ["create_goal", { codemode: false }],
    ["update_goal", { codemode: false }], ["get_goal", { codemode: false }],
  ])
})

test("create_goal creates, refuses an unfinished goal, replaces a complete one and refuses child sessions", async () => {
  // given
  const host = await fixture()
  host.setSession("child", session("child", { parentID: "s" }))
  await host.turn()

  // when
  const first = await host.parsed(host.call("create_goal", { objective: "Ship" }))
  const second = host.call("create_goal", { objective: "Again" })
  await host.call("update_goal", { status: "complete" })
  const replaced = await host.parsed(host.call("create_goal", { objective: "Next" }))
  const child = host.call("create_goal", { objective: "Child" }, "a-1", "child")

  // then
  expect(first.goal).toMatchObject({ sessionID: "s", objective: "Ship", status: "active" })
  await expect(second).rejects.toThrow("cannot create a new goal because this thread already has an unfinished goal")
  expect(replaced.goal).toMatchObject({ objective: "Next", status: "active" })
  await expect(child).rejects.toThrow("goals can only be created in a top-level session")
  expect(host.store.has("goal:child")).toBe(false)
  expect(await host.parsed(host.call("get_goal", {}))).toEqual(replaced)
})

test("complete lists five open tasks and the rest, then passes once every task is closed or dropped", async () => {
  // given
  const host = await fixture()
  await host.turn()
  await host.call("create_goal", { objective: "Ship" })
  await host.call("todo", { op: "init", items: ["A", "B", "C", "D", "E", "F"] })

  // when
  const refused = host.call("update_goal", { status: "complete" })
  for (const task of ["A", "B", "C", "D", "E"]) await host.call("todo", { op: "done", task })
  await host.call("todo", { op: "drop", task: "F" })

  // then
  await expect(refused).rejects.toThrow(openTodoCompletionError(["A", "B", "C", "D", "E", "F"]))
  await expect(refused).rejects.toThrow('"E" and 1 more.')
  expect((await host.parsed(host.call("update_goal", { status: "complete" }))).goal.status).toBe("complete")
})

test("blocked requires a non-empty reason and complete refuses one", async () => {
  // given
  const host = await fixture()
  await host.call("create_goal", { objective: "Ship" })

  // when / then
  await expect(host.call("update_goal", { status: "blocked" })).rejects.toThrow("reason is required when status is blocked")
  await expect(host.call("update_goal", { status: "blocked", reason: "  " })).rejects.toThrow("reason is required")
  await expect(host.call("update_goal", { status: "complete", reason: "done" }))
    .rejects.toThrow("reason must not be provided when status is complete")
  const blocked = await host.parsed(host.call("update_goal", { status: "blocked", reason: " CI is down " }))
  expect(blocked.goal).toMatchObject({ status: "blocked", blockedReason: "CI is down" })
})

test("a delayed cleared handler makes complete retryable; the retry reports the restored task", async () => {
  // given
  const host = await fixture()
  await host.turn("a-A")
  await host.call("create_goal", { objective: "Ship" }, "a-A")
  await host.call("todo", { op: "init", items: ["A"] }, "a-A")
  host.setSession("s", session("s", { revert: { messageID: "p-a-A" } }))
  await host.deliver(event("session.revert.staged", { sessionID: "s", revert: { messageID: "p-a-A" } }))
  host.setSession("s", session("s"))
  await host.turn("a-G")

  // when
  const complete = host.call("update_goal", { status: "complete" }, "a-G")
  await host.blocked()
  await host.clock.advance(2000)

  // then
  await expect(complete).rejects.toThrow("todo state is still settling after a revert; retry the call")
  expect((await host.stored())?.status).toBe("active")
  await host.deliver(event("session.revert.cleared", { sessionID: "s" }))
  await expect(host.call("update_goal", { status: "complete" }, "a-G")).rejects.toThrow(openTodoCompletionError(["A"]))
})

test.each([
  ["append first refuses the completion", true],
  ["completion first lets the append carry the stale reminder", false],
] as const)("%s", async (_name, appendFirst) => {
  // given
  const host = await fixture()
  await host.turn()
  await host.call("create_goal", { objective: "Ship" })
  await host.call("todo", { op: "init", items: ["A"] })
  await host.call("todo", { op: "done", task: "A" })
  const append = () => host.call("todo", { op: "append", phase: "Tasks", items: ["B"] })
  const complete = () => host.call("update_goal", { status: "complete" })

  // when
  const [appended, completed] = appendFirst ? [append(), complete()] : (() => {
    const completion = complete()
    return [append(), completion] as const
  })()

  // then
  const result = await appended
  const summary = formatSummary(tasks(result), [], false)
  if (appendFirst) {
    await expect(completed).rejects.toThrow(openTodoCompletionError(["B"]))
    expect(result.content).toBe(summary)
  } else {
    await completed
    expect(result.content).toBe(`${summary}\n\n${staleGoalTodoReminder(await host.stored())}`)
  }
})

test("a legacy todowrite task hidden by compaction still blocks completion", async () => {
  // given
  const host = await fixture()
  host.setMessages("s", [prompt("first"), legacy("a", [{ content: "Legacy open", status: "pending" }])])
  await host.rpc("opencode-todo-goal")
  await host.call("create_goal", { objective: "Ship" })

  // when
  host.setMessages("s", [])
  await host.turn("a-G")

  // then
  await expect(host.call("update_goal", { status: "complete" }, "a-G"))
    .rejects.toThrow(openTodoCompletionError(["Legacy open"]))
})

test("F-B: undoing the latest legacy snapshot brings back an open task that blocks completion", async () => {
  // given
  const host = await fixture()
  host.setMessages("s", [
    prompt("first"), legacy("a", [{ content: "Still open", status: "custom" }, { content: "Dropped", status: "cancelled" }]),
    prompt("second"), legacy("b", [{ content: "Finished", status: "completed" }]),
  ])
  await host.rpc("opencode-todo-goal")
  await host.call("create_goal", { objective: "Ship" })
  await host.turn("a-G")

  // when
  host.setSession("s", session("s", { revert: { messageID: "second" } }))
  await host.deliver(event("session.revert.staged", { sessionID: "s", revert: { messageID: "second" } }))

  // then
  await expect(host.call("update_goal", { status: "complete" }, "a-G"))
    .rejects.toThrow(openTodoCompletionError(["Still open"]))
})

test("todo init adds the stale-goal reminder only without a live goal", async () => {
  // given
  const host = await fixture()
  await host.turn()
  const init = async () => {
    const result = await host.call("todo", { op: "init", items: ["A"] })
    return { content: result.content, summary: formatSummary(tasks(result), [], false) }
  }

  // when
  const none = await init()
  await host.call("create_goal", { objective: "Ship" })
  const active = await init()
  await host.call("todo", { op: "drop", task: "A" })
  await host.call("update_goal", { status: "complete" })
  const complete = await init()

  // then
  expect(none.content).toBe(`${none.summary}\n\n${staleGoalTodoReminder(undefined)}`)
  expect(active.content).toBe(active.summary)
  expect(complete.content).toBe(`${complete.summary}\n\n${staleGoalTodoReminder(await host.stored())}`)
})

test("/goal sets, replaces, pauses, resumes and clears with the builtin's errors", async () => {
  // given
  const host = await fixture()

  // when / then
  await expect(host.goal("")).rejects.toThrow("Usage: /goal <objective> | pause | resume | clear")
  await host.goal('"Ship it"')
  const created = (await host.stored())!
  expect(created).toMatchObject({ objective: "Ship it", status: "active" })
  expect(host.synthetic.at(-1)).toEqual({
    sessionID: "s", text: continuationPrompt(created), description: "Goal: Ship it", delivery: "queue",
    metadata: { source: "opencode-todo-goal", goalID: created.id },
  })
  await expect(host.goal(" ")).rejects.toThrow("Goal active: Ship it\nUsage: /goal")
  await expect(host.goal("RESUME")).rejects.toThrow("No paused goal to resume.")
  await host.goal("PAUSE")
  expect(await host.stored()).toMatchObject({ status: "paused", pausedReason: "Paused by the user" })
  await expect(host.goal("pause")).rejects.toThrow("No active goal to pause.")
  await host.goal("resume")
  const resumed = (await host.stored())!
  expect(resumed).toMatchObject({ id: created.id, status: "active", boot: expect.any(String) })
  expect(host.synthetic.at(-1)?.text).toBe(`The user resumed the goal.\n\n${continuationPrompt(resumed)}`)
  await host.goal("Ship faster")
  expect(await host.stored()).toMatchObject({ objective: "Ship faster", status: "active" })
  await expect(host.goal("x".repeat(4001))).rejects.toThrow("A goal objective is limited to 4000 characters (got 4001).")
  await host.goal("clear")
  expect(await host.stored()).toBeUndefined()
  await expect(host.goal("clear")).rejects.toThrow("No goal is set.")
})

test("/goal refuses child sessions and a staged revert without storing or sending anything", async () => {
  // given
  const host = await fixture()
  host.setSession("child", session("child", { parentID: "s" }))
  await host.goal("Ship")
  await host.goal("pause")
  host.setSession("s", session("s", { revert: { messageID: "p-1" } }))
  const sent = host.synthetic.length

  // when / then
  await expect(host.goal("Child", "child")).rejects.toThrow("goals can only be set in a top-level session")
  await expect(host.goal("Other")).rejects.toThrow("Finish or clear the pending revert before setting or resuming a goal.")
  await expect(host.goal("resume")).rejects.toThrow("Finish or clear the pending revert before setting or resuming a goal.")
  expect(host.store.has("goal:child")).toBe(false)
  expect(await host.stored()).toMatchObject({ objective: "Ship", status: "paused" })
  expect(host.synthetic).toHaveLength(sent)
})

test("builtin goal detection is lazy and answered per plugin instance", async () => {
  // given
  const without = await fixture()
  const withBuiltin = await fixture({ plugins: [{ id: "opencode.goal", state: { status: "active" } }] })

  // when
  const answers = [await without.rpc("opencode-todo-goal"), await withBuiltin.rpc("opencode-todo-goal")]
  await withBuiltin.rpc("opencode-todo-goal")

  // then
  expect([without.setupListCalls, withBuiltin.setupListCalls]).toEqual([0, 0])
  expect(answers.map((answer) => (answer as { builtinGoalEnabled: boolean }).builtinGoalEnabled)).toEqual([false, true])
  expect(withBuiltin.listCalls()).toBe(1)
})

test("the compat RPC shows a blocked goal as paused and publishes every write", async () => {
  // given
  const host = await fixture()
  await host.call("create_goal", { objective: "Ship" })

  // when
  await host.call("update_goal", { status: "blocked", reason: "CI is down" })
  const goal = (await host.stored())!

  // then
  const compat = { id: goal.id, objective: "Ship", status: "paused", reason: "Blocked: CI is down", rounds: 0, maxRounds: 8, stalls: 0, boot: goal.boot, updatedAt: goal.updatedAt }
  expect(await host.rpc("opencode.goal")).toEqual(compat)
  const compatEmits = host.rpcEmits.filter(({ definition }) => definition.id === "opencode.goal").map(({ args }) => args)
  expect(compatEmits.at(-1)).toEqual(["changed", { sessionID: "s", goal: compat }])
  expect(await host.rpc("opencode-todo-goal")).toMatchObject({ goal: { id: goal.id, status: "blocked", reason: "CI is down" } })
})

test("session deletion removes the goal and a notice reaches connected clients", async () => {
  // given
  const host = await fixture()
  await host.call("create_goal", { objective: "Ship" })

  // when
  await host.deliver(event("session.deleted", { sessionID: "s" }))
  await host.plugin.notify("s", { variant: "warning", title: "Goal paused", message: "Stopped by the user" })

  // then
  expect(host.store.has("goal:s")).toBe(false)
  expect(host.rpcEmits.at(-1)?.args).toEqual(["notice", {
    sessionID: "s", variant: "warning", title: "Goal paused", message: "Stopped by the user",
  }])
})

test("QA: a refused compat RPC registration still sets up the tools and the command", async () => {
  // given / when
  const host = await fixture({ failCompat: true })

  // then
  expect(host.tools().map(({ name }) => name)).toEqual(["todo", "create_goal", "update_goal", "get_goal"])
  expect(host.commands().map(({ name }) => name)).toEqual(["goal"])
  expect(host.warnings.map((error) => error instanceof Error && error.message)).toEqual(["rpc id already registered"])
})
