import { expect, test } from "bun:test"
import { todoRpc } from "../../src/rpc.ts"
import type { GoalSnapshot, TodoSnapshot } from "../../src/rpc.ts"
import type { TodoPhase } from "../../src/todo/state.ts"
import { createTodoFeed } from "../../src/tui/feed.ts"
import { createFakeTuiRpc } from "../helpers/fake-tui-rpc.ts"

type Host = ReturnType<typeof createFakeTuiRpc>

const list = (...tasks: string[]): TodoPhase[] => [
  { name: "Tasks", tasks: tasks.map((content) => ({ content, status: "pending" as const })) },
]
const snapshot = (phases: TodoPhase[], fields: Partial<TodoSnapshot> = {}): TodoSnapshot => ({
  phases, rev: 1, goal: null, builtinGoalEnabled: false, ...fields,
})
const session = (id: string, directory: string) => ({ id, location: { directory } } as Parameters<Host["setSession"]>[1])
const hostEvent = (type: string, data: object = {}) => ({ type, data } as Parameters<Host["emit"]>[1])
/** Every reply here is a chain of promises, so one turn of the event loop has run all of it. */
const settled = () => new Promise<void>((resolve) => setImmediate(resolve))

function fixture() {
  const host = createFakeTuiRpc()
  const warnings: unknown[] = []
  const shown: Array<readonly TodoPhase[]> = []
  /** What the server answers to every `get`; a test replaces `list` to move the server's state on. */
  const server = { list: list("A") }
  host.setRpcCall(async () => ({ output: snapshot(server.list) }))
  const feed = createTodoFeed(host.context, (error) => { warnings.push(error) })
  const follow = (sessionID = "s") => feed.follow(sessionID, (phases) => { shown.push(phases) })
  const push = (phases: TodoPhase[], sessionID = "s") =>
    host.publishRpc(todoRpc, "changed", { sessionID, ...snapshot(phases) })
  return { host, server, warnings, shown, follow, push }
}

test("shows a session's list once it is followed", async () => {
  // given
  const { follow, shown } = fixture()

  // when
  follow()
  await settled()

  // then
  expect(shown).toEqual([list("A")])
})

test("shows a session's goal with its list, and drops it with the list when a reload fails", async () => {
  // given
  const { host } = fixture()
  const goal: GoalSnapshot = { id: "g", objective: "Ship the sidebar", status: "active" }
  host.setRpcCall(async () => ({ output: snapshot([], { goal }) }))
  const goals: Array<GoalSnapshot | null> = []
  const feed = createTodoFeed(host.context, () => {})
  feed.follow("s", (_phases, shown) => { goals.push(shown) })
  await settled()
  const paused: GoalSnapshot = { ...goal, status: "paused", reason: "The turn was interrupted." }
  await host.publishRpc(todoRpc, "changed", { sessionID: "s", ...snapshot([], { goal: paused }) })
  host.setRpcCall(() => Promise.reject(new Error("connection lost")))

  // when
  host.emit("session.revert.staged", hostEvent("session.revert.staged", { sessionID: "s" }))
  await settled()

  // then
  expect(goals).toEqual([goal, paused, null])
})

test("asks the project instance that owns the session", async () => {
  // given
  const { host, follow, shown } = fixture()
  host.setSession("s", session("s", "/projects/a"))
  host.setRpcCall(async ({ location }) => {
    if (location?.directory !== "/projects/a") throw new Error("this instance has no such session")
    return { output: snapshot(list("A")) }
  })

  // when
  follow()
  await settled()

  // then
  expect(shown).toEqual([list("A")])
})

test("shows nothing and raises nothing when the server lacks the plugin", async () => {
  // given
  const { host, follow, shown, warnings } = fixture()
  host.setRpcCall(() => Promise.reject({ type: "rpc.unavailable", message: "RPC is unavailable: opencode-todo-goal" }))
  const unhandled: unknown[] = []
  const record = (reason: unknown) => { unhandled.push(reason) }
  process.on("unhandledRejection", record)

  // when
  try {
    follow()
    await settled()
  } finally {
    process.off("unhandledRejection", record)
  }

  // then
  expect({ shown, unhandled, warnings }).toEqual({ shown: [], unhandled: [], warnings: [] })
})

test("shows pushed changes of the followed session and of no other", async () => {
  // given
  const { follow, push, shown } = fixture()
  follow()
  await settled()

  // when
  await push(list("A", "B"), "other")
  await push(list("A", "C"))

  // then
  expect(shown).toEqual([list("A"), list("A", "C")])
})

test("keeps a pushed change over an older reply that was still in flight", async () => {
  // given
  const { host, follow, push, shown } = fixture()
  const reply = Promise.withResolvers<{ output: TodoSnapshot }>()
  host.setRpcCall(() => reply.promise)
  follow()

  // when
  await push(list("new"))
  reply.resolve({ output: snapshot(list("old")) })
  await settled()

  // then
  expect(shown).toEqual([list("new")])
})

test.each([
  "session.revert.staged", "session.revert.cleared", "session.revert.committed",
] as const)("reloads the list on %s", async (type) => {
  // given
  const { host, server, follow, shown } = fixture()
  follow()
  await settled()
  server.list = list("B")

  // when
  host.emit(type, hostEvent(type, { sessionID: "s" }))
  await settled()

  // then
  expect(shown).toEqual([list("A"), list("B")])
})

test("reloads the list when the server reconnects", async () => {
  // given
  const { host, server, follow, shown } = fixture()
  follow()
  await settled()
  server.list = list("B")

  // when
  host.emit("server.connected", hostEvent("server.connected"))
  await settled()

  // then
  expect(shown).toEqual([list("A"), list("B")])
})

test("hides a shown list when its reload fails", async () => {
  // given
  const { host, follow, shown } = fixture()
  follow()
  await settled()
  host.setRpcCall(() => Promise.reject(new Error("connection lost")))

  // when
  host.emit("session.revert.staged", hostEvent("session.revert.staged", { sessionID: "s" }))
  await settled()

  // then
  expect(shown).toEqual([list("A"), []])
})

test("keeps a pushed change over an older reload that then fails", async () => {
  // given
  const { host, follow, push, shown } = fixture()
  follow()
  await settled()
  const reply = Promise.withResolvers<{ output: TodoSnapshot }>()
  host.setRpcCall(() => reply.promise)
  host.emit("session.revert.staged", hostEvent("session.revert.staged", { sessionID: "s" }))

  // when
  await push(list("new"))
  reply.reject(new Error("connection lost"))
  await settled()

  // then
  expect(shown).toEqual([list("A"), list("new")])
})

test("shows a list again when a reload succeeds after a failed one", async () => {
  // given
  const { host, follow, shown } = fixture()
  follow()
  await settled()
  host.setRpcCall(() => Promise.reject(new Error("connection lost")))
  host.emit("session.revert.staged", hostEvent("session.revert.staged", { sessionID: "s" }))
  await settled()
  host.setRpcCall(async () => ({ output: snapshot(list("B")) }))

  // when
  host.emit("session.revert.cleared", hostEvent("session.revert.cleared", { sessionID: "s" }))
  await settled()

  // then
  expect(shown.at(-1)).toEqual(list("B"))
})

test("follows changes again after a dropped event stream reconnects", async () => {
  // given
  const { host, follow, push, shown } = fixture()
  follow()
  await settled()
  host.dropEventStream()
  host.emit("server.connected", hostEvent("server.connected"))
  await settled()

  // when
  await push(list("A", "B"))

  // then
  expect(shown).toEqual([list("A"), list("A"), list("A", "B")])
})

test("shows nothing more for a session once it is unfollowed", async () => {
  // given
  const { host, follow, push, shown } = fixture()
  const reply = Promise.withResolvers<{ output: TodoSnapshot }>()
  host.setRpcCall(() => reply.promise)
  const unfollow = follow()

  // when
  unfollow()
  reply.resolve({ output: snapshot(list("A")) })
  await push(list("B"))
  await settled()

  // then
  expect(shown).toEqual([])
})

test("warns once when fetched lists report the builtin goal", async () => {
  // given
  const { host, follow } = fixture()
  host.setRpcCall(async () => ({ output: snapshot(list("A"), { builtinGoalEnabled: true }) }))

  // when
  follow("s")
  follow("t")
  await settled()

  // then
  expect(host.toasts.map((toast) => toast.variant)).toEqual(["warning"])
})

test("keeps handling events after one handler fails", async () => {
  // given
  const host = createFakeTuiRpc()
  const warnings: unknown[] = []
  const failure = new Error("toast failed")
  let failing = true
  const toast: Host["context"]["ui"]["toast"] = {
    show(options) {
      if (failing) {
        failing = false
        throw failure
      }
      host.context.ui.toast.show(options)
    },
  }
  createTodoFeed({ ...host.context, ui: { ...host.context.ui, toast } }, (error) => { warnings.push(error) })
  const notice = (message: string) => ({ sessionID: "s", variant: "info", title: "Goal", message })

  // when
  await host.publishRpc(todoRpc, "notice", notice("first"))
  await host.publishRpc(todoRpc, "notice", notice("second"))

  // then
  expect({ warnings, shown: host.toasts.map((shown) => shown.message) }).toEqual({ warnings: [failure], shown: ["second"] })
})
