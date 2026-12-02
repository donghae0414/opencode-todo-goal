import type { Plugin, Rpc } from "@opencode/plugin"
import type { ToolHooks } from "@opencode/plugin/promise/tool"
import type { Plugin as TuiPlugin } from "@opencode/plugin/tui"
import { createStore, produce } from "solid-js/store"

type ServerContext = Plugin.Context
type TuiContext = TuiPlugin.Context

type ToolEditor = Parameters<Parameters<ServerContext["tool"]["transform"]>[0]>[0]
type ToolInfo = ReturnType<ToolEditor["list"]>[number]
type CommandEditor = Parameters<Parameters<ServerContext["command"]["transform"]>[0]>[0]
type CommandDefinition = Parameters<CommandEditor["add"]>[0]

declare const sessionHook: ServerContext["session"]["hook"]
export type SessionHookName = Parameters<typeof sessionHook>[0]
type SessionHookCallback<Name extends SessionHookName> = Parameters<typeof sessionHook<Name>>[1]
export type SessionHookInput<Name extends SessionHookName> = Parameters<SessionHookCallback<Name>>[0]

type SessionGetInput = Parameters<ServerContext["session"]["get"]>[0]
type SessionSyntheticInput = Parameters<ServerContext["session"]["synthetic"]>[0]
type SessionPromptInput = Parameters<ServerContext["session"]["prompt"]>[0]
type SessionUpdateInput = Parameters<ServerContext["session"]["update"]>[0]
type SessionContextInput = Parameters<ServerContext["session"]["context"]>[0]
export type SessionInfo = Awaited<ReturnType<ServerContext["session"]["get"]>>
export type SessionMessages = Awaited<ReturnType<ServerContext["session"]["context"]>>
type SyntheticResult = Awaited<ReturnType<ServerContext["session"]["synthetic"]>>
type PromptResult = Awaited<ReturnType<ServerContext["session"]["prompt"]>>
type EventSubscribeOptions = Parameters<ServerContext["event"]["subscribe"]>[0]
type StorageScanOptions = Parameters<ServerContext["storage"]["scan"]>[0]
type StorageValue = Parameters<ServerContext["storage"]["set"]>[1]
type EventOf<Subscribe> = Subscribe extends (...args: never[]) => AsyncIterable<infer E> ? E : never
export type ServerEvent = EventOf<ServerContext["event"]["subscribe"]>

export type FakeServerContext = {
  readonly tool: ServerContext["tool"]
  readonly session: Pick<ServerContext["session"], "hook" | "get" | "context" | "synthetic" | "prompt" | "update">
  readonly storage: ServerContext["storage"]
  readonly event: ServerContext["event"]
  readonly rpc: Pick<ServerContext["rpc"], "register">
  readonly command: Pick<ServerContext["command"], "transform" | "reload">
  readonly plugin: ServerContext["plugin"]
}

/** Operations a test may make fail. */
export type FailableOperation =
  | "storage.get"
  | "storage.set"
  | "storage.remove"
  | "storage.scan"
  | "session.get"
  | "session.context"
  | "session.synthetic"
  | "session.prompt"
  | "session.update"
  | "rpc.emit"

export interface FakeClock {
  now(): number
  /** Moves time forward, running every due timer in order, then lets pending promise continuations settle. */
  advance(ms: number): Promise<void>
  setTimeout(callback: () => void, ms: number): number
  clearTimeout(id: number): void
  pendingTimers(): number
}

export interface RecordedRpcEmit {
  readonly definition: Rpc.PortableDefinition
  readonly args: readonly unknown[]
}

type RpcHandler = (input: unknown, context: unknown) => Promise<unknown>

export interface FakeServerHarness {
  readonly context: FakeServerContext
  readonly clock: FakeClock
  /** Tools added through `tool.transform`, in registration order. */
  tools(): readonly ToolInfo[]
  commands(): readonly CommandDefinition[]
  hooks(name: SessionHookName): number
  /** Runs every callback registered for the hook; the input object is shared so tests can read mutations. */
  fire<Name extends SessionHookName>(name: Name, input: SessionHookInput<Name>): Promise<void>
  fireTool<Name extends keyof ToolHooks>(name: Name, input: ToolHooks[Name]): Promise<void>
  /** Storage content, for assertions. */
  readonly store: Map<string, StorageValue>
  setSession(sessionID: string, session: SessionInfo): void
  /** Stores a partial session record carrying only `id` and `tokens`, for code that reads token usage. */
  setSessionTokens(sessionID: string, tokens: SessionInfo["tokens"]): void
  setMessages(sessionID: string, messages: SessionMessages): void
  readonly synthetic: SessionSyntheticInput[]
  readonly prompts: SessionPromptInput[]
  readonly updates: SessionUpdateInput[]
  readonly rpcDefinitions: Rpc.PortableDefinition[]
  readonly rpcEmits: RecordedRpcEmit[]
  /** Invokes a handler registered with `rpc.register` by its method name. */
  callRpc(method: string, input: unknown): Promise<unknown>
  /** Delivers an event to every active `event.subscribe` iterator that accepts it. */
  emit(event: ServerEvent): void
  /** Waits until each accepting iterator has requested the next event. */
  deliver(event: ServerEvent): Promise<void>
  /** Fails the next `times` calls of an operation with `error`. */
  failNext(operation: FailableOperation, error?: Error, times?: number): void
  /** Fails every call of an operation until `clearFailures`. */
  failAlways(operation: FailableOperation, error?: Error): void
  clearFailures(): void
}

export interface FakeServerOptions {
  readonly startTime?: number
  readonly plugins?: Awaited<ReturnType<ServerContext["plugin"]["list"]>>
}

interface Timer {
  readonly id: number
  readonly at: number
  readonly order: number
  readonly callback: () => void
}

export function createFakeClock(startTime = 0): FakeClock {
  let current = startTime
  let nextId = 1
  const timers = new Map<number, Timer>()
  const settle = async () => {
    for (let i = 0; i < 10; i++) await Promise.resolve()
  }
  return {
    now: () => current,
    setTimeout(callback, ms) {
      const id = nextId++
      timers.set(id, { id, at: current + ms, order: id, callback })
      return id
    },
    clearTimeout: (id) => void timers.delete(id),
    pendingTimers: () => timers.size,
    async advance(ms) {
      const target = current + ms
      for (;;) {
        const due = [...timers.values()]
          .filter((timer) => timer.at <= target)
          .sort((a, b) => a.at - b.at || a.order - b.order)[0]
        if (!due) break
        timers.delete(due.id)
        current = due.at
        due.callback()
        await settle()
      }
      current = target
      await settle()
    },
  }
}

export function createFakeServerContext(options: FakeServerOptions = {}): FakeServerHarness {
  const clock = createFakeClock(options.startTime)
  const store = new Map<string, StorageValue>()
  const sessions = new Map<string, SessionInfo>()
  const messages = new Map<string, SessionMessages>()
  const synthetic: SessionSyntheticInput[] = []
  const prompts: SessionPromptInput[] = []
  const updates: SessionUpdateInput[] = []
  const tools = new Map<string, ToolInfo>()
  const commands: CommandDefinition[] = []
  const hooks = new Map<string, Array<(input: never) => Promise<void> | void>>()
  const toolHooks = new Map<keyof ToolHooks, Array<(input: never) => Promise<void> | void>>()
  const rpcDefinitions: Rpc.PortableDefinition[] = []
  const rpcEmits: RecordedRpcEmit[] = []
  const rpcHandlers = new Map<string, RpcHandler>()
  const subscribers = new Set<{
    readonly options: EventSubscribeOptions
    readonly push: (event: ServerEvent) => Promise<void>
  }>()
  const failOnce = new Map<FailableOperation, Error[]>()
  const failEvery = new Map<FailableOperation, Error>()

  const failure = (operation: FailableOperation): Error | undefined => {
    const queued = failOnce.get(operation)
    if (queued?.length) return queued.shift()
    return failEvery.get(operation)
  }
  const guard = async <A>(operation: FailableOperation, run: () => A): Promise<Awaited<A>> => {
    const error = failure(operation)
    if (error) throw error
    return await run()
  }

  const toolEditor: ToolEditor = {
    list: () => [...tools.values()],
    get: (id) => tools.get(id),
    namespace: () => {},
    add: (tool) => void tools.set(tool.name, { ...tool, id: tool.name }),
    update: (id, update) => {
      const tool = tools.get(id)
      if (tool) update(tool)
    },
    remove: (id) => void tools.delete(id),
  }
  const commandEditor: CommandEditor = { add: (definition) => void commands.push(definition) }

  const registration = { dispose: async () => {} }

  const subscribe = ((subscribeOptions: EventSubscribeOptions) => {
    const queue: Array<{ event: ServerEvent; handled: () => void }> = []
    let wake: (() => void) | undefined
    const entry = {
      options: subscribeOptions,
      push: (event: ServerEvent) => {
        if (subscribeOptions?.types && !subscribeOptions.types.includes(event.type)) return Promise.resolve()
        const { promise, resolve } = Promise.withResolvers<void>()
        queue.push({ event, handled: resolve })
        wake?.()
        return promise
      },
    }
    subscribers.add(entry)
    return {
      async *[Symbol.asyncIterator]() {
        try {
          for (;;) {
            const next = queue.shift()
            if (next) {
              yield next.event
              next.handled()
            }
            else await new Promise<void>((resolve) => (wake = resolve))
          }
        } finally {
          subscribers.delete(entry)
        }
      },
    }
  }) as ServerContext["event"]["subscribe"]

  const context: FakeServerContext = {
    tool: {
      transform: async (callback) => {
        callback(toolEditor)
        return registration
      },
      reload: async () => {},
      list: async () => [...tools.values()],
      hook: async (name, callback) => {
        const list = toolHooks.get(name) ?? []
        list.push(callback)
        toolHooks.set(name, list)
        return registration
      },
    },
    command: {
      transform: async (callback) => {
        callback(commandEditor)
        return registration
      },
      reload: async () => {},
    },
    session: {
      hook: async (name, callback) => {
        const list = hooks.get(name) ?? []
        list.push(callback as (input: never) => Promise<void> | void)
        hooks.set(name, list)
        return {
          dispose: async () => {
            hooks.set(name, (hooks.get(name) ?? []).filter((candidate) => candidate !== callback))
          },
        }
      },
      get: (input: SessionGetInput) =>
        guard("session.get", () => {
          const session = sessions.get(input.sessionID)
          if (!session) throw new Error(`fake session not found: ${input.sessionID}`)
          return session
        }),
      context: (input: SessionContextInput) =>
        guard("session.context", () => messages.get(input.sessionID) ?? []),
      synthetic: (input: SessionSyntheticInput) =>
        guard("session.synthetic", () => {
          synthetic.push(input)
          return {} as SyntheticResult
        }),
      prompt: (input: SessionPromptInput) =>
        guard("session.prompt", () => {
          prompts.push(input)
          return {} as PromptResult
        }),
      update: (input: SessionUpdateInput) =>
        guard("session.update", () => {
          updates.push(input)
        }),
    },
    storage: {
      get: (key) => guard("storage.get", () => store.get(key)),
      set: (key, value) =>
        guard("storage.set", () => {
          store.set(key, value)
        }),
      remove: (key) =>
        guard("storage.remove", () => {
          store.delete(key)
        }),
      scan: (scanOptions: StorageScanOptions) =>
        guard("storage.scan", () => {
          const keys = [...store.keys()]
            .filter((key) => key.startsWith(scanOptions.prefix) && (!scanOptions.after || key > scanOptions.after))
            .sort()
          const page = scanOptions.limit === undefined ? keys : keys.slice(0, scanOptions.limit)
          const next = page.length < keys.length ? page[page.length - 1] : undefined
          return { entries: page.map((key) => ({ key, value: store.get(key) as StorageValue })), next }
        }),
    },
    event: { subscribe },
    rpc: {
      register: async (definition, handlers) => {
        rpcDefinitions.push(definition)
        for (const [method, handler] of Object.entries(handlers)) rpcHandlers.set(method, handler as RpcHandler)
        return {
          ...registration,
          events: {
            emit: (...args) =>
              guard("rpc.emit", () => {
                rpcEmits.push({ definition, args })
              }),
          },
        }
      },
    } as FakeServerContext["rpc"],
    plugin: { list: async () => options.plugins ?? { location: { directory: "/test" }, data: [] } },
  }

  return {
    context,
    clock,
    store,
    synthetic,
    prompts,
    updates,
    rpcDefinitions,
    rpcEmits,
    tools: () => [...tools.values()],
    commands: () => commands,
    hooks: (name) => hooks.get(name)?.length ?? 0,
    async fire(name, input) {
      for (const callback of hooks.get(name) ?? []) await callback(input as never)
    },
    async fireTool(name, input) {
      for (const callback of toolHooks.get(name) ?? []) await callback(input as never)
    },
    setSession: (sessionID, session) => void sessions.set(sessionID, session),
    setSessionTokens: (sessionID, tokens) =>
      void sessions.set(sessionID, { ...sessions.get(sessionID), id: sessionID, tokens } as SessionInfo),
    setMessages: (sessionID, list) => void messages.set(sessionID, list),
    async callRpc(method, input) {
      const handler = rpcHandlers.get(method)
      if (!handler) throw new Error(`fake rpc method not registered: ${method}`)
      return handler(input, { signal: new AbortController().signal, error: (...args: unknown[]) => new Error(String(args)) })
    },
    emit(event) {
      for (const subscriber of subscribers) void subscriber.push(event)
    },
    async deliver(event) {
      await Promise.all([...subscribers].map((subscriber) => subscriber.push(event)))
    },
    failNext(operation, error = new Error(`injected failure: ${operation}`), times = 1) {
      failOnce.set(operation, [...(failOnce.get(operation) ?? []), ...Array.from({ length: times }, () => error)])
    },
    failAlways(operation, error = new Error(`injected failure: ${operation}`)) {
      failEvery.set(operation, error)
    },
    clearFailures() {
      failOnce.clear()
      failEvery.clear()
    },
  }
}

type TuiEventType = Parameters<TuiContext["data"]["on"]>[0]
type TuiEventHandler = (event: never) => void
type TuiSessionInfo = ReturnType<TuiContext["data"]["session"]["get"]>
type TuiSlotClaim = Parameters<TuiContext["ui"]["slot"]>[0]
type ToastOptions = Parameters<TuiContext["ui"]["toast"]["show"]>[0]
type RpcCall = TuiContext["client"]["rpc"]["call"]

export type FakeTuiContext = {
  readonly client: { readonly rpc: Pick<TuiContext["client"]["rpc"], "call"> }
  readonly ui: Pick<TuiContext["ui"], "slot"> & { readonly toast: TuiContext["ui"]["toast"] }
  readonly data: {
    readonly on: TuiContext["data"]["on"]
    readonly session: Pick<TuiContext["data"]["session"], "get">
  }
  readonly storage: Pick<TuiContext["storage"], "memory">
}

export interface FakeTuiHarness {
  readonly context: FakeTuiContext
  readonly slots: TuiSlotClaim[]
  readonly disposedSlots: TuiSlotClaim[]
  readonly toasts: ToastOptions[]
  readonly rpcCalls: Array<Parameters<RpcCall>[0]>
  /** Result returned by `client.rpc.call`; defaults to rejecting. */
  setRpcCall(handler: (input: Parameters<RpcCall>[0]) => ReturnType<RpcCall>): void
  setSession(sessionID: string, session: NonNullable<TuiSessionInfo>): void
  /** Dispatches a host event to `data.on` subscribers of that type. */
  emit<Type extends TuiEventType>(type: Type, event: Parameters<Parameters<TuiContext["data"]["on"]>[1]>[0]): void
  listeners(type: TuiEventType): number
}

export function createFakeTuiContext(): FakeTuiHarness {
  const slots: TuiSlotClaim[] = []
  const disposedSlots: TuiSlotClaim[] = []
  const toasts: ToastOptions[] = []
  const rpcCalls: Array<Parameters<RpcCall>[0]> = []
  const sessions = new Map<string, NonNullable<TuiSessionInfo>>()
  const listeners = new Map<string, Set<TuiEventHandler>>()
  const memory = new Map<string, unknown>()
  let rpcHandler: (input: Parameters<RpcCall>[0]) => ReturnType<RpcCall> = () =>
    Promise.reject(new Error("fake client.rpc.call not configured"))

  const context: FakeTuiContext = {
    client: {
      rpc: {
        call: (input) => {
          rpcCalls.push(input)
          return rpcHandler(input)
        },
      },
    },
    ui: {
      slot: (claim) => {
        slots.push(claim)
        return () => void disposedSlots.push(claim)
      },
      toast: { show: (options) => void toasts.push(options) },
    },
    data: {
      on: (type, handler) => {
        const set = listeners.get(type) ?? new Set()
        set.add(handler as TuiEventHandler)
        listeners.set(type, set)
        return () => void set.delete(handler as TuiEventHandler)
      },
      session: { get: (sessionID) => sessions.get(sessionID) },
    },
    storage: {
      memory: (key, memoryOptions) => {
        const [state, setState] = createStore(memoryOptions.initial)
        const existing = memory.get(key) as readonly [typeof state, typeof setState] | undefined
        const [shared, setShared] = existing ?? ([state, setState] as const)
        memory.set(key, [shared, setShared])
        return [shared, (mutation) => setShared(produce(mutation))]
      },
    },
  }

  return {
    context,
    slots,
    disposedSlots,
    toasts,
    rpcCalls,
    setRpcCall: (handler) => void (rpcHandler = handler),
    setSession: (sessionID, session) => void sessions.set(sessionID, session),
    emit: (type, event) => {
      for (const handler of listeners.get(type) ?? []) handler(event as never)
    },
    listeners: (type) => listeners.get(type)?.size ?? 0,
  }
}
