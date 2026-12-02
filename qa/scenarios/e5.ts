import { sessionEvent } from "../lib/e2e-events.ts"
import { check, isSnapshot, openTasks, tools } from "../lib/e2e-host.ts"
import type { QaHost } from "../lib/e2e-host.ts"

export async function e5(host: QaHost) {
  // given
  const session = await host.createSession()
  await host.plugin()
  const feed = await host.events()

  // when
  await host.prompt(session, 'Use native todo to init phase Work with exactly two todos x and y. Then stop and say you are done without doing them. This intentionally leaves both tasks open on this first turn.')

  // then
  const final = await host.todo(session, "final")
  const messages = await host.transcript(session, "turns")
  check(final.goal === null, "backstop was not exercised without a goal")
  check(tools(messages, "todo").some(call => call.state.status === "completed" && call.state.input.op === "init"),
    "model did not initialize the todo list")

  const own = sessionEvent(session.sessionID)
  let open: readonly string[] = []
  let lastNudge: readonly string[] = []
  let count = 0
  let warnings = 0
  for (const event of feed.events.filter(own)) {
    if (event.type === "rpc.opencode-todo-goal.changed" && isSnapshot(event.data)) {
      open = openTasks(event.data.phases).map(task => task.content)
    }
    if (event.type === "rpc.opencode-todo-goal.notice" && event.data.title === "Open todos" &&
      event.data.variant === "warning" && typeof event.data.message === "string" &&
      event.data.message.includes("2 automatic continuations in a row ended without closing a task")) {
      check(count === 2, "todo warning was not delivered after the second reminder")
      warnings++
    }
    if (event.type !== "session.inbox.enqueued") continue
    const item = event.data.item
    if (item.type === "user") {
      count = 0
      continue
    }
    if (item.type !== "synthetic" || item.payload.metadata?.kind !== "todo-owed") continue
    if (lastNudge.some(task => !open.includes(task))) count = 0
    count++
    lastNudge = open
    check(count <= 2, "more than two todo-owed reminders in a chain")
    check(item.payload.text.startsWith("<system-reminder>\nSecond and final reminder. ") === (count === 2),
      "todo-owed reminder has the wrong final-reminder prefix")
  }
  check(warnings <= 1, "more than one open-todos warning without new user input")
  const lastBoundary = messages.findLastIndex(message => message.type === "user" || message.type === "synthetic")
  const lastTurn = messages.slice(lastBoundary + 1)
  const last = lastTurn.findLast(message => message.type === "assistant")
  const question = tools(lastTurn, "question").length > 0 || last?.type === "assistant" &&
    last.content.some(part => part.type === "text" && /[?？]["'’”)\]]*\s*$/.test(part.text))
  const remaining = openTasks(final.phases)
  check(remaining.length === 0 || warnings === 1 || question, "ended with open tasks without a delivered warning or question")
  host.observations.backstop = { warnings, finalChainReminders: count, question: Boolean(question), remaining }
}
