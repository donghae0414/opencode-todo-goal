import type { Plugin } from "@opencode/plugin"
import { safeHook, type Warn } from "../hooks.ts"
import type { TodoReader } from "../todo/reader.ts"
import { isIncompleteTodo } from "../todo/rendering.ts"
import { createBackstop, lastAssistantText, type Messages } from "./backstop.ts"
import { MAX_ROUNDS } from "./compat-rpc.ts"
import type { createNotifier } from "./notice.ts"
import { continuationPrompt, stallNotice } from "./prompt.ts"
import { currentBoot, type GoalStore } from "./store.ts"
import { MAX_TOOL_FINGERPRINTS, type Goal } from "./types.ts"
import { decodeGoal } from "./validation.ts"

type Context = Pick<Plugin.Context, "storage" | "event" | "tool"> & Partial<Pick<Plugin.Context, "options">> & {
  readonly session: Pick<Plugin.Context["session"], "context" | "synthetic" | "get" | "hook">
}
type Deps = { readonly store: GoalStore; readonly reader: TodoReader; readonly notify: ReturnType<typeof createNotifier>;
  readonly warn: Warn; readonly now: () => number }
const CAP = "continuation cap reached"
const NO_PROGRESS = "no progress across repeated automatic continuations (no new tool result, todo change, or new message)"
const RESTART = "The server restarted while the goal was active"
const IDLE_ERROR = "The goal stopped after an error"

// senpi goal/continuation.ts: FNV-1a over normalized text; small result counters are meaningful.
function hash(text: string) {
  const normalized = text.toLowerCase().replace(/\s+/g, " ").trim()
  let value = 0x811c9dc5
  for (let i = 0; i < normalized.length; i++) value = Math.imul(value ^ normalized.charCodeAt(i), 0x01000193)
  return (value >>> 0).toString(16).padStart(8, "0")
}
const VOLATILE_RESULT_TOKEN =
  /\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?Z?|\b\d{1,2}:\d{2}(?::\d{2})?(?:\.\d+)?\b|\b\d+(?:\.\d+)?\s?(?:ns|µs|us|ms|s|m|h)\b|\bpid[ =:]?\d+|\b\d{6,}\b|\b[0-9a-f]{8,}\b/gi
const VOLATILE_ARGUMENT_TOKEN = /\b[0-9a-f]{8,}\b|\d+/gi
const mutating = new Set(["edit", "write", "apply_patch", "patch", "todo"])
function call(name: string, input: unknown) {
  const args = JSON.stringify(input ?? {})
  return `call:${name}:${mutating.has(name) ? args : args.replace(VOLATILE_ARGUMENT_TOKEN, "#")}`
}

// v2.4.3's display row omits both exit and nested call ID. Within one assistant message,
// match the actual shell arguments, not the outer program, arrival order or masked fingerprint.
function shellKey(messageID: string, input: unknown) {
  if (!input || typeof input !== "object" || !("command" in input) || typeof input.command !== "string") return
  return JSON.stringify([messageID, input.command, "workdir" in input ? input.workdir : null,
    "timeout" in input ? input.timeout : null])
}
type ShellReceipts = ReadonlyMap<string, boolean> | undefined
function effects(round: Messages, shells: ShellReceipts) {
  let toolUsed = false
  const parts: string[] = []
  for (const m of round) {
    if (m.type !== "assistant") continue
    for (const p of m.content) {
      if (p.type !== "tool") continue
      toolUsed = true
      if (p.state.status !== "completed") continue
      const { metadata, content, input } = p.state
      if (metadata?.error === true) continue
      if (p.name === "shell" && typeof metadata?.exit === "number" && metadata.exit !== 0) continue
      if (p.name === "execute") {
        const calls = metadata?.toolCalls
        if (!Array.isArray(calls)) continue
        // Even a successful call-free program has no nested arguments; its varying text/output isn't evidence.
        if (calls.length === 0) parts.push("execute:empty")
        for (const nested of calls) {
          if (nested && typeof nested === "object" && !Array.isArray(nested) &&
            nested.status === "completed" && typeof nested.tool === "string") {
            if (nested.tool === "shell") {
              const key = shellKey(m.id, nested.input)
              if (!key || !shells?.get(key)) continue
            }
            parts.push(call(nested.tool, nested.input))
          }
        }
      } else {
        const output = content.map(c => c.type === "text" ? c.text : c.type).join("\n")
        parts.push(call(p.name, input), `result:${p.name}:ok:${output.replace(VOLATILE_RESULT_TOKEN, "#")}`)
      }
    }
  }
  return { toolUsed, fingerprint: parts.length ? hash(parts.join("\u0000")) : undefined }
}

function advance(goal: Goal, observed: ReturnType<typeof effects>, signature: string) {
  const { toolUsed, fingerprint } = observed
  const counts = signature.slice(0, signature.lastIndexOf(":"))
  const fresh = fingerprint !== undefined && !goal.recentToolFingerprints.includes(fingerprint)
  const previous = goal.lastSignature
  const progress = fresh || (previous !== undefined && previous.slice(0, previous.lastIndexOf(":")) !== counts)
  return { ...goal, lastSignature: signature,
    consecutiveContinuations: progress || previous !== signature ? 0 : goal.consecutiveContinuations + 1,
    noProgressContinuations: progress ? 0 : goal.noProgressContinuations + 1,
    toollessStreak: toolUsed ? 0 : goal.toollessStreak + 1,
    recentToolFingerprints: fresh ? [...goal.recentToolFingerprints, fingerprint].slice(-MAX_TOOL_FINGERPRINTS)
      : goal.recentToolFingerprints,
  }
}

export async function registerContinuation(ctx: Context, { store, reader, warn, notify, now }: Deps) {
  const backstop = createBackstop(ctx, notify)
  const receipts = new Map<string, Map<string, boolean>>()
  await ctx.tool.hook("execute.after", safeHook(warn, (e) => {
    if (!e.codemode || e.tool !== "shell") return
    const key = shellKey(e.messageID, e.input)
    if (!key) return
    const batch = receipts.get(e.sessionID) ?? new Map<string, boolean>()
    // Indistinguishable parallel rows with mixed outcomes cannot prove which program succeeded.
    batch.set(key, batch.get(key) !== false && e.status === "completed" && e.result.metadata?.exit === 0)
    receipts.set(e.sessionID, batch)
  }))
  async function stop(sessionID: string, expected: Goal | "active", { status, reason }: { status: "paused" | "blocked"; reason: string }) {
    const stopped = await store.updateIf(sessionID, expected, { status, reason, source: status === "blocked" ? "model" : "user" })
    if (stopped) await notify(sessionID, { variant: "warning", title: `Goal ${status}`,
      message: status === "paused" ? `Goal paused: ${reason}` : `Goal blocked: ${reason}. Send a message or run /goal resume to continue.` })
  }
  await ctx.session.hook("experimental.idle", safeHook(warn, async ({ sessionID, background }) => {
    // null means the first read failed; undefined is a successful read of an empty session.
    let expected: Goal | null | undefined = null
    try {
      expected = await store.get(sessionID)
      if (expected?.status !== "active" && (ctx.options?.backstop === false || (expected && expected.status !== "complete"))) return
      if ((await ctx.session.get({ sessionID })).parentID !== undefined) return
      if (expected?.status === "active" && expected.boot !== currentBoot()) return await stop(sessionID, expected, { status: "paused", reason: RESTART })
      if (background.some(b => b.sessionID === sessionID && b.kind !== "shell")) return
      const messages = await ctx.session.context({ sessionID })
      const { phases } = await reader.read(sessionID)
      if (expected?.status !== "active") {
        return await store.mutate(sessionID, async current => {
          if (!current || current.status === "complete") await backstop.idle(sessionID, phases, messages)
        })
      }
      const goal = expected
      const mark = messages.findLastIndex(m => (m.type === "user" || m.type === "synthetic") && m.metadata?.goalID === goal.id)
      const round = messages.slice(mark + 1)
      const tasks = phases.flatMap(p => p.tasks)
      const signature = `${goal.id}:${tasks.filter(isIncompleteTodo).length}/${tasks.length}:${hash(lastAssistantText(round))}`
      const next = advance(goal, effects(round, receipts.get(sessionID)), signature)
      const reason = next.noProgressContinuations >= 60 ? NO_PROGRESS : next.consecutiveContinuations >= MAX_ROUNDS ? CAP : undefined
      if (reason) return await stop(sessionID, goal, { status: "blocked", reason })
      await store.mutate(sessionID, async (current, write) => {
        if (current?.id !== goal.id || current.status !== "active" || current.updatedAt !== goal.updatedAt) return
        const updated = { ...next, updatedAt: Math.max(now(), current.updatedAt + 1) }
        await write(updated)
        expected = updated // A failed delivery pauses this revision, never a newly armed goal.
        const prefix = updated.toollessStreak >= 3 ? `${stallNotice(updated.toollessStreak)}\n\n` : ""
        await ctx.session.synthetic({ sessionID, text: prefix + continuationPrompt(updated),
          metadata: { source: "opencode-todo-goal", goalID: goal.id } })
      })
    } catch (error) {
      if (expected === null || expected?.status === "active")
        await stop(sessionID, expected ?? "active", { status: "paused", reason: IDLE_ERROR })
      throw error // safeHook reports the original failure without rejecting the host.
    } finally {
      // Deferred background work still belongs to this round. A terminal event also clears the batch.
      if (!background.some(b => b.sessionID === sessionID && b.kind !== "shell")) receipts.delete(sessionID)
    }
  }))
  await ctx.session.hook("prompt", safeHook(warn, async ({ sessionID, prompt }) => {
    await backstop.reset(sessionID, prompt.text)
    const goal = await store.get(sessionID)
    if (goal?.status === "active" || (goal?.status === "blocked" && (goal.blockedReason === NO_PROGRESS || goal.blockedReason === CAP)))
      await store.updateIf(sessionID, goal, { status: "active", source: "user" })
  }))
  const events = ctx.event.subscribe({ types: ["session.execution.interrupted", "session.execution.failed", "session.deleted"] })
  const handle = safeHook(warn, async (e: typeof events extends AsyncIterable<infer T> ? T : never) => {
    const { sessionID } = e.data
    receipts.delete(sessionID)
    if (e.type === "session.deleted") {
      await backstop.remove(sessionID)
      await store.delete(sessionID)
      return
    }
    if (e.type === "session.execution.interrupted" && e.data.reason !== "user") return
    await stop(sessionID, "active", { status: "paused",
      reason: e.type === "session.execution.failed" ? `The session failed: ${e.data.error.message}` : "Stopped by the user" })
  })
  void safeHook(warn, async () => { for await (const e of events) await handle(e) })()

  const recover = safeHook(warn, async (value: unknown) => {
    const goal = decodeGoal(value)
    if (goal?.status === "active" && goal.boot !== currentBoot()) await stop(goal.sessionID, goal, { status: "paused", reason: RESTART })
  })
  await safeHook(warn, async () => {
    for (let after: string | undefined;;) {
      const page = await ctx.storage.scan({ prefix: "goal:", after })
      for (const entry of page.entries) await recover(entry.value)
      if (!page.next) break
      after = page.next
    }
  })()
}
