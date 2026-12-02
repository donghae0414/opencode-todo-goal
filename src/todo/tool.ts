import type { Plugin } from "@opencode/plugin"
import { applyParams, getCompletionTransitions } from "./operations.ts"
import { TODO_PARAMS_JSON_SCHEMA, TODO_TOOL_DESCRIPTION } from "./prompt.ts"
import type { TodoReader } from "./reader.ts"
import { formatSummary } from "./rendering.ts"
import { clonePhases } from "./state.ts"
import type { TodoOpEntry, TodoPhase } from "./state.ts"

type SessionID = Parameters<TodoReader["read"]>[0]
type Change = {
  readonly sessionID: SessionID
  readonly phases: TodoPhase[]
  readonly rev: number
}
type ToolDeps = {
  readonly reader: TodoReader
  readonly changed: (change: Change) => Promise<void>
  /** A note appended to a successful result (the stale-goal reminder); runs under the session queue before saving. */
  readonly afterApply?: (sessionID: SessionID, result: { readonly op: TodoOpEntry["op"]; readonly phases: TodoPhase[] }) =>
    Promise<string | undefined>
}

export function registerTodoTool(tool: Plugin.Context["tool"], { reader, changed, afterApply }: ToolDeps) {
  return tool.transform((editor) => editor.add({
    name: "todo",
    description: TODO_TOOL_DESCRIPTION,
    input: TODO_PARAMS_JSON_SCHEMA,
    options: { codemode: false },
    async execute(input, { sessionID, messageID }) {
      // OpenCode validates JSON Schema before execute; its Promise binding types the decoded input as unknown.
      const params = input as TodoOpEntry
      const readOnly = params.op === "view"
      return reader.withSnapshot({ sessionID, ...(readOnly ? {} : { messageID, settled: true }) }, async (previous, save) => {
        const { phases, errors } = applyParams(clonePhases(previous.phases), params)
        if (errors.length) throw new Error(formatSummary(previous.phases, errors))
        const completedTasks = getCompletionTransitions(previous.phases, phases)
        const reminder = await afterApply?.(sessionID, { op: params.op, phases })
        const rev = readOnly ? previous.rev : await save(phases)
        if (!readOnly) await changed({ sessionID, phases, rev })
        const summary = formatSummary(phases, [], readOnly)
        return {
          content: reminder ? `${summary}\n\n${reminder}` : summary,
          metadata: {
            op: params.op, phases, storage: "session", rev, truncated: false,
            ...(completedTasks.length ? { completedTasks } : {}),
          },
        }
      })
    },
  }))
}
