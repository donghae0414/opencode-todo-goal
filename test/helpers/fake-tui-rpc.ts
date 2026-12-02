import type { Rpc } from "@opencode/plugin"
import type { Plugin as TuiPlugin } from "@opencode/plugin/tui"
import { createFakeTuiContext } from "./fake-context.ts"
import type { FakeTuiContext, FakeTuiHarness } from "./fake-context.ts"

type RpcApi = TuiPlugin.Context["client"]["rpc"]
type RpcCallInput = Parameters<RpcApi["call"]>[0]
type RpcEvent = { readonly type: string; readonly data: unknown }
type Subscription = { readonly type: string; readonly handler: (event: RpcEvent) => Promise<void> | void }

export type FakeTuiRpcContext = Omit<FakeTuiContext, "client"> & { readonly client: { readonly rpc: RpcApi } }

export interface FakeTuiRpcHarness extends Omit<FakeTuiHarness, "context"> {
  readonly context: FakeTuiRpcContext
  /** Delivers one RPC event to every live `events.on` subscription for it and resolves once each handler is done. */
  publishRpc(definition: Rpc.PortableDefinition, name: string, data: unknown): Promise<void>
  /** Ends every live RPC event subscription, as the Promise client does when the server's event stream drops. */
  dropEventStream(): void
}

/**
 * The fake TUI with `client.rpc(definition)` working as in the host's Promise client: a method is one recorded
 * `rpc.call` whose `output` it returns, and `events.on` listens until its stop function or a dropped stream.
 */
export function createFakeTuiRpc(): FakeTuiRpcHarness {
  const harness = createFakeTuiContext()
  const subscriptions = new Set<Subscription>()
  const call = harness.context.client.rpc.call
  const client = (definition: Rpc.PortableDefinition) => ({
    ...Object.fromEntries(Object.keys(definition.methods).map((method) => [
      method,
      async (input: RpcCallInput["input"], options?: Pick<RpcCallInput, "location">) =>
        (await call({ rpcID: definition.id, method, input, location: options?.location })).output,
    ])),
    events: {
      on(name: string, handler: Subscription["handler"]) {
        const subscription = { type: `rpc.${definition.id}.${name}`, handler }
        subscriptions.add(subscription)
        return () => void subscriptions.delete(subscription)
      },
    },
  })

  return {
    ...harness,
    context: { ...harness.context, client: { rpc: Object.assign(client, { call }) as RpcApi } },
    async publishRpc(definition, name, data) {
      const type = `rpc.${definition.id}.${name}`
      for (const subscription of [...subscriptions]) {
        if (subscription.type === type) await subscription.handler({ type, data })
      }
    },
    dropEventStream: () => subscriptions.clear(),
  }
}
