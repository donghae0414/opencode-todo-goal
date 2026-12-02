import { expect, test } from "bun:test"
import { setupTodo } from "../../src/server.ts"
import { createFakeServerContext } from "../helpers/fake-context.ts"
import type { ServerEvent, SessionInfo, SessionMessages } from "../helpers/fake-context.ts"

const session = (id: string, fields: Partial<SessionInfo> = {}): SessionInfo => ({
  id, ...fields,
} as SessionInfo)
const prompt = (id: string): SessionMessages[number] => ({ id, type: "user", text: "work", time: { created: 0 } } as SessionMessages[number])
const assistant = (id: string, content: unknown[] = []): SessionMessages[number] => ({
  id, type: "assistant", time: { created: 0, completed: 1 }, content,
} as SessionMessages[number])
const legacy = (id: string, todos: readonly object[]) => assistant(id, [
  { type: "tool", name: "todowrite", state: { status: "completed", input: { todos }, content: [] } },
])
const idle = (id: string): SessionMessages[number] => ({
  id, type: "idle", time: { created: 1 }, outcome: "succeeded",
} as SessionMessages[number])
const event = (type: ServerEvent["type"], data: object): ServerEvent => ({ type, data } as ServerEvent)

async function fixture({ previousBoot = false }: { readonly previousBoot?: boolean } = {}) {
  const host = createFakeServerContext()
  host.setSession("s", session("s"))
  if (previousBoot) {
    await host.context.storage.set("todo-revert:s", {
      messageID: "p-B", keepRevs: [], stagedMaxRev: 0, boot: "old-boot",
    })
  }
  const warnings: unknown[] = []
  let waiting = Promise.withResolvers<void>()
  const { reader } = await setupTodo(host.context, {
    boot: "this-boot", warn: (error) => { warnings.push(error) },
    clock: {
      ...host.clock,
      setTimeout(fn, ms) {
        const timer = host.clock.setTimeout(fn, ms)
        waiting.resolve()
        return timer
      },
    },
  })
  const tool = host.tools().find(({ name }) => name === "todo")
  if (!tool) throw new Error("todo tool was not registered")
  const exec = (input: object, messageID = "z-assistant", sessionID = "s") =>
    tool.execute(input, { sessionID, messageID } as Parameters<typeof tool.execute>[1])
  const read = (sessionID = "s") => host.callRpc("get", { sessionID })
  const id = "s" as Parameters<typeof reader.read>[0]
  const turn = async (messageID: string, promptID: string) => {
    await host.deliver(event("session.inbox.delivered", { sessionID: id, inboxID: promptID }))
    await host.deliver(event("session.step.started", { sessionID: id, assistantMessageID: messageID }))
  }
  const log = (type: ServerEvent["type"], data: object = {}) => host.deliver(event(type, { sessionID: id, ...data }))
  const stage = (messageID: string) => host.setSession(id, session(id, { revert: { messageID } } as Partial<SessionInfo>))
  const unstage = () => host.setSession(id, session(id))
  const waitUntilBlocked = async () => {
    await waiting.promise
    waiting = Promise.withResolvers<void>()
  }
  return { ...host, exec, read, reader, warnings, id, turn, log, stage, unstage, waitUntilBlocked }
}

const addC = { op: "append", phase: "Tasks", items: ["C"] }
const changed = (host: Awaited<ReturnType<typeof fixture>>) => host.rpcEmits.map(({ args }) => args)
const taskList = (includeB: boolean) => [{
  name: "Tasks",
  tasks: [
    { content: "A", status: "in_progress" },
    ...(includeB ? [{ content: "B", status: "pending" }] : []),
    { content: "C", status: "pending" },
  ],
}]

async function writeTwoTurns(host: Awaited<ReturnType<typeof fixture>>) {
  await host.turn("a-A", "p-A")
  await host.exec({ op: "init", items: ["A"] }, "a-A")
  await host.turn("a-B", "p-B")
  await host.exec({ op: "append", phase: "Tasks", items: ["B"] }, "a-B")
}

test("F-A: Full session fork through idle inherits the open list", async () => {
  // given
  const host = await fixture()
  host.setMessages("s", [prompt("q"), assistant("z-assistant"), idle("last-idle")])
  host.emit(event("session.inbox.delivered", { sessionID: "s", inboxID: "q" }))
  host.emit(event("session.step.started", { sessionID: "s", assistantMessageID: "z-assistant" }))
  await host.exec({ op: "init", items: ["Keep me"] })
  host.setSession("child", session("child", {
    fork: { sessionID: "s", boundary: { type: "through", messageID: "last-idle" } },
  } as Partial<SessionInfo>))
  host.setMessages("child", [prompt("copy_2"), assistant("copy_6"), idle("copy_10")])

  // when
  await host.fire("fork", { sessionID: "child" } as Parameters<typeof host.fire<"fork">>[1])

  // then
  expect(await host.read("child")).toMatchObject({
    rev: 1, phases: [{ name: "Tasks", tasks: [{ content: "Keep me", status: "in_progress" }] }],
  })
})

test("F-B: undoing the latest legacy snapshot restores earlier open work", async () => {
  // given
  const host = await fixture()
  host.setMessages("s", [
    prompt("first"), legacy("a", [{ content: "Still open", status: "custom" }, { content: "Dropped", status: "cancelled" }]),
    prompt("second"), legacy("b", [{ content: "Finished", status: "completed" }]),
  ])
  expect(await host.read()).toMatchObject({
    phases: [{ name: "Tasks", tasks: [{ content: "Finished", status: "completed" }] }],
  })

  // when
  host.setSession("s", session("s", { revert: { messageID: "second" } } as Partial<SessionInfo>))
  host.emit(event("session.revert.staged", { sessionID: "s", revert: { messageID: "second" } }))

  // then
  expect(await host.read()).toMatchObject({
    phases: [{ name: "Tasks", tasks: [
      { content: "Still open", status: "pending" }, { content: "Dropped", status: "abandoned" },
    ] }],
  })
  expect(await host.reader.openTasks(host.id)).toEqual([
    { phase: "Tasks", content: "Still open" },
  ])
})

test("staged and committed undo both expose A, even after compaction hides it", async () => {
  // given
  const host = await fixture()
  await writeTwoTurns(host)
  host.setMessages(host.id, [])

  // when
  host.stage("p-B")
  await host.log("session.revert.staged", { revert: { messageID: "p-B" } })
  const staged = await host.read()
  host.unstage()
  await host.log("session.revert.committed", { to: "p-B" })

  // then
  const a = { rev: 1, phases: [{ name: "Tasks", tasks: [{ content: "A", status: "in_progress" }] }] }
  expect(staged).toMatchObject(a)
  expect(await host.read()).toMatchObject(a)
})

test.each([
  ["committed", false],
  ["cleared", true],
] as const)("append after host has %s a revert waits for projection", async (outcome, includeB) => {
  // given
  const host = await fixture()
  await writeTwoTurns(host)
  host.stage("p-B")
  await host.log("session.revert.staged", { revert: { messageID: "p-B" } })
  host.unstage()

  // when
  const call = host.exec(addC, "a-C")
  await host.waitUntilBlocked()
  await host.log(`session.revert.${outcome}`, { to: "p-B" })
  await host.turn("a-C", "p-C")

  // then
  expect((await call).metadata).toMatchObject({ rev: 3, phases: taskList(includeB) })
  expect(await host.read()).toMatchObject({ rev: 3, phases: taskList(includeB) })
})

test("append cannot pass the step barrier when stage and commit are both delayed", async () => {
  // given
  const host = await fixture()
  await writeTwoTurns(host)

  // when
  const call = host.exec(addC, "a-C")
  await host.waitUntilBlocked()
  expect(changed(host)).toHaveLength(2)
  await host.log("session.revert.staged", { revert: { messageID: "p-B" } })
  await host.log("session.revert.committed", { to: "p-B" })
  await host.turn("a-C", "p-C")

  // then
  expect((await call).metadata).toMatchObject({ rev: 3, phases: taskList(false) })
})

test("an unresolved revert times out without writing; append retries after commit", async () => {
  // given
  const host = await fixture()
  await writeTwoTurns(host)
  host.stage("p-B")
  await host.log("session.revert.staged", { revert: { messageID: "p-B" } })
  host.unstage()

  // when
  const call = host.exec(addC, "a-C")
  await host.waitUntilBlocked()
  await host.clock.advance(2000)

  // then
  await expect(call).rejects.toThrow("todo state is still settling after a revert; retry the call")
  expect(changed(host)).toHaveLength(2)
  await host.log("session.revert.committed", { to: "p-B" })
  await host.turn("a-C", "p-C")
  expect((await host.exec(addC, "a-C")).metadata).toMatchObject({ rev: 3, phases: taskList(false) })
})

test("unsettled RPC falls back to the recorded cut, but the goal-gate read rejects", async () => {
  // given
  const host = await fixture()
  await writeTwoTurns(host)
  host.stage("p-B")
  await host.log("session.revert.staged", { revert: { messageID: "p-B" } })
  host.unstage()

  // when
  const display = host.read()
  await host.waitUntilBlocked()
  await host.clock.advance(2000)
  const gate = host.reader.openTasks(host.id)
  await host.waitUntilBlocked()
  await host.clock.advance(2000)

  // then
  expect(await display).toMatchObject({ rev: 1, phases: [{ name: "Tasks", tasks: [{ content: "A", status: "in_progress" }] }] })
  await expect(gate).rejects.toThrow("todo state is still settling after a revert; retry the call")
})

test("session deletion removes its message log, history and staged revert", async () => {
  // given
  const host = await fixture()
  await writeTwoTurns(host)
  host.stage("p-B")
  await host.log("session.revert.staged", { revert: { messageID: "p-B" } })
  await host.context.storage.set("todo-hist:another", { entries: [], rev: 0 })

  // when
  await host.log("session.deleted")

  // then
  expect([...host.store.keys()]).toEqual(["todo-hist:another"])
})

test("startup retires a prior-boot revert with no staged host revert", async () => {
  // given
  const host = await fixture({ previousBoot: true })
  await host.turn("a-C", "p-C")

  // when
  const result = await host.exec(addC, "a-C")

  // then
  expect(result.metadata).toMatchObject({
    rev: 1, phases: [{ name: "Tasks", tasks: [{ content: "C", status: "in_progress" }] }],
  })
  expect(host.store.has("todo-revert:s")).toBe(false)
})

test.each(["before", "through"] as const)("fork %s copies only its settled prefix and child undo uses copied IDs", async (mode) => {
  // given
  const host = await fixture()
  await writeTwoTurns(host)
  host.setMessages(host.id, [prompt("p-A"), assistant("a-A"), prompt("p-B"), assistant("a-B")])
  const type = { type: mode, messageID: "a-B" }
  host.setSession("child", session("child", { fork: { sessionID: "s", boundary: type } } as Partial<SessionInfo>))
  host.setMessages("child", [
    prompt("copy_2"), assistant("copy_6"), prompt("copy_9"), ...(mode === "through" ? [assistant("copy_10")] : []),
  ])

  // when
  await host.fire("fork", { sessionID: "child" } as Parameters<typeof host.fire<"fork">>[1])
  const inherited = await host.read("child")
  host.setSession("child", session("child", { revert: { messageID: "copy_9" } } as Partial<SessionInfo>))

  // then
  expect(inherited).toMatchObject({ rev: mode === "through" ? 2 : 1 })
  expect(await host.read("child")).toMatchObject({
    rev: 1, phases: [{ name: "Tasks", tasks: [{ content: "A", status: "in_progress" }] }],
  })
  expect(await host.read()).toMatchObject({ rev: 2 })
})

test("storage rejection in event and fork hooks warns without breaking later calls", async () => {
  // given
  const host = await fixture()
  host.setSession("child", session("child", {
    fork: { sessionID: "s", boundary: { type: "through", messageID: "idle" } },
  } as Partial<SessionInfo>))
  host.failNext("storage.get", new Error("event storage unavailable"), 2)

  // when
  await host.log("session.step.started", { assistantMessageID: "failed" })
  await host.fire("fork", { sessionID: "child" } as Parameters<typeof host.fire<"fork">>[1])
  await host.turn("a-C", "p-C")

  // then
  expect(host.warnings.map((error) => error instanceof Error && error.message)).toEqual([
    "event storage unavailable", "event storage unavailable",
  ])
  expect((await host.exec(addC, "a-C")).metadata).toMatchObject({ rev: 1 })
})
