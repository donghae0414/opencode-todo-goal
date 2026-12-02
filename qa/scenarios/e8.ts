import { sessionEvent } from "../lib/e2e-events.ts"
import { check, expectPhases, isSnapshot, openTasks } from "../lib/e2e-host.ts"
import type { QaHost } from "../lib/e2e-host.ts"

export async function e8(host: QaHost) {
  // given
  const session = await host.createSession()
  const own = sessionEvent(session.sessionID)
  await host.plugin()
  const feed = await host.events()
  await host.command(session, 'First call todo with op init, phase Plan and tasks "check inputs" and "write report". Leave these tasks open while gathering evidence. Then check all 40 numbered work items; for every item write a separate numbered file and verify its content one at a time before writing a summary report. Do not claim completion before all files exist.')
  await feed.wait("rpc.opencode-todo-goal.changed", { match: event =>
    own(event) && isSnapshot(event.data) && event.data.goal?.status === "active" && openTasks(event.data.phases).length > 0 })
  const before = await host.todo(session, "beforeRestart")
  check(before.goal?.status === "active" && openTasks(before.phases).length > 0, "restart precondition requires an active goal with open todos")

  // when
  await host.restart()
  await host.events()
  await host.plugin()

  // then
  const after = await host.todo(session, "afterRestart")
  const compat = await host.compat(session, "nativeIndicatorAfterRestart")
  const reason = "The server restarted while the goal was active"
  check(after.goal?.id === before.goal.id && after.goal.status === "paused" && after.goal.reason === reason,
    "todo RPC did not recover the active goal as paused after restart")
  check(compat?.id === before.goal.id && compat.status === "paused" && compat.reason === reason,
    "compat RPC did not expose the restart pause reason")
  expectPhases(after.phases, before.phases)
}
