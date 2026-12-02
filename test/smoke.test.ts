import { describe, expect, test } from "bun:test"
import server from "../src/server"
import tui from "../src/tui"
import { createFakeClock, createFakeServerContext, createFakeTuiContext } from "./helpers/fake-context"

describe("package entries", () => {
  test("server entry default-exports a plugin with the server id", async () => {
    // given
    const harness = createFakeServerContext()

    // when
    const cleanup = await server.setup(harness.context as never)

    // then
    expect(server.id).toBe("opencode-todo-goal")
    expect(cleanup).toBeUndefined()
  })

  test("tui entry default-exports a plugin with the tui id", () => {
    // given / when / then
    expect(tui.id).toBe("opencode-todo-goal.tui")
    expect(typeof tui.setup).toBe("function")
  })
})

describe("fake context", () => {
  test("storage round-trips and injected failures reject once", async () => {
    // given
    const { context, failNext } = createFakeServerContext()
    await context.storage.set("a/1", { n: 1 })

    // when
    failNext("storage.set")

    // then
    await expect(context.storage.set("a/2", { n: 2 })).rejects.toThrow("injected failure: storage.set")
    await context.storage.set("a/2", { n: 2 })
    const scan = await context.storage.scan({ prefix: "a/" })
    expect(scan.entries.map((entry) => entry.key)).toEqual(["a/1", "a/2"])
    expect(await context.storage.get("a/1")).toEqual({ n: 1 })
  })

  test("clock advance fires due timers in order", async () => {
    // given
    const clock = createFakeClock(1000)
    const fired: string[] = []
    clock.setTimeout(() => fired.push("late"), 50)
    clock.setTimeout(() => fired.push("early"), 10)

    // when
    await clock.advance(20)

    // then
    expect(fired).toEqual(["early"])
    await clock.advance(30)
    expect(fired).toEqual(["early", "late"])
    expect(clock.now()).toBe(1050)
  })

  test("tool.transform collects tools and tui fake records toasts", async () => {
    // given
    const server = createFakeServerContext()
    const tuiHarness = createFakeTuiContext()

    // when
    await server.context.tool.transform((editor) => {
      expect(editor.list()).toEqual([])
    })
    tuiHarness.context.ui.toast.show({ message: "hi" })

    // then
    expect(server.tools()).toEqual([])
    expect(tuiHarness.toasts).toEqual([{ message: "hi" }])
  })
})
