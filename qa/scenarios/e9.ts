import { check } from "../lib/e2e-host.ts"
import type { QaHost } from "../lib/e2e-host.ts"

export async function e9(host: QaHost) {
  // given
  const session = await host.createSession()
  await host.plugin()
  await host.events()
  const objective = "Draft and verify 24 numbered release-check files. Each file must use its own numbered checklist and report. Do not mark the goal complete before all files exist."

  // when / then: invoke the public session command route used by the native goal UI.
  await host.command(session, objective)
  const created = await host.compat(session, "set")
  check(created?.status === "active" && created.objective === objective, "setting /goal did not create an active native goal")

  await host.command(session, "pause")
  const paused = await host.compat(session, "pause")
  check(paused?.id === created.id && paused.status === "paused" && paused.reason === "Paused by the user", "/goal pause did not pause the same goal")

  await host.command(session, "resume")
  const resumed = await host.compat(session, "resume")
  check(resumed?.id === created.id && resumed.status === "active", "/goal resume did not reactivate the same goal")

  await host.command(session, "clear")
  check(await host.compat(session, "clear") === null, "/goal clear did not remove the native goal")
}
