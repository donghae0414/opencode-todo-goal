import { expect, test } from "bun:test"
import { getTodoWidgetLines } from "../../src/todo/rendering.ts"
import type { TodoPhase } from "../../src/todo/state.ts"
import { todoRows, todoRowStyle } from "../../src/tui/rows.ts"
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
