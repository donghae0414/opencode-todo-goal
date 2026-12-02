import { expect, spyOn, test } from "bun:test"
import type { ToolHooks } from "@opencode/plugin/promise/tool"
import { currentBoot } from "../../src/goal/store.ts"
import { continuationPrompt, stallNotice } from "../../src/goal/prompt.ts"
import { setupPlugin } from "../../src/server.ts"
import { createFakeServerContext } from "../helpers/fake-context.ts"
import type { FakeServerContext, SessionHookInput, SessionMessages } from "../helpers/fake-context.ts"

const sessionID = "s" as SessionHookInput<"prompt">["sessionID"]
const messageID = "p" as SessionHookInput<"prompt">["messageID"]
const tokens = { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }
const msg = (data: object) => data as SessionMessages[number]
const text = (value: string) => ({ type: "text", text: value })
const success = (name: string, input: object, result = "", metadata: object = {}) =>
  ({ type: "tool", name, state: { status: "completed", input, content: [text(result)], metadata } })
const failed = (path: string) =>
  ({ type: "tool", name: "write", state: { status: "error", input: { path }, error: { type: "unknown", message: path } } })
const execute = (i: string, toolCalls: object[], error = false) =>
  success("execute", { code: `/* ${i} */ ...` }, `output ${i}`, { toolCalls, error })
const read = { tool: "read", status: "completed", input: { path: "stable" } }
const missing = (i: string) => ({ tool: "write", status: "error", input: { path: i } })
const command = (i: number) => `test -e ${String.fromCharCode(97 + Math.floor(i / 26), 97 + i % 26)}`
const noProgress = "no progress across repeated automatic continuations (no new tool result, todo change, or new message)"
const cap = "continuation cap reached"
const restart = "The server restarted while the goal was active"
type Session = FakeServerContext["session"]

async function fixture(wrap: (s: Session) => Session = (s) => s) {
  const h = createFakeServerContext()
  h.setSessionTokens(sessionID, tokens)
  const warnings: unknown[] = []
  const options = { boot: currentBoot(), warn: (e: unknown) => { warnings.push(e) }, clock: h.clock }
  const plugin = await setupPlugin({ ...h.context, session: wrap(h.context.session) }, options)
  const { goal } = await plugin.store.create(sessionID, "Ship the change")
  await plugin.reader.read(sessionID) // Drain the snapshot publication before injecting a fault.
  const idle = (background: SessionHookInput<"experimental.idle">["background"] = []) =>
    h.fire("experimental.idle", { sessionID, background })
  const round = async (i: number, parts: object[], narration = `turn ${i}`) => {
    h.setMessages(sessionID, [
      msg({ type: "synthetic", metadata: { goalID: goal.id } }),
      msg({ id: `a${i}`, type: "assistant", content: [...parts, text(narration)] }),
    ])
    await idle()
  }
  const nestedShell = async (i: number, exit: number) => {
    const input = { command: command(i) }
    await h.fireTool("execute.after", {
      tool: "shell", codemode: true, status: "completed", sessionID, agent: "build" as ToolHooks["execute.after"]["agent"],
      messageID: `a${i}` as typeof messageID, id: `nested${i}` as ToolHooks["execute.after"]["id"], input,
      result: { metadata: { exit }, content: [], output: { exitCode: exit } },
    })
    await round(i, [execute(command(i), [{ tool: "shell", status: "completed", input }])])
  }
  const control = async (value: string) => {
    const cmd = h.commands().find(c => c.name === "goal")
    if (!cmd) throw new Error("missing goal command")
    await cmd.execute({ sessionID, prompt: { text: value }, delivery: "queue" })
  }
  return { ...h, plugin, goal, options, warnings, idle, round, nestedShell, control,
    stored: () => plugin.store.get(sessionID),
    notices: () => h.rpcEmits.filter(e => e.args[0] === "notice").map(e => e.args[1]),
  }
}

test("own subagent defers the goal; descendant work and own shells do not", async () => {
  // given
  const h = await fixture()
  const subagent = { kind: "subagent", sessionID, childSessionID: sessionID, agent: "build", description: "" } as const
  // when / then
  await h.idle([subagent])
  expect(h.synthetic).toHaveLength(0)
  await h.idle([{ ...subagent, sessionID: "child" as typeof sessionID }, { kind: "shell", sessionID, shellID: "job", command: "serve" }])
  expect(h.synthetic).toHaveLength(1)
})

test("distinct successful writes continue past eight rounds", async () => {
  // given
  const h = await fixture()
  // when
  for (let i = 0; i < 12; i++) await h.round(i, [success("write", { value: i })], "same narration")
  // then
  expect(h.synthetic).toHaveLength(12)
  expect(await h.stored()).toMatchObject({ status: "active", noProgressContinuations: 0, consecutiveContinuations: 0 })
})

test("eight unchanged rounds block once after the baseline signature", async () => {
  // given
  const h = await fixture()
  await h.round(0, [], "same")
  // when
  for (let i = 1; i <= 9; i++) await h.round(i, [], " SAME ")
  // then
  expect(h.synthetic).toHaveLength(8)
  expect(await h.stored()).toMatchObject({ status: "blocked", blockedReason: cap })
  expect(h.notices()).toHaveLength(1)
})

const cases = [
  { label: "failed direct calls", parts: (s: string) => [failed(s)] },
  { label: "failed execute programs", parts: (s: string) => [execute(s, [read], true)] },
  { label: "nonzero direct shell exits", parts: (s: string) => [success("shell", { command: s }, s, { exit: 1 })] },
  { label: "caught nested errors", parts: (s: string) => [execute(s, [missing(s)])] },
  { label: "same nested read mixed with new caught errors", parts: (s: string) => [execute(s, [read, missing(s)])], seed: true },
  { label: "seen todo view mixed with new failed writes", parts: (s: string) => [success("todo", { op: "view" }, "Tasks"), failed(s)], seed: true },
]
for (const c of cases) test(`sixty rounds of ${c.label} block once and stop`, async () => {
  // given
  const h = await fixture()
  if (c.seed) await h.round(0, c.parts("baseline"))
  // when
  for (let i = 1; i <= 60; i++) await h.round(i, c.parts(command(i)))
  await h.idle()
  // then
  expect(await h.stored()).toMatchObject({ status: "blocked", blockedReason: noProgress })
  expect(h.synthetic).toHaveLength(59 + Number(c.seed === true))
  expect(h.notices()).toEqual([expect.objectContaining({ variant: "warning",
    message: `Goal blocked: ${noProgress}. Send a message or run /goal resume to continue.` })])
})

test("F-C: sixty distinct nonzero nested shells block once and stop", async () => {
  // given
  const h = await fixture()
  // when
  for (let i = 1; i <= 60; i++) await h.nestedShell(i, 7)
  await h.idle()
  // then
  expect(await h.stored()).toMatchObject({ status: "blocked", blockedReason: noProgress })
  expect(h.notices()).toHaveLength(1)
  expect(h.synthetic).toHaveLength(59)
})

test("verified distinct zero-exit nested shells earn progress", async () => {
  // given
  const h = await fixture()
  // when
  for (let i = 1; i <= 60; i++) await h.nestedShell(i, 0)
  // then
  expect(await h.stored()).toMatchObject({ status: "active", noProgressContinuations: 0 })
  expect(h.synthetic).toHaveLength(60)
})

test("a poll advancing from 11/200 to 12/200 resets no-progress", async () => {
  // given
  const h = await fixture()
  for (let i = 0; i < 60; i++) await h.round(i, [success("poll", { attempt: i }, `11/200 pid=${1000+i}`)])
  expect((await h.stored())?.noProgressContinuations).toBe(59)
  // when
  await h.round(60, [success("poll", { attempt: 60 }, "12/200 pid=1060")])
  // then
  expect(await h.stored()).toMatchObject({ status: "active", noProgressContinuations: 0 })
  expect(h.synthetic).toHaveLength(61)
})

test("a new write after compaction resets no-progress at 59 without a visible marker", async () => {
  // given
  const h = await fixture()
  for (let i = 0; i < 59; i++) await h.round(i, [])
  // when
  h.setMessages(sessionID, [msg({ type: "compaction" }), msg({ type: "assistant", content: [success("write", { path: "new" })] })])
  await h.idle()
  // then
  expect(await h.stored()).toMatchObject({ status: "active", noProgressContinuations: 0 })
  expect(h.synthetic).toHaveLength(60)
})

test("the third toolless continuation gets the stall prefix", async () => {
  // given
  const h = await fixture()
  // when
  for (let i = 0; i < 3; i++) await h.round(i, [])
  // then
  expect(h.synthetic.map(s => s.text)).toEqual([
    continuationPrompt(h.goal), continuationPrompt(h.goal), `${stallNotice(3)}\n\n${continuationPrompt(h.goal)}`,
  ])
  expect(h.synthetic[2]?.metadata).toEqual({ source: "opencode-todo-goal", goalID: h.goal.id })
})

for (const state of ["active", cap, noProgress]) test(`direct prompt resets counters for ${state}`, async () => {
  // given
  const h = await fixture()
  if (state !== "active") await h.plugin.store.update(sessionID, { status: "blocked", reason: state, source: "model" })
  else for (let i = 0; i < 3; i++) await h.round(i, [], "same")
  // when
  await h.fire("prompt", { sessionID, messageID, prompt: { text: "continue" }, delivery: "steer" })
  // then
  expect(await h.stored()).toMatchObject({ status: "active", consecutiveContinuations: 0, noProgressContinuations: 0, toollessStreak: 0 })
})

const terminal = { id: "evt_2", created: 0, durable: { aggregateID: sessionID, seq: 2, version: 1 } } as const
for (const reason of ["user", "inactivity", "superseded", "shutdown"] as const) test(`${reason} interrupt follows the pause policy`, async () => {
  // given
  const h = await fixture()
  // when
  await h.deliver({ ...terminal, type: "session.execution.interrupted", data: { sessionID, reason } })
  // then
  expect(await h.stored()).toMatchObject(reason === "user" ? { status: "paused", pausedReason: "Stopped by the user" } : { status: "active" })
  expect(h.notices()).toHaveLength(reason === "user" ? 1 : 0)
})

test("session execution failure pauses, notifies once and stops", async () => {
  // given
  const h = await fixture()
  // when
  await h.deliver({ ...terminal, type: "session.execution.failed", data: { sessionID, error: { type: "unknown", message: "provider unavailable" } } })
  await h.idle()
  // then
  expect(await h.stored()).toMatchObject({ status: "paused", pausedReason: "The session failed: provider unavailable" })
  expect(h.notices()).toHaveLength(1)
  expect(h.synthetic).toHaveLength(0)
})

for (const [event, pausedReason] of [
  [{ ...terminal, type: "session.execution.interrupted", data: { sessionID, reason: "user" } }, "Stopped by the user"],
  [{ ...terminal, type: "session.execution.failed", data: { sessionID, error: { type: "unknown", message: "offline" } } }, "The session failed: offline"],
] as const) test(`${event.type} during a counter write stops subsequent continuation`, async () => {
  // given
  const h = await fixture()
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
  const storage = h.context.storage
  const set = storage.set
  spyOn(storage, "set").mockImplementation(async (key, value) => {
    if (key === `goal:${sessionID}`) { entered.resolve(); await release.promise }
    return set(key, value)
  })
  const idle = h.idle()
  await entered.promise
  // when
  const stopped = h.deliver(event)
  await h.clock.advance(0)
  release.resolve()
  await Promise.all([idle, stopped])
  const admitted = h.synthetic.length
  await h.idle()
  // then
  expect(await h.stored()).toMatchObject({ status: "paused", pausedReason })
  expect(h.notices()).toEqual([expect.objectContaining({ message: `Goal paused: ${pausedReason}` })])
  expect(h.synthetic).toHaveLength(admitted)
})

for (const path of ["startup", "idle", "resume"]) test(`boot mismatch: ${path}`, async () => {
  // given
  const h = await fixture()
  await h.plugin.store.replace(sessionID, h.goal, g => ({ ...g, boot: "old" }))
  // when
  if (path === "startup") await setupPlugin(h.context, h.options)
  else await h.idle()
  if (path === "resume") { await h.control("resume"); await h.idle() }
  // then
  expect(await h.stored()).toMatchObject(path === "resume" ? { status: "active", boot: currentBoot() } : { status: "paused", pausedReason: restart })
  expect(h.synthetic).toHaveLength(path === "resume" ? 2 : 0)
  expect(h.notices()).toHaveLength(1)
})

for (const op of ["storage.get", "session.synthetic", "session.context"] as const) test(`QA: ${op} rejection pauses and idle resolves`, async () => {
  // given
  const h = await fixture()
  const error = new Error("injected host outage")
  h.failNext(op, error)
  // when
  await h.idle()
  // then
  expect(await h.stored()).toMatchObject({ id: h.goal.id, status: "paused", pausedReason: "The goal stopped after an error" })
  expect(h.notices()).toEqual([expect.objectContaining({ message: "Goal paused: The goal stopped after an error" })])
  expect(h.warnings).toContain(error)
})

test("a failed idle read does not stop a replacement goal", async () => {
  // given
  const h = await fixture()
  const entered = Promise.withResolvers<string>(), pending = Promise.withResolvers<never>()
  const delayed = spyOn(h.context.storage, "get").mockImplementationOnce(key => {
    entered.resolve(key)
    return pending.promise
  })
  const idle = h.idle()
  expect(await entered.promise).toBe(`goal:${sessionID}`)
  delayed.mockRestore()
  await h.control("Ship the replacement")
  const replacement = await h.stored()
  expect(replacement).toMatchObject({ status: "active", objective: "Ship the replacement" })
  expect(replacement?.id).not.toBe(h.goal.id)
  // when
  pending.reject(new Error("old goal read failed"))
  await idle
  const admitted = h.synthetic.length
  await h.idle()
  // then
  expect((await h.stored())?.status).toBe("active")
  expect(h.notices()).toHaveLength(0)
  expect(h.synthetic.slice(admitted).map(s => s.metadata?.goalID)).toEqual([replacement?.id])
})

for (const gate of ["context", "synthetic"] as const) test(`pause racing idle while ${gate} is in flight`, async () => {
  // given
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
  let armed = false
  const wait = async () => { if (armed) { entered.resolve(); await release.promise } }
  const h = await fixture(s => ({ ...s, [gate]: gate === "context"
    ? async (a: Parameters<Session["context"]>[0]) => { await wait(); return s.context(a) }
    : async (a: Parameters<Session["synthetic"]>[0]) => { await wait(); return s.synthetic(a) } }))
  expect(h.hooks("experimental.idle")).toBe(1)
  // when
  armed = true
  const idle = h.idle()
  await entered.promise
  const pause = h.control("pause")
  if (gate === "context") await pause
  else {
    // Let the pending command reach the store; admission holds its mutex until synthetic returns.
    await h.clock.advance(0)
    expect((await h.stored())?.status).toBe("active")
  }
  release.resolve()
  await Promise.all([idle, pause])
  await h.idle()
  // then
  expect(await h.stored()).toMatchObject({ status: "paused" })
  expect(h.synthetic).toHaveLength(gate === "context" ? 0 : 1)
})
