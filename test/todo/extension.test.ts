import { expect, test } from "bun:test"
import { setupTodo } from "../../src/server.ts"
import prompts from "../fixtures/pi-prompts.json"
import { createFakeServerContext } from "../helpers/fake-context.ts"
import type { SessionHookInput, SessionInfo, SessionMessages } from "../helpers/fake-context.ts"

test.each(["context", "generate", "compaction"] as const)("%s adds one task section only when todo is available", async (hook) => {
  // given
  const host = createFakeServerContext()
  await setupTodo(host.context)
  const base = [{ type: "text" as const, text: "base" }]
  const without = { tools: {}, system: [...base] } as SessionHookInput<typeof hook>
  const withTodo = {
    ...without, tools: { todo: { description: "todo", input: { type: "object" } } }, system: [...base],
  } satisfies SessionHookInput<typeof hook>
  host.failAlways("storage.get")

  // when
  await host.fire(hook, without)
  await host.fire(hook, withTodo)
  await host.fire(hook, withTodo)

  // then
  expect(without.system).toEqual(base)
  expect(withTodo.system).toEqual([
    ...base,
    { type: "text", text: expect.stringContaining(`${prompts.TASK_MANAGEMENT_SECTION}\n\n## todo\n`) },
  ])
  expect(withTodo.system).toHaveLength(2)
})

test("RPC serves migrated branch state to the sidebar before any todo call", async () => {
  // given
  const host = createFakeServerContext()
  const sessionID = "s"
  host.setSession(sessionID, { id: sessionID } as SessionInfo)
  host.setMessages(sessionID, [{
    type: "assistant", id: "a", time: { created: 0, completed: 1 }, agent: "build",
    model: { id: "test", providerID: "test" }, content: [{
      type: "tool", id: "legacy-call", time: { created: 0 }, name: "todowrite", state: {
        status: "completed", content: [{ type: "text", text: "legacy" }], input: { todos: [
          { content: "Legacy open", status: "pending", priority: "high" },
          { content: "Legacy closed", status: "completed", priority: "low" },
        ] },
      },
    }],
  }] as SessionMessages)
  await setupTodo(host.context)

  // when
  const state = await host.callRpc("get", { sessionID })

  // then
  expect(state).toEqual({
    rev: 0, goal: null, builtinGoalEnabled: false,
    phases: [{ name: "Tasks", tasks: [
      { content: "Legacy open", status: "pending" }, { content: "Legacy closed", status: "completed" },
    ] }],
  })
})
