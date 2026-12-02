import { expect, test } from "bun:test"
import { currentBoot } from "../../src/goal/store.ts"
import { setupPlugin } from "../../src/server.ts"
import { createFakeServerContext } from "../helpers/fake-context.ts"
import type { SessionHookInput, SessionMessages } from "../helpers/fake-context.ts"

const sessionID = "s" as SessionHookInput<"prompt">["sessionID"]
const messageID = "p" as SessionHookInput<"prompt">["messageID"]
const msg = (value: object) => value as SessionMessages[number]
const assistant = (...content: object[]) => msg({ type: "assistant", content })
const user = msg({ type: "user", text: "Implement this" })
const question = { type: "tool", name: "question", state: { status: "completed", input: {}, content: [] } }
const finalPrefix = "<system-reminder>\nSecond and final reminder. "
const reminder = (ask: string, now: string, next: string, final = false) =>
  `${final ? finalPrefix : "<system-reminder>\n"}The turn ended with open todo work and no question to the user. Ask: ${ask}. Now: ${now}. Next: ${next}. Either continue the next open task now with real tool calls, or mark it done/dropped via the todo tool and tell the user in one sentence why you stopped. Do not restate the plan.\n</system-reminder>`

async function fixture(backstop = true) {
  const h = createFakeServerContext()
  const options = { boot: currentBoot(), warn: () => {}, clock: h.clock }
  h.setSessionTokens(sessionID, { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } })
  const context = { ...h.context, options: { backstop } }
  const plugin = await setupPlugin(context, options)
  const idle = (background: SessionHookInput<"experimental.idle">["background"] = []) =>
    h.fire("experimental.idle", { sessionID, background })
  const prompt = (text: string) =>
    h.fire("prompt", { sessionID, messageID, prompt: { text }, delivery: "steer" })
  const todo = h.tools().find(t => t.name === "todo")
  if (!todo) throw new Error("missing todo tool")
  await h.deliver({ type: "session.step.started", id: "evt_1", created: 0, durable: { version: 1, seq: 1, aggregateID: sessionID },
    data: { sessionID, assistantMessageID: "a", started: 0, agent: "build", model: { id: "test", providerID: "test" } } })
  const apply = (op: object) => todo.execute(op, { sessionID, messageID: "a" } as Parameters<typeof todo.execute>[1])
  await apply({ op: "init", items: ["A"] })
  return { ...h, plugin, apply, idle, prompt, options, notices: () => h.rpcEmits.filter(e => e.args[0] === "notice") }
}

test("two reminders then one warning and silence with sanitized Ask, Now and Next", async () => {
  // given
  const h = await fixture()
  await h.apply({ op: "append", phase: "Later", items: ["B"] })
  await h.prompt("\u001b[32mresolve\n" + "x".repeat(200))
  const ask = "resolve " + "x".repeat(112)
  // when
  for (let i = 0; i < 5; i++) await h.idle()
  // then
  expect(h.synthetic.map(s => [s.text, s.metadata?.kind])).toEqual([
    [reminder(ask, "A (Tasks)", "B (Later)"), "todo-owed"],
    [reminder(ask, "A (Tasks)", "B (Later)", true), "todo-owed"],
  ])
  expect(h.notices().map(n => n.args[1])).toEqual([expect.objectContaining({ variant: "warning",
    message: "Agent stopped with 2 open todo tasks (Now: A (Tasks)): 2 automatic continuations in a row ended without closing a task. Reply to resume it, or ask the agent to mark the tasks done or dropped." })])
})

for (const reset of ["prompt", "previously open task closes", "added task closes"]) test(`reminder chain: ${reset}`, async () => {
  // given
  const h = await fixture()
  await h.idle(); await h.idle()
  // when
  if (reset === "prompt") await h.prompt("new ask")
  else {
    await h.apply({ op: "append", phase: "Tasks", items: ["B"] })
    await h.apply({ op: "done", task: reset === "added task closes" ? "B" : "A" })
  }
  await h.idle()
  // then
  if (reset === "added task closes") {
    expect(h.synthetic).toHaveLength(2)
    expect(h.notices()).toHaveLength(1)
  } else {
    expect(h.synthetic[2]?.text).toBe(reset === "prompt"
      ? reminder("new ask", "A (Tasks)", "none") : reminder("(no user request captured)", "B (Tasks)", "none"))
    expect(h.notices()).toHaveLength(0)
  }
})

test("a new instance after two reminders warns once and sends no third reminder", async () => {
  // given
  const h = await fixture()
  await h.idle(); await h.idle()
  const fresh = createFakeServerContext()
  fresh.setSession(sessionID, await h.context.session.get({ sessionID }))
  await setupPlugin({ ...fresh.context, storage: h.context.storage }, h.options)
  // when
  for (let i = 0; i < 3; i++) await fresh.fire("experimental.idle", { sessionID, background: [] })
  // then
  expect(fresh.synthetic).toHaveLength(0)
  expect(fresh.rpcEmits.filter(e => e.args[0] === "notice")).toHaveLength(1)
})

for (const suppression of ["backstop:false", "no open tasks", "paused", "blocked", "question tool", "question text",
  "subagent", "image", "video", "codemode", "child without goal", "child with active goal"]) {
  test(`no automatic input: ${suppression}`, async () => {
    // given
    const h = await fixture(suppression !== "backstop:false")
    if (suppression === "no open tasks") await h.apply({ op: "done", task: "A" })
    if (["paused", "blocked", "child with active goal"].includes(suppression)) {
      await h.plugin.store.create(sessionID, "finish")
      if (suppression === "paused") await h.plugin.store.update(sessionID, { status: "paused", source: "user" })
      if (suppression === "blocked") await h.plugin.store.update(sessionID, { status: "blocked", source: "model", reason: "waiting" })
    }
    if (suppression.startsWith("child")) h.setSession(sessionID, { ...await h.context.session.get({ sessionID }), parentID: "p" })
    if (suppression === "question tool") h.setMessages(sessionID, [user, assistant(question), assistant({ type: "text", text: "waiting" })])
    if (suppression === "question text") h.setMessages(sessionID, [user, assistant({ type: "text", text: "Intro.\n\n**Ready？** Let me know." })])
    const backgrounds: SessionHookInput<"experimental.idle">["background"] = [
      { kind: "subagent", sessionID, childSessionID: sessionID, agent: "build", description: "inspect" },
      { kind: "image", sessionID, model: "test", path: "x" }, { kind: "video", sessionID, path: "x" },
      { kind: "codemode", sessionID, jobID: "job" },
    ]
    // when
    await h.idle(backgrounds.filter(b => b.kind === suppression))
    // then
    expect(h.synthetic).toHaveLength(0)
    expect(h.notices()).toHaveLength(0)
  })
}

test("a complete goal and a question from an earlier turn permit the reminder", async () => {
  // given
  const h = await fixture()
  await h.plugin.store.create(sessionID, "previous")
  await h.plugin.store.update(sessionID, { status: "complete", source: "model" })
  h.setMessages(sessionID, [user, assistant(question), user, assistant({ type: "text", text: "done for now" })])
  // when
  await h.idle()
  // then
  expect(h.synthetic).toHaveLength(1)
  expect(h.synthetic[0]?.metadata?.kind).toBe("todo-owed")
})

test("session deletion removes the persisted reminder chain", async () => {
  // given
  const h = await fixture()
  await h.idle()
  expect(h.store.has("backstop:s")).toBe(true)
  // when
  await h.deliver({ type: "session.deleted", id: "evt_2", created: 0, durable: { version: 2, seq: 2, aggregateID: sessionID }, data: { sessionID } })
  // then
  expect(h.store.has("backstop:s")).toBe(false)
})
