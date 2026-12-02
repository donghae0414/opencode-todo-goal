import { randomBytes } from "node:crypto"
import { mkdir, mkdtemp, open, readFile, readdir, rm, stat, writeFile } from "node:fs/promises"
import { homedir, tmpdir } from "node:os"
import { basename, dirname, join, resolve } from "node:path"

const marker = "OPENCODE_TODO_GOAL_QA_RUN"
const model = "openai/gpt-6-luna"
const secrets = new Map<string, string>()
const shapes = [
  ["api-key", /\bsk-[\w-]+/i],
  ["bearer-token", /\bBearer\s+\S+/i],
  ["access-field", /"access"\s*:/i],
  ["refresh-field", /"refresh"\s*:/i],
] as const

class QaError extends Error {}

export function assertEvidenceSafe(path: string, text: string): void {
  const pattern = shapes.find(([, shape]) => shape.test(text))?.[0] ??
    [...secrets].find(([value]) => text.includes(value))?.[1]
  if (pattern) throw new QaError(`Refused ${basename(path)}: ${pattern}`)
}

export async function writeEvidence(path: string, text: string): Promise<void> {
  assertEvidenceSafe(path, text)
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, text)
}

function rememberCredentials(value: unknown): void {
  if (typeof value !== "object" || value === null) return
  for (const [field, item] of Object.entries(value)) {
    if (typeof item === "string" && item && /^(key|token|access|refresh)$/.test(field)) {
      secrets.set(item, "credential-value")
    } else {
      rememberCredentials(item)
    }
  }
}

function isErrno(error: unknown, ...codes: readonly string[]): boolean {
  return error instanceof Error && "code" in error && typeof error.code === "string" && codes.includes(error.code)
}

function optionalFile(path: string): Promise<string | undefined> {
  return readFile(path, "utf8").catch(error => {
    if (isErrno(error, "ENOENT")) return undefined
    throw error
  })
}

function parseCredentials(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch (error) {
    if (error instanceof SyntaxError) throw new QaError("Invalid OpenCode credential JSON")
    throw error
  }
}

function basic(password: string): string {
  return `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`
}

async function userService() {
  const state = process.env.XDG_STATE_HOME || join(homedir(), ".local", "state")
  const info = parseCredentials(await optionalFile(join(state, "opencode", "service.json")) ?? "null")
  if (typeof info !== "object" || info === null ||
      !("url" in info) || typeof info.url !== "string" ||
      !("pid" in info) || typeof info.pid !== "number" ||
      !("password" in info) || typeof info.password !== "string") return undefined
  const { url, pid, password } = info
  const endpoint = URL.parse(url)
  if (!endpoint || !["127.0.0.1", "[::1]", "localhost"].includes(endpoint.hostname)) return undefined
  const health = await fetch(new URL("/api/info", endpoint), {
    headers: { authorization: basic(password) },
    signal: AbortSignal.timeout(2_000),
    redirect: "error",
  }).then(async response => response.ok ? await response.json() : undefined, () => undefined)
  if (health?.pid !== pid) return undefined
  secrets.set(password, "source-server-password")
  return { url, password }
}

async function markedPids(runID: string): Promise<number[]> {
  const uid = process.getuid?.()
  const entry = `${marker}=${runID}`
  const pids = await readdir("/proc")
  return (await Promise.all(pids.filter(pid => /^\d+$/.test(pid)).map(async pid => {
    try {
      if ((await stat(`/proc/${pid}`)).uid !== uid) return undefined
      const env = await readFile(`/proc/${pid}/environ`, "utf8")
      return env.split("\0").includes(entry) ? Number(pid) : undefined
    } catch (error) {
      if (isErrno(error, "ENOENT", "ESRCH", "EACCES", "EPERM")) return undefined
      throw error
    }
  }))).filter(pid => pid !== undefined)
}

function killMarked(pid: number): void {
  try {
    process.kill(pid, "SIGKILL")
  } catch (error) {
    if (!isErrno(error, "ESRCH")) throw error
  }
}

async function within<T>(operation: Promise<T>, ms: number): Promise<T | undefined> {
  const deadline = Promise.withResolvers<undefined>()
  const timer = setTimeout(() => deadline.resolve(undefined), ms)
  try {
    return await Promise.race([operation, deadline.promise])
  } finally {
    clearTimeout(timer)
  }
}

async function serverURL(stdout: ReadableStream<Uint8Array>, publish: (url: string) => void): Promise<void> {
  const reader = stdout.getReader()
  const decoder = new TextDecoder()
  let pending = ""
  try {
    for (let { value, done } = await reader.read(); !done; ({ value, done } = await reader.read())) {
      pending += decoder.decode(value, { stream: true })
      const lines = pending.split("\n")
      pending = lines.pop() ?? ""
      const found = lines.join("\n").match(/^server listening on (http:\/\/127\.0\.0\.1:\d+)$/m)?.[1]
      if (found) publish(found)
    }
  } finally {
    reader.releaseLock()
  }
}

type PluginEntry = string | { readonly package: string; readonly options?: Readonly<Record<string, unknown>> }
type QaConfig = { readonly pluginSpec: PluginEntry; readonly plugins?: readonly PluginEntry[] }

export async function createQaEnv({ pluginSpec, plugins = ["-opencode.goal", pluginSpec] }: QaConfig) {
  const root = await mkdtemp(join(tmpdir(), "opencode-todo-goal-"))
  const work = join(root, "work")
  const runID = randomBytes(16).toString("hex")
  const password = randomBytes(16).toString("hex")
  secrets.set(password, "run-password")
  secrets.set(basic(password), "run-password")
  const config = join(root, "config", "opencode")
  const data = join(root, "data", "opencode")
  const serverLog = join(root, "server.log")
  const env = {
    ...process.env,
    XDG_CONFIG_HOME: dirname(config),
    XDG_DATA_HOME: dirname(data),
    XDG_STATE_HOME: join(root, "state"),
    XDG_CACHE_HOME: join(root, "cache"),
    OPENCODE_CONFIG_DIR: config,
    OPENCODE_CONFIG: undefined,
    OPENCODE_CONFIG_CONTENT: undefined,
    OPENCODE_DB: join(root, "data", "opencode.db"),
    OPENCODE_DISABLE_CLAUDE_CODE: "1",
    OPENCODE_PASSWORD: undefined,
    OPENCODE_SERVER_PASSWORD: password,
    [marker]: runID,
  }
  const children = new Set<Pick<Bun.Subprocess, "kill" | "exited">>()
  let server: Bun.Subprocess<"ignore", "pipe", number> | undefined
  let url = ""
  const track = <P extends Pick<Bun.Subprocess, "kill" | "exited">>(child: P): P => {
    children.add(child)
    void child.exited.then(() => children.delete(child))
    return child
  }
  const start = async () => {
    await using log = await open(serverLog, "w", 0o600)
    server = track(Bun.spawn(["opencode", "serve", "--hostname", "127.0.0.1", "--port", "0", "--print-logs"], {
      cwd: work, env, stdin: "ignore", stdout: "pipe", stderr: log.fd,
    }))
    const ready = Promise.withResolvers<string>()
    void serverURL(server.stdout, ready.resolve).then(
      () => ready.reject(new QaError("OpenCode exited without printing its listen URL")),
      error => ready.reject(error),
    )
    const listening = await within(ready.promise, 30_000)
    if (!listening) throw new QaError("OpenCode listen deadline exceeded")
    url = listening
  }
  const terminate = async (child: Pick<Bun.Subprocess, "kill" | "exited">, graceful: boolean) => {
    child.kill(graceful ? "SIGTERM" : "SIGKILL")
    if (graceful && await within(child.exited, 2_000) === undefined) child.kill("SIGKILL")
    await child.exited
  }
  let cleanup: Promise<{ readonly killed: readonly number[]; readonly survivors: 0 }> | undefined
  const stop = () => cleanup ??= (async () => {
    try {
      await Promise.all([...children].map(child => terminate(child, true)))
      const killed = new Set<number>()
      const deadline = Date.now() + 5_000
      for (;;) {
        const survivors = await markedPids(runID)
        if (!survivors.length) return { killed: [...killed], survivors: 0 }
        if (Date.now() >= deadline) throw new QaError(`${survivors.length} marked QA processes survived cleanup`)
        for (const pid of survivors) {
          killed.add(pid)
          killMarked(pid)
        }
      }
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })()
  const initGit = async (directory: string) => {
    await mkdir(directory, { recursive: true })
    const git = track(Bun.spawn(["git", "init", "-q"], {
      cwd: directory, env: { ...env, GIT_MASTER: "1" }, stdin: "ignore", stdout: "ignore", stderr: "ignore",
    }))
    if (await git.exited !== 0) throw new QaError("QA workspace git init failed")
  }
  const request = async (path: string, init: RequestInit = {}): Promise<unknown> => {
    const endpoint = new URL(path, url)
    if (endpoint.origin !== url) throw new QaError("QA requests must target the run's OpenCode server")
    const headers = new Headers(init.headers)
    headers.set("authorization", basic(password))
    if (init.body) headers.set("content-type", "application/json")
    const response = await fetch(endpoint, { ...init, headers, redirect: "error", signal: init.signal ?? AbortSignal.timeout(60_000) })
    if (!response.ok) throw new QaError(`OpenCode ${init.method ?? "GET"} ${path}: HTTP ${response.status}`)
    return response.status === 204 ? undefined : response.json()
  }
  try {
    await Promise.all([mkdir(config, { recursive: true }), mkdir(data, { recursive: true }), initGit(work)])
    await writeFile(join(config, "opencode.json"), JSON.stringify({
      $schema: "https://opencode.ai/config.json", model, small_model: model, permission: "allow", plugins,
    }))
    const legacy = await optionalFile(join(homedir(), ".local", "share", "opencode", "auth.json"))
    if (legacy !== undefined) {
      rememberCredentials(parseCredentials(legacy))
      await writeFile(join(data, "auth.json"), legacy, { mode: 0o600 })
    }
    await start()
    if (legacy === undefined) {
      const source = await userService()
      if (!source) throw new QaError("no opencode credentials available")
      const out = track(Bun.spawn(["opencode", "auth", "export", "--server", source.url], {
        cwd: work, env: { ...env, OPENCODE_SERVER_PASSWORD: source.password },
        stdin: "ignore", stdout: "pipe", stderr: "ignore", timeout: 30_000,
      }))
      // Keep the piped bytes in memory only so the evidence scanner knows imported values, too.
      const [pipe, scan] = out.stdout.tee()
      const input = track(Bun.spawn(["opencode", "auth", "import", "--server", url], {
        cwd: work, env, stdin: pipe, stdout: "ignore", stderr: "ignore", timeout: 30_000,
      }))
      const [exported, imported, text] = await Promise.all([out.exited, input.exited, new Response(scan).text()])
      if (exported !== 0 || imported !== 0) throw new QaError("OpenCode auth transfer failed")
      const credentials = parseCredentials(text)
      if (Array.isArray(credentials) && credentials.length === 0) throw new QaError("no opencode credentials available")
      rememberCredentials(credentials)
    }
  } catch (error) {
    await stop()
    throw error
  }
  return {
    get url() { return url },
    get serverPid() { return server?.pid },
    pluginTarget: typeof pluginSpec === "string" ? pluginSpec : pluginSpec.package,
    password, env, root, work, serverLog, request, track, stop,
    async createSession({ directory = work }: { readonly directory?: string } = {}) {
      if (directory !== work) {
        if (dirname(directory) !== join(root, "projects") || resolve(directory) !== directory) {
          throw new QaError("QA project directory must be directly under the run's projects directory")
        }
        await initGit(directory)
      }
      return request("/api/session", { method: "POST", body: JSON.stringify({ location: { directory } }) })
    },
    async restart({ graceful }: { readonly graceful: boolean }) {
      if (cleanup || !server) throw new QaError("OpenCode QA environment is stopped")
      await terminate(server, graceful)
      try {
        await start()
      } catch (error) {
        await stop()
        throw error
      }
    },
  }
}
