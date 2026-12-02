import { join } from "node:path"
import { check, isSnapshot, openTasks, tools } from "../lib/e2e-host.ts"
import type { QaHost } from "../lib/e2e-host.ts"

export async function e4(host: QaHost) {
  // given
  const session = await host.createSession()
  await host.plugin()
  const feed = await host.events()

  // when
  await host.command(session, "Step 1: create done.txt containing ok. Step 2: append a second line verified. Track the two steps in a todo list with tasks named exactly Step 1 and Step 2. In your first reply do and mark done only Step 1, then end your turn. Do not append the second line until the automatic continuation arrives. Then do and mark done Step 2, verify the file, and complete the goal.")
  await host.idle(session)

  // then
  const snapshot = await host.todo(session, "final")
  const messages = await host.transcript(session, "goal")
  const synthetic = messages.filter(message => message.type === "synthetic" && message.metadata?.source === "opencode-todo-goal")
  const [kickoff, continuation] = synthetic
  check(kickoff?.type === "synthetic" && continuation?.type === "synthetic" &&
    kickoff.description?.startsWith("Goal: ") && continuation.description === undefined &&
    kickoff.metadata?.goalID === continuation.metadata?.goalID, "goal finished or stopped without a separate goal-tagged continuation")
  const continued = feed.events.findIndex(event =>
    event.type === "session.inbox.enqueued" && event.data.inboxID === continuation.id)
  check(continued !== -1 && feed.events.slice(0, continued).some(event =>
    event.type === "rpc.opencode-todo-goal.changed" && isSnapshot(event.data) &&
    event.data.goal?.id === snapshot.goal?.id && event.data.goal?.status === "active"),
  "no active goal snapshot preceded the automatic continuation")
  const start = messages.indexOf(kickoff)
  const next = messages.indexOf(continuation)
  check(messages.slice(start + 1, next).some(message => message.type === "assistant" && message.finish === "stop") &&
    !messages.some(message => message.type === "user"), "continuation did not follow a finished first turn without user input")
  const done = (round: typeof messages) => tools(round, "todo").flatMap(tool =>
    tool.state.status === "completed" && tool.state.input.op === "done" ? [tool.state.input.task] : [])
  const first = done(messages.slice(start + 1, next))
  const later = done(messages.slice(next + 1))
  check(first.includes("Step 1") && !first.includes("Step 2") && later.includes("Step 2"),
    "the two tracked steps were not completed across the first and a later turn")
  check(snapshot.goal?.status === "complete" && openTasks(snapshot.phases).length === 0, "goal did not complete with all todos closed")
  const file = Bun.file(join(host.env.work, "done.txt"))
  check(await file.exists(), "done.txt was not created")
  const text = await file.text()
  host.observations.file = text
  check(text === "ok\nverified\n" || text === "ok\nverified", "done.txt does not contain exactly ok and verified")
}
