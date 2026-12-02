import { check, expectPhases, tools } from "../lib/e2e-host.ts"
import type { QaHost } from "../lib/e2e-host.ts"

export async function e1(host: QaHost) {
  // given
  const session = await host.createSession()
  await host.plugin()
  await host.events()

  // when
  await host.prompt(session, "Use the native todo tool: init phases Plan [a, b] and Build [c]; then start b; then done b; then view. Use exactly those names and issue the four operations sequentially, waiting for each result before the next. Do not change the todos again.")

  // then
  const snapshot = await host.todo(session, "final")
  const messages = await host.transcript(session, "turn")
  const calls = tools(messages, "todo")
  check(calls.map(call => call.state.status === "completed" && call.state.input.op).join(",") === "init,start,done,view",
    "expected four successful native todo tool parts in order")
  expectPhases(snapshot.phases, [
    { name: "Plan", tasks: [{ content: "a", status: "in_progress" }, { content: "b", status: "completed" }] },
    { name: "Build", tasks: [{ content: "c", status: "pending" }] },
  ])
}
