import { mkdir, readFile, readdir } from "node:fs/promises"
import { join, resolve } from "node:path"
import { assertEvidenceSafe, createQaEnv, writeEvidence } from "./lib/qa-env.ts"
import { TodoUnavailable } from "./lib/e2e-events.ts"
import { QaHost } from "./lib/e2e-host.ts"
import { e1 } from "./scenarios/e1.ts"
import { e2 } from "./scenarios/e2.ts"
import { e3 } from "./scenarios/e3.ts"
import { e4 } from "./scenarios/e4.ts"
import { e5 } from "./scenarios/e5.ts"
import { e6 } from "./scenarios/e6.ts"
import { e7 } from "./scenarios/e7.ts"
import { e8 } from "./scenarios/e8.ts"
import { e9 } from "./scenarios/e9.ts"

const scenarios = { E1: e1, E2: e2, E3: e3, E4: e4, E5: e5, E6: e6, E7: e7, E8: e8, E9: e9 } as const
type ID = keyof typeof scenarios
type Attempt = {
  readonly pass: boolean
  readonly reason?: string
  readonly receipt: string
  readonly unavailable: boolean
}
const suiteDir = join(".omo/evidence/e2e", new Date().toISOString().replaceAll(":", "-"))
const spec = process.env.QA_PLUGIN_SPEC ?? resolve(import.meta.dir, "..")
const shutdown = new AbortController()
const suiteSignal = AbortSignal.any([shutdown.signal, AbortSignal.timeout(30 * 60_000)])
let secretsFound = false
let leftoverProcesses = 0
let cleanupFailed = false

function describe(error: unknown) {
  return error instanceof Error ? error.message : "unknown QA failure"
}

function scan(path: string, text: string) {
  try {
    assertEvidenceSafe(path, text)
  } catch (error) {
    secretsFound = true
    throw error
  }
}

async function save(path: string, entry: unknown) {
  const text = JSON.stringify(entry, null, 2) + "\n"
  scan(path, text)
  await writeEvidence(path, text)
}

async function attempt(id: ID, index: number, signal: AbortSignal): Promise<Attempt> {
  const receipt = join(suiteDir, `${id}-attempt-${index}.json`)
  const pluginSpec = id === "E1" || id === "E2" || id === "E3" ? { package: spec, options: { backstop: false } } : spec
  let env: Awaited<ReturnType<typeof createQaEnv>> | undefined
  let host: QaHost | undefined
  let cleanup: Awaited<ReturnType<NonNullable<typeof env>["stop"]>> | undefined
  let reason: string | undefined
  let unavailable = false
  try {
    signal.throwIfAborted()
    env = await createQaEnv({ pluginSpec, ...(id === "E7" ? { plugins: [pluginSpec] } : {}) })
    signal.throwIfAborted()
    host = new QaHost(env, signal)
    await scenarios[id](host)
  } catch (error) {
    unavailable = error instanceof TodoUnavailable
    reason = signal.aborted ? "scenario deadline exceeded or suite interrupted" : describe(error)
  } finally {
    try {
      await host?.close()
    } finally {
      try {
        cleanup = await env?.stop()
      } catch (error) {
        cleanupFailed = true
        const failure = describe(error)
        leftoverProcesses += Number(/^(\d+) marked QA processes/.exec(failure)?.[1] ?? 0)
        reason = `cleanup failed: ${failure}`
      }
    }
  }
  const outcome = { pass: reason === undefined, reason, receipt, unavailable }
  try {
    await save(receipt, {
      id, attempt: index, ...outcome,
      model: "openai/gpt-6-luna", pluginSources: host?.pluginSources ?? {},
      observations: host?.observations ?? {}, transcripts: host?.transcripts ?? {},
      events: host?.streams.map(feed => feed.events) ?? [], cleanup,
    })
    return outcome
  } catch (error) {
    return { pass: false, receipt, unavailable, reason: describe(error) }
  }
}

async function run() {
  const results: Partial<Record<ID, { readonly pass: boolean; readonly retries: number; readonly reason?: string;
    readonly receipts: readonly string[] }>> = {}
  await mkdir(suiteDir, { recursive: true })
  const onSignal = () => shutdown.abort()
  process.on("SIGINT", onSignal)
  process.on("SIGTERM", onSignal)
  try {
    for (const id of Object.keys(scenarios) as ID[]) {
      if (suiteSignal.aborted) break
      console.log(`WORKING: todo 10 - ${id}`)
      const signal = AbortSignal.any([suiteSignal, AbortSignal.timeout(300_000)])
      const first = await attempt(id, 1, signal)
      const retry = !first.pass && !first.unavailable && !signal.aborted && !secretsFound && !cleanupFailed ?
        await attempt(id, 2, signal) : undefined
      const result = retry ?? first
      results[id] = {
        pass: result.pass, retries: retry ? 1 : 0, reason: result.reason,
        receipts: retry ? [first.receipt, retry.receipt] : [first.receipt],
      }
      console.log(`${id} ${result.pass ? "PASS" : "FAIL"}`)
      if (first.unavailable || secretsFound || cleanupFailed) break
    }

    // The shared scanner retains every run's password and imported credentials after stop().
    for (const name of await readdir(suiteDir)) scan(name, await readFile(join(suiteDir, name), "utf8"))
  } catch (error) {
    if (!secretsFound) throw error
    console.error(describe(error))
  } finally {
    process.off("SIGINT", onSignal)
    process.off("SIGTERM", onSignal)
  }
  const summary = join(suiteDir, "summary.json")
  // Reasons rejected by the scanner never get a second chance to enter the summary.
  await save(summary, { scenarios: results, secretsFound, leftoverProcesses, cleanupFailed })
  console.log(summary)
  return !suiteSignal.aborted && !secretsFound && !cleanupFailed &&
    Object.keys(scenarios).every(key => results[key as ID]?.pass) ? 0 : 1
}

try {
  process.exitCode = await run()
} catch (error) { // no-excuse-ok: catch -- CLI boundary; raw receipts may contain secrets
  console.error(error instanceof Error && /^Refused /.test(error.message) ? error.message : "Could not write the E2E summary")
  process.exitCode = 1
}
