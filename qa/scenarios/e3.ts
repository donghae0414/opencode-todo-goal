import { sessionEvent } from "../lib/e2e-events.ts"
import { check, expectPhases } from "../lib/e2e-host.ts"
import type { QaHost } from "../lib/e2e-host.ts"

function phase(content: string) {
  return [{ name: "Plan", tasks: [{ content, status: "in_progress" as const }] }]
}

export async function e3(host: QaHost) {
  // given
  const session = await host.createSession()
  await host.plugin()
  const feed = await host.events()
  const init = (content: string) => host.prompt(session,
    `Call native todo exactly once with {"op":"init","list":[{"phase":"Plan","items":["${content}"]}]}. Do not make any other tool calls.`)
  await init("A")
  expectPhases((await host.todo(session, "firstTurn")).phases, phase("A"))
  const second = await init("B")
  expectPhases((await host.todo(session, "secondTurn")).phases, phase("B"))
  await host.transcript(session, "beforeRevert")

  // when
  const after = feed.events.length
  await host.client.session.revert.stage({ sessionID: session.sessionID, messageID: second.id }, host.options)

  // then
  await feed.wait("session.revert.staged", { after, match: sessionEvent(session.sessionID) })
  expectPhases((await host.todo(session, "staged")).phases, phase("A"))
  await host.prompt(session, "Reply OK without calling any tools, and do not change any todos.")
  await feed.wait("session.revert.committed", { after, match: sessionEvent(session.sessionID) })
  const committed = await host.client.session.get({ sessionID: session.sessionID }, host.options)
  check(!committed.revert, "host revert was not committed by the new prompt")
  const snapshot = await host.todo(session, "committed")
  await host.transcript(session, "afterRevert")
  expectPhases(snapshot.phases, phase("A"))
}
