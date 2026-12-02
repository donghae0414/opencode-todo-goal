import { expect, test } from "bun:test"
import type { ToolContext } from "@opencode/plugin/promise/tool"
import { setupTodo } from "../../src/server.ts"
import { formatSummary } from "../../src/todo/rendering.ts"
import type { TodoOpEntry, TodoPhase, TodoStatus } from "../../src/todo/state.ts"
import promptFixture from "../fixtures/pi-prompts.json"
import schemaFixture from "../fixtures/pi-todo-schema.json"
import { createFakeServerContext } from "../helpers/fake-context.ts"
import type { ServerEvent, SessionInfo } from "../helpers/fake-context.ts"

const id = "s" as SessionInfo["id"]
const messageID = "a"
const callContext = {
  sessionID: id, messageID,
  get signal(): AbortSignal { throw new Error("todo must not read the host signal") },
} as ToolContext

async function fixture({ delayed = false }: { readonly delayed?: boolean } = {}) {
  const host = createFakeServerContext()
  host.setSession(id, { id } as SessionInfo)
  const { reader } = await setupTodo(host.context, { boot: "test", clock: host.clock, warn: () => {} })
  const tool = host.tools().find(({ name }) => name === "todo")
  if (!tool) throw new Error("todo is not registered")
  const publish = () => host.deliver({
    type: "session.step.started", data: { sessionID: id, assistantMessageID: messageID },
  } as ServerEvent)
  if (!delayed) await publish()
  return { ...host, tool, publish, exec: (params: TodoOpEntry) => tool.execute(params, callContext), read: () => reader.read(id) }
}

const phase = (name: string, ...tasks: [string, TodoStatus][]): TodoPhase => ({
  name, tasks: tasks.map(([content, status]) => ({ content, status })),
})

test("registers exactly one native todo tool with pi's portable schema and description", async () => {
  // given / when
  const host = await fixture()

  // then
  expect(host.tools().map(({ name, input, description, options }) => ({ name, input, description, options }))).toEqual([{
    name: "todo", input: schemaFixture, description: promptFixture.TODO_TOOL_DESCRIPTION, options: { codemode: false },
  }])
})

test("all operations return the pi summary; init persists phased state and done reports only new completions", async () => {
  // given
  const host = await fixture()
  const a = phase("Foundation", ["A", "in_progress"], ["B", "pending"])
  const c = phase("Verification", ["C", "pending"])
  const steps: [TodoOpEntry, TodoPhase[]][] = [
    [{ op: "init", list: [{ phase: "Foundation", items: ["A", "B"] }, { phase: "Verification", items: ["C"] }] }, [a, c]],
    [{ op: "start", task: "B" }, [phase("Foundation", ["A", "pending"], ["B", "in_progress"]), c]],
    [{ op: "done", task: "B" }, [phase("Foundation", ["A", "in_progress"], ["B", "completed"]), c]],
    [{ op: "drop", phase: "Verification" }, [phase("Foundation", ["A", "in_progress"], ["B", "completed"]), phase("Verification", ["C", "abandoned"])]],
    [{ op: "rm", task: "B" }, [phase("Foundation", ["A", "in_progress"]), phase("Verification", ["C", "abandoned"])]],
    [{ op: "append", phase: "Foundation", items: ["D"] }, [phase("Foundation", ["A", "in_progress"], ["D", "pending"]), phase("Verification", ["C", "abandoned"])]],
    [{ op: "view" }, [phase("Foundation", ["A", "in_progress"], ["D", "pending"]), phase("Verification", ["C", "abandoned"])]],
  ]

  // when / then
  for (const [params, expected] of steps) {
    const result = await host.exec(params)
    expect(result.content).toBe(formatSummary(expected, [], params.op === "view"))
    expect(result.metadata).toMatchObject({ op: params.op, phases: expected, storage: "session", truncated: false })
    expect(await host.read()).toMatchObject({ phases: expected })
    if (params.op === "done") expect(result.metadata?.completedTasks).toEqual([{ phase: "Foundation", content: "B" }])
  }
})

test("an unknown task gets pi's task-N hint and leaves state unchanged", async () => {
  // given
  const host = await fixture()
  await host.exec({ op: "init", items: ["Stable"] })
  const previous = await host.read()

  // when / then
  await expect(host.exec({ op: "done", task: "task-2" })).rejects.toThrow(formatSummary(previous.phases, [
    'Task "task-2" not found. Tasks are referenced by content, not by IDs — pass the task\'s full text from the previous result.',
  ]))
  expect(await host.read()).toEqual(previous)
  expect(host.rpcEmits).toHaveLength(1)
})

test("top-level empty init items reach the operation and preserve the existing list", async () => {
  // given
  const host = await fixture()
  await host.exec({ op: "init", items: ["Stable"] })
  const previous = await host.read()

  // when / then
  await expect(host.exec({ op: "init", items: [] })).rejects.toThrow(formatSummary(previous.phases, ["Missing list for init operation"]))
  expect(await host.read()).toEqual(previous)
  expect(host.rpcEmits).toHaveLength(1)
})

test("five parallel calls wait for the assistant event and each returns its sequential result", async () => {
  // given
  const host = await fixture({ delayed: true })

  // when
  const calls = Promise.all([
    host.exec({ op: "init", items: ["A"] }),
    ...["B", "C", "D", "E"].map((content) => host.exec({ op: "append", phase: "Tasks", items: [content] })),
  ])
  await host.publish()
  const results = await calls

  // then
  expect(results.map(({ metadata }) => metadata?.rev)).toEqual([1, 2, 3, 4, 5])
  for (let i = 0; i < results.length; i++) {
    expect(results[i]?.metadata?.phases).toEqual([
      phase("Tasks", ["A", "in_progress"], ...["B", "C", "D", "E"].slice(0, i).map((content): [string, TodoStatus] => [content, "pending"])),
    ])
  }
  expect(host.rpcEmits.map(({ args }) => args[0])).toEqual(Array(5).fill("changed"))
})

test("init, view and append return revisions 1, 1, 2 without a view notification", async () => {
  // given
  const host = await fixture()

  // when
  const init = await host.exec({ op: "init", items: ["A"] })
  const view = await host.exec({ op: "view" })
  const append = await host.exec({ op: "append", phase: "Tasks", items: ["B"] })

  // then
  expect([init.metadata?.rev, view.metadata?.rev, append.metadata?.rev]).toEqual([1, 1, 2])
  expect(host.rpcEmits.map(({ args }) => args)).toEqual([
    ["changed", { sessionID: id, rev: 1, phases: [phase("Tasks", ["A", "in_progress"])], goal: null, builtinGoalEnabled: false }],
    ["changed", { sessionID: id, rev: 2, phases: [phase("Tasks", ["A", "in_progress"], ["B", "pending"])], goal: null, builtinGoalEnabled: false }],
  ])
})

test("view echoes a legacy list without normalizing its two in-progress tasks", async () => {
  // given
  const host = await fixture()
  host.setMessages(id, [{
    type: "assistant", id: messageID, time: { created: 0, completed: 1 }, agent: "build",
    model: { id: "test", providerID: "test" }, content: [{
      type: "tool", id: "legacy-call", time: { created: 0 }, name: "todowrite", state: {
        status: "completed", content: [{ type: "text", text: "legacy" }],
        input: { todos: phase("Tasks", ["A", "in_progress"], ["B", "in_progress"]).tasks },
      },
    }],
  }] as Parameters<typeof host.setMessages>[1])

  // when
  const result = await host.exec({ op: "view" })

  // then
  expect(result.metadata).toMatchObject({ phases: [phase("Tasks", ["A", "in_progress"], ["B", "in_progress"])] })
  expect(host.rpcEmits).toEqual([])
})

test("QA: storage rejection during done throws with no state change or changed emit", async () => {
  // given
  const host = await fixture()
  await host.exec({ op: "init", items: ["A", "B"] })
  const previous = await host.read()
  host.failNext("storage.set", new Error("write failed"))

  // when / then
  await expect(host.exec({ op: "done", task: "A" })).rejects.toThrow("write failed")
  expect(await host.read()).toEqual(previous)
  expect(host.rpcEmits).toHaveLength(1)
})
