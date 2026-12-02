import { Plugin } from "@opencode/plugin"
import { createBuiltinGoalDetector } from "./goal/builtin.ts"
import { registerGoalCommand } from "./goal/command.ts"
import { registerCompatGoalRpc } from "./goal/compat-rpc.ts"
import { staleGoalTodoReminder, todoResultAddsOpenTasks } from "./goal/gate.ts"
import { createNotifier, goalSnapshot, publishGoalWrites } from "./goal/notice.ts"
import { createGoalStore, currentBoot } from "./goal/store.ts"
import { registerGoalTools } from "./goal/tools.ts"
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
type Options = Parameters<typeof createTodoReader>[1]
type SessionID = Parameters<Awaited<ReturnType<typeof createTodoReader>>["read"]>[0]
type SetupOptions = Options & {
  readonly readGoalFields?: (sessionID: SessionID) => Promise<Pick<TodoSnapshot, "goal" | "builtinGoalEnabled">>
  readonly afterApply?: Parameters<typeof registerTodoTool>[1]["afterApply"]
}
type TodoContext = Parameters<typeof createTodoReader>[0] & Pick<Plugin.Context, "tool"> & {
  readonly rpc: Pick<Plugin.Context["rpc"], "register">
}
type PluginContext = TodoContext & Pick<Plugin.Context, "plugin"> & {
  readonly session: Pick<Plugin.Context["session"], "get" | "context" | "hook" | "synthetic">
  readonly command: Pick<Plugin.Context["command"], "transform">
}

export async function setupTodo(ctx: TodoContext, options: SetupOptions = { boot: currentBoot(), warn, clock }) {
  const reader = await createTodoReader(ctx, options)
  const readGoalFields = options.readGoalFields ?? (async () => ({ goal: null, builtinGoalEnabled: false }))
  const rpc = await ctx.rpc.register(todoRpc, {
    async get(input): Promise<TodoSnapshot> {
      // The host validates the portable RPC schema before calling its Promise handler.
      const { sessionID } = input as { readonly sessionID: SessionID }
      return { ...await reader.read(sessionID), ...await readGoalFields(sessionID) }
    },
  })
  const emit = async (change: Pick<TodoSnapshot, "phases" | "rev"> & { readonly sessionID: SessionID }) =>
    rpc.events.emit("changed", { ...change, ...await readGoalFields(change.sessionID) })
  await registerTodoTool(ctx.tool, { reader, afterApply: options.afterApply, changed: safeHook(options.warn, emit) })
  const add = safeHook(options.warn, addTaskSection)
  await ctx.session.hook("context", add)
  await ctx.session.hook("generate", add)
  await ctx.session.hook("compaction", add)
  /** Publishes the session's current snapshot, e.g. after its goal changed. */
  const announce = safeHook(options.warn, async (sessionID: SessionID) => emit({ sessionID, ...await reader.read(sessionID) }))
  return { reader, rpc, announce }
}

export async function setupPlugin(ctx: PluginContext, options: Options = { boot: currentBoot(), warn, clock }) {
  const builtin = createBuiltinGoalDetector(ctx.plugin, options.warn)
  const stored = createGoalStore({ storage: ctx.storage, session: ctx.session, now: options.clock.now })
  const compatChanged = await registerCompatGoalRpc(ctx.rpc, stored, options.warn)
  const todo = await setupTodo(ctx, {
    ...options,
    readGoalFields: async (sessionID) => ({
      goal: goalSnapshot(await stored.get(sessionID)), builtinGoalEnabled: await builtin.enabled(),
    }),
    afterApply: async (sessionID, result) =>
      todoResultAddsOpenTasks(result) ? staleGoalTodoReminder(await stored.get(sessionID)) : undefined,
  })
  const store = publishGoalWrites(stored, async (sessionID, goal) => {
    await compatChanged(sessionID, goal)
    // Our snapshot re-reads the todo list under the session queue, which update_goal holds while it writes.
    void todo.announce(sessionID)
  })
  await registerGoalTools(ctx.tool, { store, reader: todo.reader, session: ctx.session })
  await registerGoalCommand(ctx.command, { store, session: ctx.session })
  const deleted = ctx.event.subscribe({ types: ["session.deleted"] })
  const remove = safeHook(options.warn, async (sessionID: SessionID) => {
    await store.delete(sessionID)
  })
  // The Promise adapter owns and closes subscriptions when the plugin unloads.
  void safeHook(options.warn, async () => {
    for await (const e of deleted) await remove(e.data.sessionID)
  })()
  builtin.arm()
  return { ...todo, store, notify: createNotifier(todo.rpc, options.warn) }
}

export default Plugin.define({
  id: todoRpc.id,
  async setup(ctx) {
    await setupPlugin(ctx)
  },
})
