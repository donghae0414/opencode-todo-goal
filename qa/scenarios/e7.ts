import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { check } from "../lib/e2e-host.ts"
import type { QaHost } from "../lib/e2e-host.ts"

export async function e7(host: QaHost) {
  // given
  const projectA = join(host.env.root, "projects", "a")
  const projectB = join(host.env.root, "projects", "b")
  await mkdir(projectA, { recursive: true })
  await writeFile(join(projectA, "opencode.json"), JSON.stringify({ plugins: ["-opencode.goal"] }))
  const a = await host.createSession(projectA)
  const b = await host.createSession(projectB)
  await host.plugin(projectA)
  await host.plugin(projectB)
  await host.events()
  await Promise.all([host.idle(a), host.idle(b)])

  // when
  const [snapshotA, snapshotB] = await Promise.all([host.todo(a, "projectA"), host.todo(b, "projectB")])

  // then
  check(!snapshotA.builtinGoalEnabled && snapshotB.builtinGoalEnabled,
    "builtinGoalEnabled did not distinguish the two project configurations on one server")
}
