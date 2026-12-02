import { sessionEvent } from "../lib/e2e-events.ts"
import { check, isRecord } from "../lib/e2e-host.ts"
import type { QaHost } from "../lib/e2e-host.ts"

export async function e6(host: QaHost) {
  // given
  const session = await host.createSession()
  await host.plugin()
  const feed = await host.events()
  const own = sessionEvent(session.sessionID)
  await host.command(session, Array.from({ length: 24 }, (_, i) =>
    `Step ${i + 1}: write and independently verify a file named item-${i + 1}.txt containing ${i + 1}.`).join(" "))
  await feed.wait("session.step.started", { match: own })
  check((await host.todo(session, "beforeInterrupt")).goal?.status === "active", "long goal was inactive before interrupt")

  // when
  const after = feed.events.length
  await host.client.session.interrupt({ sessionID: session.sessionID }, host.options)

  // then
  await feed.wait("session.execution.interrupted", { after, match: event =>
    own(event) && event.type === "session.execution.interrupted" && event.data.reason === "user" })
  await feed.wait("rpc.opencode-todo-goal.notice", { after, match: event =>
    own(event) && isRecord(event.data) && "message" in event.data && event.data.message === "Goal paused: Stopped by the user" })
  const result = await host.todo(session, "afterInterrupt")
  check(result.goal?.status === "paused" && result.goal.reason === "Stopped by the user", "goal did not pause on user interrupt")
}
