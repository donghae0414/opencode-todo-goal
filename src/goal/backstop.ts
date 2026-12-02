import type { Plugin } from "@opencode/plugin"
import type { TodoPhase } from "../todo/state.ts"
import { nextActionableTask } from "../todo/operations.ts"
import { isIncompleteTodo, sanitizeTodoText } from "../todo/rendering.ts"
import type { createNotifier } from "./notice.ts"

type Session = Pick<Plugin.Context["session"], "context" | "synthetic">
export type Messages = Awaited<ReturnType<Session["context"]>>
type SessionID = Parameters<Session["context"]>[0]["sessionID"]
type Chain = { readonly count: number; readonly notified: boolean; readonly openAtLastNudge: string[] }
const empty: Chain = { count: 0, notified: false, openAtLastNudge: [] }
const LIMIT = 2
const questionEnd = /[?\uFF1F]["'`*_)\]}\u2019\u201D]*(?:\s|$)/u

export function lastAssistantText(messages: Messages) {
  return messages.findLast(m => m.type === "assistant")?.content
    .flatMap(p => p.type === "text" ? [p.text] : []).join("\n") ?? ""
}

function readChain(value: unknown): Chain {
  if (value === undefined) return empty
  if (value && typeof value === "object" && "count" in value && typeof value.count === "number" &&
    "notified" in value && typeof value.notified === "boolean" && "openAtLastNudge" in value &&
    Array.isArray(value.openAtLastNudge) && value.openAtLastNudge.every((x: unknown) => typeof x === "string"))
    return { count: value.count, notified: value.notified, openAtLastNudge: value.openAtLastNudge }
  throw new Error("invalid persisted todo reminder chain")
}

export function createBackstop(ctx: { readonly storage: Plugin.Context["storage"]; readonly session: Session },
  notify: ReturnType<typeof createNotifier>) {
  const key = (id: SessionID) => `backstop:${id}`
  const askKey = (id: SessionID) => `backstop-ask:${id}`
  return {
    async reset(id: SessionID, text: string) {
      await ctx.storage.remove(key(id))
      await ctx.storage.set(askKey(id), sanitizeTodoText(text).slice(0, 120))
    },
    async remove(id: SessionID) {
      await Promise.all([ctx.storage.remove(key(id)), ctx.storage.remove(askKey(id))])
    },
    async idle(id: SessionID, phases: readonly TodoPhase[], messages: Messages) {
      const nowTask = nextActionableTask(phases)
      if (!nowTask) return
      // A turn can span several assistant steps, but not an earlier idle or an input boundary.
      const turn = messages.slice(1 + messages.findLastIndex(m => m.type === "user" || m.type === "synthetic" || m.type === "idle"))
      if (turn.some(m => m.type === "assistant" && m.content.some(p => p.type === "tool" && p.name === "question"))) return
      const lastParagraph = lastAssistantText(turn).split(/\n\s*\n/).map(s => s.trim()).filter(Boolean).at(-1)
      if (lastParagraph && questionEnd.test(lastParagraph)) return
      const located = phases.flatMap(p => p.tasks.filter(isIncompleteTodo).map(task => ({
        task, label: `${task.content} (${p.name})`,
      })))
      const now = located.find(t => t.task === nowTask)?.label ?? "none"
      const next = located.find(t => t.task !== nowTask && t.task.status === "pending")?.label ?? "none"
      const open = located.map(t => t.task.content)
      const previous = readChain(await ctx.storage.get(key(id)))
      const chain = previous.openAtLastNudge.some(t => !open.includes(t)) ? empty : previous
      if (chain.count >= LIMIT) {
        if (chain.notified) return
        await ctx.storage.set(key(id), { ...chain, notified: true })
        const tasks = open.length === 1 ? "1 open todo task" : `${open.length} open todo tasks`
        await notify(id, { variant: "warning", title: "Open todos",
          message: `Agent stopped with ${tasks} (Now: ${now}): ${chain.count} automatic continuations in a row ended without closing a task. Reply to resume it, or ask the agent to mark the tasks done or dropped.` })
        return
      }
      const captured = await ctx.storage.get(askKey(id))
      const ask = typeof captured === "string" && captured ? captured : "(no user request captured)"
      const count = chain.count + 1
      const prefix = count === LIMIT ? "Second and final reminder. " : ""
      await ctx.storage.set(key(id), { count, notified: false, openAtLastNudge: open })
      await ctx.session.synthetic({ sessionID: id, metadata: { kind: "todo-owed" }, text: `<system-reminder>
${prefix}The turn ended with open todo work and no question to the user. Ask: ${ask}. Now: ${now}. Next: ${next}. Either continue the next open task now with real tool calls, or mark it done/dropped via the todo tool and tell the user in one sentence why you stopped. Do not restate the plan.
</system-reminder>` })
    },
  }
}
