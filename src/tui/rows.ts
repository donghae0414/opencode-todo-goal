import { nextActionableTask } from "../todo/operations.ts"
import { getTodoMarker, sanitizeTodoText } from "../todo/rendering.ts"
import type { TodoPhase, TodoStatus } from "../todo/state.ts"

/** One line of the sidebar's todo block. A task keeps its marker apart so its text can wrap beside it. */
export type TodoRow =
  | { readonly role: "title" | "phase"; readonly text: string }
  | { readonly role: TodoStatus; readonly marker: string; readonly text: string }

/**
 * The host theme tokens a todo block is drawn with. The highlight is the text color of the theme's selected items:
 * it follows the theme's own choice of step, where a fixed step of the accent hue is unreadable in several themes.
 */
export type TodoTheme<Color> = {
  readonly text: {
    readonly base: Color
    readonly muted: Color
    readonly action: { readonly primary: { readonly selected: Color } }
  }
}

/**
 * The sidebar block for a list: the lines of pi's `getTodoWidgetLines`, each with the role it is drawn in, and
 * nothing when no task is actionable.
 */
export function todoRows(phases: readonly TodoPhase[]): readonly TodoRow[] | undefined {
  const active = nextActionableTask(phases)
  const phase = active && phases.find((candidate) => candidate.tasks.includes(active))
  if (!phase) return undefined
  return [
    { role: "title", text: "Todo" },
    { role: "phase", text: sanitizeTodoText(phase.name) },
    ...phase.tasks.map((task) => ({
      role: task.status, marker: getTodoMarker(task.status), text: sanitizeTodoText(task.content),
    })),
  ]
}

/** How a row is drawn: the task in progress stands out, closed tasks and the phase name recede. */
export function todoRowStyle<Color>(
  theme: TodoTheme<Color>,
  role: TodoRow["role"],
): { readonly fg: Color; readonly bold: boolean } {
  switch (role) {
    case "title":
      return { fg: theme.text.base, bold: true }
    case "in_progress":
      return { fg: theme.text.action.primary.selected, bold: true }
    case "pending":
      return { fg: theme.text.base, bold: false }
    case "phase":
    case "completed":
    case "abandoned":
      return { fg: theme.text.muted, bold: false }
    default:
      return role satisfies never
  }
}
