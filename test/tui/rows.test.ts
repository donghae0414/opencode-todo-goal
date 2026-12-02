import { expect, test } from "bun:test"
import { getTodoWidgetLines } from "../../src/todo/rendering.ts"
import type { TodoPhase } from "../../src/todo/state.ts"
import type { GoalSnapshot } from "../../src/rpc.ts"
import { goalBlock, goalStatusStyle, SIDEBAR_OBJECTIVE_LENGTH, todoRows, todoRowStyle } from "../../src/tui/rows.ts"
import type { TodoRow } from "../../src/tui/rows.ts"

/** A row as the sidebar draws it: the marker, one space, then the text. */
const drawn = (row: TodoRow) => ("marker" in row ? `${row.marker} ${row.text}` : row.text)

const lists: ReadonlyArray<readonly [string, TodoPhase[]]> = [
  ["a task in progress in a later phase", [
    { name: "Plan", tasks: [{ content: "Read the brief", status: "completed" }, { content: "Ask the owner", status: "pending" }] },
    { name: "Build", tasks: [
      { content: "Port the core", status: "completed" },
      { content: "Wire the sidebar", status: "in_progress" },
      { content: "Write the tests", status: "pending" },
      { content: "Draw call rows", status: "abandoned" },
    ] },
  ]],
  ["only pending tasks", [
    { name: "Done", tasks: [{ content: "Closed", status: "completed" }] },
    { name: "Next", tasks: [{ content: "First", status: "pending" }, { content: "Second", status: "pending" }] },
  ]],
  ["control characters in its names", [
    { name: "Ship\n\u001b[31mnow\u001b[0m", tasks: [{ content: "Fix\tthe  bug\r\n", status: "pending" }] },
  ]],
  ["every task closed", [
    { name: "Done", tasks: [{ content: "Closed", status: "completed" }, { content: "Dropped", status: "abandoned" }] },
  ]],
  ["no phases", []],
]

test.each(lists)("draws pi's widget lines for a list with %s", (_name, phases) => {
  // given
  const widget = getTodoWidgetLines(phases)

  // when
  const rows = todoRows(phases)

  // then
  expect(rows?.map(drawn)).toEqual(widget)
})

test("labels the title, the active phase and each of its tasks by status", () => {
  // given
  const phases: TodoPhase[] = [{
    name: "Build",
    tasks: [
      { content: "Port the core", status: "completed" },
      { content: "Wire the sidebar", status: "in_progress" },
      { content: "Write the tests", status: "pending" },
      { content: "Draw call rows", status: "abandoned" },
    ],
  }]

  // when
  const rows = todoRows(phases)

  // then
  expect(rows?.map((row) => row.role)).toEqual(["title", "phase", "completed", "in_progress", "pending", "abandoned"])
})

const theme = { text: { base: "base", muted: "muted", action: { primary: { selected: "highlight" } } } }

test.each([
  ["title", "base", true],
  ["phase", "muted", false],
  ["completed", "muted", false],
  ["in_progress", "highlight", true],
  ["abandoned", "muted", false],
  ["pending", "base", false],
] as const)("draws a %s row in the %s color, bold %p", (role, fg, bold) => {
  // given / when
  const style = todoRowStyle(theme, role)

  // then
  expect(style).toEqual({ fg, bold })
})

const goal = (fields: Partial<GoalSnapshot> = {}): GoalSnapshot => ({
  id: "g", objective: "Ship the sidebar", status: "active", ...fields,
})

test("shows no goal block for a session without a goal", () => {
  // given / when
  const block = goalBlock(null)

  // then
  expect(block).toBeUndefined()
})

test("shows an active goal's status and objective", () => {
  // given / when
  const block = goalBlock(goal())

  // then
  expect(block).toEqual({ status: "active", objective: "Ship the sidebar" })
})

test.each(["paused", "blocked"] as const)("shows why a %s goal stopped", (status) => {
  // given / when
  const block = goalBlock(goal({ status, reason: "The turn was\ninterrupted." }))

  // then
  expect(block).toEqual({ status, objective: "Ship the sidebar", reason: "The turn was interrupted." })
})

test.each(["active", "complete"] as const)("leaves out a stale reason on a %s goal", (status) => {
  // given / when
  const block = goalBlock(goal({ status, reason: "The turn was interrupted." }))

  // then
  expect(block).toEqual({ status, objective: "Ship the sidebar" })
})

test("puts an objective with control characters on one line", () => {
  // given / when
  const block = goalBlock(goal({ objective: "Ship\n\u001b[31mthe\u001b[0m\tsidebar\r\n" }))

  // then
  expect(block?.objective).toBe("Ship the sidebar")
})

test("clips a long objective to the sidebar's length with an ellipsis", () => {
  // given
  const objective = "界".repeat(SIDEBAR_OBJECTIVE_LENGTH + 1)

  // when
  const block = goalBlock(goal({ objective }))

  // then
  expect([...(block?.objective ?? "")]).toEqual([..."界".repeat(SIDEBAR_OBJECTIVE_LENGTH - 1), "…"])
})

test("keeps an objective of exactly the sidebar's length whole", () => {
  // given
  const objective = "a".repeat(SIDEBAR_OBJECTIVE_LENGTH)

  // when
  const block = goalBlock(goal({ objective }))

  // then
  expect(block?.objective).toBe(objective)
})

test.each([
  ["active", "highlight", true],
  ["paused", "base", true],
  ["blocked", "base", true],
  ["complete", "muted", false],
] as const)("draws a %s goal's status in the %s color, bold %p", (status, fg, bold) => {
  // given / when
  const style = goalStatusStyle(theme, status)

  // then
  expect(style).toEqual({ fg, bold })
})
