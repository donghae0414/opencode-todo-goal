import { Plugin } from "@opencode/plugin"
import { currentBoot } from "./goal/store.ts"
import { safeHook } from "./hooks.ts"
import type { Warn } from "./hooks.ts"
import { todoRpc } from "./rpc.ts"
import type { TodoSnapshot } from "./rpc.ts"
import { createTodoReader } from "./todo/reader.ts"
import { addTaskSection } from "./todo/system.ts"
import { registerTodoTool } from "./todo/tool.ts"

const warn: Warn = (error) => console.warn("opencode-todo-goal: hook or notification failed", error)
const clock = {
  now: Date.now,
  setTimeout: (fn: () => void, ms: number) => +setTimeout(fn, ms),
  clearTimeout: (id: number) => clearTimeout(id),
}
type SetupOptions = Parameters<typeof createTodoReader>[1] & {
  readonly readGoalFields?: (sessionID: Parameters<Awaited<ReturnType<typeof createTodoReader>>["read"]>[0]) =>
    Promise<Pick<TodoSnapshot, "goal" | "builtinGoalEnabled">>
  readonly afterApply?: Parameters<typeof registerTodoTool>[1]["afterApply"]
}

export async function setupTodo(
  ctx: Parameters<typeof createTodoReader>[0] & Pick<Plugin.Context, "tool"> & {
    readonly rpc: Pick<Plugin.Context["rpc"], "register">
  },
  options: SetupOptions = { boot: currentBoot(), warn, clock },
) {
  const reader = await createTodoReader(ctx, options)
  const readGoalFields = options.readGoalFields ?? (() => ({ goal: null, builtinGoalEnabled: false }))
  const rpc = await ctx.rpc.register(todoRpc, {
    async get(input): Promise<TodoSnapshot> {
      // The host validates the portable RPC schema before calling its Promise handler.
      const { sessionID } = input as { readonly sessionID: Parameters<typeof reader.read>[0] }
      return { ...await reader.read(sessionID), ...await readGoalFields(sessionID) }
    },
  })
  await registerTodoTool(ctx.tool, {
    reader,
    afterApply: options.afterApply,
    changed: safeHook(options.warn, async (change) =>
      rpc.events.emit("changed", { ...change, ...await readGoalFields(change.sessionID) })),
  })
  const add = safeHook(options.warn, addTaskSection)
  await ctx.session.hook("context", add)
  await ctx.session.hook("generate", add)
  await ctx.session.hook("compaction", add)
  return { reader, rpc }
}

export default Plugin.define({
  id: todoRpc.id,
  async setup(ctx) {
    await setupTodo(ctx)
  },
})
