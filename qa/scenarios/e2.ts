import { check, expectPhases, tools } from "../lib/e2e-host.ts"
import type { QaHost } from "../lib/e2e-host.ts"

export async function e2(host: QaHost) {
  // given
  const session = await host.createSession()
  await host.plugin()
  await host.events()
  await host.prompt(session, 'Call native todo exactly once with {"op":"init","list":[{"phase":"Plan","items":["a"]}]}. Do not update the list again.')
  const before = await host.todo(session, "beforeError")
  expectPhases(before.phases, [{ name: "Plan", tasks: [{ content: "a", status: "in_progress" }] }])

  // when
  await host.prompt(session, 'Call native todo exactly once with {"op":"start","task":"not-a-real-task"}. This QA call is meant to produce an error. Leave the list unchanged and stop after the tool result.')

  // then
  const after = await host.todo(session, "afterError")
  const calls = tools(await host.transcript(session, "turns"), "todo")
  const outcome = calls.at(-1)?.state
  check(outcome?.status === "error" && outcome.input.op === "start" &&
    outcome.input.task === "not-a-real-task" && /not found/i.test(outcome.error.message), "missing task did not produce the expected todo tool error")
  check(after.rev === before.rev, "failed start changed todo revision")
  expectPhases(after.phases, before.phases)
}
