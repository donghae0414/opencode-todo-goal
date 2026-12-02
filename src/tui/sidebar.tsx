import { TextAttributes } from "@opentui/core"
import type { RGBA } from "@opentui/core"
import { createEffect, createMemo, createSignal, For, on, onCleanup, Show } from "solid-js"
import type { TodoPhase } from "../todo/state.ts"
import type { TodoFeed } from "./feed.ts"
import { todoRows, todoRowStyle } from "./rows.ts"
import type { TodoRow, TodoTheme } from "./rows.ts"

/** The todo block of one session's sidebar: pi's widget lines, hidden while no task is actionable. */
export function TodoSidebar(props: {
  readonly feed: TodoFeed
  readonly theme: TodoTheme<RGBA>
  readonly sessionID: string
}) {
  const [phases, setPhases] = createSignal<readonly TodoPhase[]>([])
  createEffect(
    on(
      () => props.sessionID,
      (sessionID) => {
        setPhases([])
        onCleanup(props.feed.follow(sessionID, (next) => setPhases(next)))
      },
    ),
  )
  const rows = createMemo(() => todoRows(phases()))
  const fg = (row: TodoRow) => todoRowStyle(props.theme, row.role).fg
  const attributes = (row: TodoRow) =>
    todoRowStyle(props.theme, row.role).bold ? TextAttributes.BOLD : TextAttributes.NONE

  return (
    <Show when={rows()}>
      {(list) => (
        <box>
          <For each={list()}>
            {(row) => (
              <box flexDirection="row">
                <Show when={"marker" in row && row}>
                  {(task) => (
                    <text flexShrink={0} fg={fg(row)} attributes={attributes(row)}>
                      {task().marker}{" "}
                    </text>
                  )}
                </Show>
                <text flexGrow={1} wrapMode="word" fg={fg(row)} attributes={attributes(row)}>
                  {row.text}
                </text>
              </box>
            )}
          </For>
        </box>
      )}
    </Show>
  )
}
