import { isIncompleteTodo } from "../todo/rendering.ts"
import { isTodoPhaseArray } from "../todo/state.ts"
import type { TodoPhase } from "../todo/state.ts"
import type { Goal } from "./types.ts"

// Port of senpi goal/todo-gate.ts (e9ae3e0); a new goal replaces a complete one instead of archiving it.
const MAX_LISTED_TASKS = 5

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null
}

/** Contents of every pending / in_progress task; the goal cannot complete while any remain. */
export function openTodoTaskContents(phases: readonly TodoPhase[]): string[] {
  return phases.flatMap((phase) => phase.tasks).filter(isIncompleteTodo).map((task) => task.content)
}

export function openTodoCompletionError(openTasks: readonly string[]): string {
  const listed = openTasks
    .slice(0, MAX_LISTED_TASKS)
    .map((task) => `"${task}"`)
    .join(", ")
  const suffix = openTasks.length > MAX_LISTED_TASKS ? ` and ${openTasks.length - MAX_LISTED_TASKS} more` : ""
  return (
    `cannot mark the goal complete: ${openTasks.length} open todo task(s) remain: ${listed}${suffix}. ` +
    "Do the remaining work, or drop the tasks that are genuinely no longer needed - closing an unfinished task " +
    "to clear this gate reports a completion that did not happen. Then run the completion audit again and retry update_goal."
  )
}

/** True when a successful todo result came from init / append and left at least one open task behind. */
export function todoResultAddsOpenTasks(details: unknown): boolean {
  if (!isRecord(details)) return false
  const op = details.op
  if (op !== "init" && op !== "append") return false
  const phases = details.phases
  if (!isTodoPhaseArray(phases)) return false
  return phases.some((phase) => phase.tasks.some(isIncompleteTodo))
}

/** Appended to a todo result that adds open tasks while the session has no goal, or only a complete one. */
export function staleGoalTodoReminder(goal: Goal | undefined): string | undefined {
  if (goal !== undefined && goal.status !== "complete") return undefined
  const staleLine =
    goal === undefined
      ? "New todo tasks were added, but this thread has no goal registered."
      : "New todo tasks were added, but the registered goal is already complete (stale), so the new work is untracked."
  const fixLine =
    goal === undefined
      ? "Register one with create_goal only when the work must outlive this turn - it waits on external state or needs more than one verify-and-fix round."
      : "Register one with create_goal only when the work must outlive this turn - it waits on external state or needs more than one verify-and-fix round; a new goal replaces the completed one."
  return ["<system-reminder>", staleLine, fixLine, "Otherwise continue without a goal.", "</system-reminder>"].join(
    "\n",
  )
}
