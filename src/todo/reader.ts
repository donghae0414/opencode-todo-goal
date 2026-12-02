import type { Plugin } from "@opencode/plugin"
import { safeHook } from "../hooks.ts"
import type { Warn } from "../hooks.ts"
import { getLatestPhasesFromBranchEntries, isTodoPhaseArray } from "./state.ts"
import type { TodoPhase } from "./state.ts"
import { isIncompleteTodo } from "./rendering.ts"

type Context = Pick<Plugin.Context, "storage" | "event"> & {
  readonly session: Pick<Plugin.Context["session"], "get" | "context" | "hook">
}
type SessionID = Parameters<Context["session"]["get"]>[0]["sessionID"]
type Messages = Awaited<ReturnType<Context["session"]["context"]>>
type Snapshot = { readonly rev: number; readonly phases: TodoPhase[] }
type Entry = Snapshot & { readonly messageID: string }
type History = { readonly rev: number; readonly entries: Entry[] }
type Revert = { readonly messageID: string; readonly keepRevs: number[]; readonly stagedMaxRev: number; readonly boot: string }
type Clock = {
  readonly now: () => number
  readonly setTimeout: (fn: () => void, ms: number) => number
  readonly clearTimeout: (id: number) => void
}
type Options = { readonly boot: string; readonly warn: Warn; readonly clock: Clock }
type Read = { readonly sessionID: SessionID; readonly messageID?: string; readonly settled?: boolean }

const LOG = "todo-msglog:"
const HIST = "todo-hist:"
const REVERT = "todo-revert:"
const WAIT = 2_000
const settling = "todo state is still settling after a revert; retry the call"
const eventTypes = [
  "session.inbox.delivered", "session.step.started", "session.shell.started",
  "session.revert.staged", "session.revert.committed", "session.revert.cleared", "session.deleted",
] as const

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null
}

function isEntry(value: unknown): value is Entry {
  return record(value) && typeof value.rev === "number" && typeof value.messageID === "string" &&
    isTodoPhaseArray(value.phases)
}

function isRevert(value: unknown): value is Revert {
  return record(value) && typeof value.messageID === "string" && typeof value.boot === "string" &&
    typeof value.stagedMaxRev === "number" && Array.isArray(value.keepRevs) &&
    value.keepRevs.every((rev: unknown) => typeof rev === "number")
}

function through<T extends { readonly id: string }>(messages: readonly T[], messageID: string, inclusive = false) {
  const index = messages.findIndex(({ id }) => id === messageID)
  return messages.slice(0, index === -1 ? 0 : index + Number(inclusive))
}

function legacyParts(message: Messages[number]) {
  return message.type === "assistant" ? message.content.flatMap((part) =>
    part.type === "tool" && part.name === "todowrite" && part.state.status === "completed"
      ? [{ type: "message", message: {
        role: "toolResult", toolName: part.name, details: { todos: part.state.input.todos },
      } }] : [],
  ) : []
}

/** The latest builtin todowrite list in the window and the message that wrote it. */
function legacySnapshot(messages: Messages) {
  const source = messages.findLast((message) => legacyParts(message).length > 0)
  return { messageID: source?.id, phases: getLatestPhasesFromBranchEntries(messages.flatMap(legacyParts)) }
}

const copied = (message: Messages[number]) =>
  (message.type !== "assistant" || message.time.completed !== undefined) &&
  (message.type !== "shell" || message.status !== "running") &&
  (message.type !== "compaction" || message.status !== "running")

const sequence = ({ id }: Messages[number]) => Number(id.slice(id.lastIndexOf("_") + 1))

function sessionQueue() {
  const tails = new Map<string, Promise<void>>()
  return <T>(id: string, fn: () => Promise<T>) => {
    const run = (tails.get(id) ?? Promise.resolve()).then(fn)
    const tail = run.then(() => {}, () => {})
    tails.set(id, tail)
    void tail.then(() => { if (tails.get(id) === tail) tails.delete(id) })
    return run
  }
}

export async function createTodoReader({ storage, session, event }: Context, { boot, warn, clock }: Options) {
  const lock = sessionQueue()
  // Queue callers even while waiting for publication; the event projector never needs this queue.
  const queue = sessionQueue()
  const waiting = new Map<string, Set<() => void>>()

  async function history(id: string): Promise<History> {
    const value = await storage.get(HIST + id)
    if (value === undefined) return { rev: 0, entries: [] }
    if (record(value) && typeof value.rev === "number" && Array.isArray(value.entries) && value.entries.every(isEntry))
      return { rev: value.rev, entries: value.entries }
    throw new Error("invalid persisted todo history")
  }

  async function log(id: string): Promise<string[]> {
    const value = await storage.get(LOG + id)
    if (value === undefined) return []
    if (Array.isArray(value) && value.every((item) => typeof item === "string")) return value
    throw new Error("invalid persisted todo message log")
  }

  const before = (ids: string[], boundary: string) => ids.slice(0, Math.max(0, ids.indexOf(boundary)))
  async function addMessage(id: SessionID, messageID: string) {
    const ids = await log(id)
    if (!ids.includes(messageID)) await storage.set(LOG + id, [...ids, messageID])
  }

  const stream = event.subscribe({ types: eventTypes })
  type Event = typeof stream extends AsyncIterable<infer T> ? T : never

  async function project(e: Event) {
    const id = e.data.sessionID
    await lock(id, async () => {
      switch (e.type) {
        case "session.inbox.delivered": return addMessage(id, e.data.inboxID)
        case "session.step.started": return addMessage(id, e.data.assistantMessageID)
        case "session.shell.started": return addMessage(id, e.id.replace(/^evt_/, "msg_"))
        case "session.revert.staged": {
          const messageID = e.data.revert.messageID
          const { rev, entries } = await history(id)
          const kept = new Set(before(await log(id), messageID))
          const keepRevs = entries.filter((entry) => kept.has(entry.messageID)).map((entry) => entry.rev)
          await storage.set(REVERT + id, { messageID, keepRevs, stagedMaxRev: rev, boot })
          return
        }
        case "session.revert.cleared": return storage.remove(REVERT + id)
        case "session.revert.committed": {
          const staged = await storage.get(REVERT + id)
          const ids = before(await log(id), e.data.to)
          const { rev, entries } = await history(id)
          const retained = new Set(ids)
          const keep = isRevert(staged) && staged.messageID === e.data.to
            ? (entry: Entry) => entry.rev > staged.stagedMaxRev || staged.keepRevs.includes(entry.rev)
            : (entry: Entry) => retained.has(entry.messageID)
          await storage.set(HIST + id, { rev, entries: entries.filter(keep) })
          await storage.set(LOG + id, ids)
          await storage.remove(REVERT + id)
          return
        }
        case "session.deleted":
          await Promise.all([LOG, HIST, REVERT].map((prefix) => storage.remove(prefix + id)))
          return
        default: e satisfies never
      }
    })
    for (const notify of waiting.get(id) ?? []) notify()
  }

  // The Promise adapter owns and closes subscriptions when the plugin unloads.
  const handle = safeHook(warn, project)
  void safeHook(warn, async () => { for await (const e of stream) await handle(e) })()

  for (let after: string | undefined;;) {
    const page = await storage.scan({ prefix: REVERT, after })
    for (const { key, value } of page.entries) {
      if (isRevert(value) && value.boot !== boot) {
        const id = key.slice(REVERT.length) as SessionID
        await lock(id, async () => {
          if (!(await session.get({ sessionID: id })).revert) await storage.remove(key)
        })
      }
    }
    if (page.next === undefined) break
    after = page.next
  }

  type Use<T> = (state: Snapshot, save: (phases: TodoPhase[]) => Promise<number>) => Promise<T>
  async function accessSnapshot<T>(read: Read, use: Use<T>) {
    const { sessionID: id, messageID, settled } = read
    const deadline = clock.now() + WAIT
    for (;;) {
      const change = Promise.withResolvers<void>()
      const listeners = waiting.get(id) ?? new Set()
      waiting.set(id, listeners)
      listeners.add(change.resolve)
      try {
        const result = await lock(id, async () => {
          const revert = (await session.get({ sessionID: id })).revert
          const stored = await storage.get(REVERT + id)
          const pending = !revert && isRevert(stored) ? stored : undefined
          const ready = messageID === undefined || (await log(id)).includes(messageID)
          if (!ready || pending) {
            if (clock.now() < deadline) return { ready: false as const }
            if (!ready || settled) throw new Error(settling)
          }
          const saved = await history(id)
          const { rev } = saved
          let { entries } = saved
          const boundary = revert?.messageID ?? pending?.messageID
          const ids = revert ? new Set(before(await log(id), revert.messageID)) : undefined
          const kept = ids ? entries.filter((entry) => ids.has(entry.messageID))
            : pending ? entries.filter((entry) => pending.keepRevs.includes(entry.rev))
              : entries
          const latest = kept.at(-1)
          const messages = latest ? [] : await session.context({ sessionID: id })
          // A committed revert may already have removed the boundary from the host window.
          const visible = boundary === undefined || (pending && !messages.some(({ id }) => id === boundary))
            ? messages : through(messages, boundary)
          const legacy = latest ? undefined : legacySnapshot(visible)
          // Keep a migrated list once no undo hides it, so a later compaction cannot drop it from the window. Its
          // message predates the plugin's log, so any later revert cut drops the entry and the window decides again.
          const adopted = legacy?.messageID !== undefined && legacy.phases.length > 0 && !revert && !pending
            ? { rev, messageID: legacy.messageID, phases: legacy.phases } : undefined
          if (adopted) {
            // Migration is not a write of ours: the list keeps the current revision.
            entries = [...entries, adopted]
            await storage.set(HIST + id, { rev, entries })
          }
          const state = latest ?? adopted ?? { rev: 0, phases: legacy?.phases ?? [] }
          const save = async (phases: TodoPhase[]) => {
            if (messageID === undefined) throw new Error("todo write requires an assistant message")
            const next = rev + 1
            await storage.set(HIST + id, { rev: next, entries: [...entries, { rev: next, messageID, phases }] })
            return next
          }
          return { ready: true as const, value: await use(state, save) }
        })
        if (result.ready) return result.value
        const timer = clock.setTimeout(change.resolve, Math.max(0, deadline - clock.now()))
        try { await change.promise } finally { clock.clearTimeout(timer) }
      } finally {
        listeners.delete(change.resolve)
        if (!listeners.size) waiting.delete(id)
      }
    }
  }

  const withSnapshot = <T>(read: Read, use: Use<T>) => queue(read.sessionID, () => accessSnapshot(read, use))

  await session.hook("fork", safeHook(warn, async ({ sessionID }) => {
    const { fork } = await session.get({ sessionID })
    if (!fork) return
    const parent = fork.sessionID
    await lock(parent, async () => {
      const [source, child, { entries }] = await Promise.all([
        session.context({ sessionID: parent }), session.context({ sessionID }), history(parent),
      ])
      // The host can fork through an idle row, which doesn't appear in our event log.
      const originals = through(source, fork.boundary.messageID, fork.boundary.type === "through").filter(copied)
      const copies = child.toSorted((a, b) => sequence(a) - sequence(b))
      if (copies.length !== originals.length || originals.some((m, i) => m.type !== copies[i]?.type)) return
      const ids = new Map<string, string | undefined>(originals.map((message, i) => [message.id, copies[i]?.id]))
      const inherited = entries.flatMap((entry) => {
        const messageID = ids.get(entry.messageID)
        return messageID === undefined ? [] : [{ ...entry, messageID }]
      })
      await storage.set(LOG + sessionID, copies.map(({ id }) => id))
      await storage.set(HIST + sessionID, { rev: inherited.at(-1)?.rev ?? 0, entries: inherited })
    })
  }))

  return {
    withSnapshot,
    read: (sessionID: SessionID) => withSnapshot({ sessionID }, async ({ phases, rev }) => ({ phases, rev })),
    openTasks: (sessionID: SessionID, messageID?: string) =>
      withSnapshot({ sessionID, messageID, settled: true }, async ({ phases }) =>
        phases.flatMap(({ name, tasks }) => tasks.filter(isIncompleteTodo).map(({ content }) => ({ phase: name, content }))),
      ),
  }
}

export type TodoReader = Awaited<ReturnType<typeof createTodoReader>>
