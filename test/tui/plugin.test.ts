import { expect, test } from "bun:test"
import { todoRpc } from "../../src/rpc.ts"
import tui from "../../src/tui.tsx"
import { createFakeTuiRpc } from "../helpers/fake-tui-rpc.ts"

type Host = ReturnType<typeof createFakeTuiRpc>

/** One TUI launch: the plugin set up on a fresh host. Setting it up again on the same host is a plugin reload. */
async function launch(host: Host = createFakeTuiRpc()) {
  const cleanup = await tui.setup(host.context as never)
  if (!cleanup) throw new Error("the plugin returned no cleanup")
  return { host, cleanup }
}

const change = (builtinGoalEnabled: boolean) => ({ sessionID: "s", phases: [], rev: 1, goal: null, builtinGoalEnabled })
const notice = { sessionID: "s", variant: "warning", title: "Goal paused", message: "The turn was interrupted." } as const

/** A server whose plugin reports an enabled builtin goal to every TUI connected to it. */
function serverWithBuiltinGoal() {
  const connected = new Set<Host>()
  return {
    connected,
    async report() {
      for (const host of connected) await host.publishRpc(todoRpc, "changed", change(true))
    },
  }
}

test("claims one place, appended to the sidebar content", async () => {
  // given / when
  const { host } = await launch()

  // then
  expect(host.slots.map(({ render: _render, ...placement }) => placement)).toEqual([{ append: "sidebar.content" }])
})

test("shows a pushed notice as a toast for its session", async () => {
  // given
  const { host } = await launch()

  // when
  await host.publishRpc(todoRpc, "notice", notice)

  // then
  expect(host.toasts).toEqual([notice])
})

test("stops showing notices once the plugin is cleaned up", async () => {
  // given
  const { host, cleanup } = await launch()

  // when
  await cleanup()
  await host.publishRpc(todoRpc, "notice", notice)

  // then
  expect(host.toasts).toEqual([])
})

test("warns about the builtin goal once however often a launch hears of it", async () => {
  // given
  const server = serverWithBuiltinGoal()
  const { host } = await launch()
  server.connected.add(host)

  // when
  await server.report()
  await server.report()
  await server.report()

  // then
  expect(host.toasts.map((toast) => toast.variant)).toEqual(["warning"])
})

test("says nothing about the builtin goal while it is off", async () => {
  // given
  const { host } = await launch()

  // when
  await host.publishRpc(todoRpc, "changed", change(false))

  // then
  expect(host.toasts).toEqual([])
})

test("warns each of two successive launches once against one server", async () => {
  // given
  const server = serverWithBuiltinGoal()
  const first = await launch()
  server.connected.add(first.host)
  await server.report()
  await first.cleanup()
  server.connected.delete(first.host)

  // when
  const second = await launch()
  server.connected.add(second.host)
  await server.report()

  // then
  expect([first.host.toasts.length, second.host.toasts.length]).toEqual([1, 1])
})

test("does not warn again after the plugin reloads within one launch", async () => {
  // given
  const server = serverWithBuiltinGoal()
  const { host, cleanup } = await launch()
  server.connected.add(host)
  await server.report()
  await cleanup()

  // when
  await launch(host)
  await server.report()

  // then
  expect(host.toasts).toHaveLength(1)
})
