export type Warn = (error: unknown) => void | Promise<void>

export function safeHook<Args extends unknown[]>(
  warn: Warn,
  fn: (...args: Args) => void | Promise<void>,
): (...args: Args) => Promise<void> {
  return async (...args) => {
    try {
      await fn(...args)
    } catch (error) { // no-excuse-ok: catch -- the hook is the host error boundary
      await Promise.resolve().then(() => warn(error)).catch(() => {
        // A broken warning sink cannot reject the host's hook.
      })
    }
  }
}
