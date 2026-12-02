import { TextAttributes } from "@opentui/core"
import type { RGBA } from "@opentui/core"
import { createEffect, createMemo, createSignal, For, on, onCleanup, Show } from "solid-js"
import type { GoalSnapshot } from "../rpc.ts"
import type { TodoPhase } from "../todo/state.ts"
import type { TodoFeed } from "./feed.ts"
import { goalBlock, goalStatusStyle, todoRows, todoRowStyle } from "./rows.ts"
import type { TodoRow, TodoTheme } from "./rows.ts"

const attributesOf = (style: { readonly bold: boolean }) => (style.bold ? TextAttributes.BOLD : TextAttributes.NONE)

/**
 * One session's sidebar blocks: its goal with the status and objective, then pi's todo widget lines. Each block is
 * hidden while there is nothing to show in it: no goal, or no actionable task.
 */
export function TodoSidebar(props: {
  readonly feed: TodoFeed
  readonly theme: TodoTheme<RGBA>
  readonly sessionID: string
}) {
  const [phases, setPhases] = createSignal<readonly TodoPhase[]>([])
  const [goal, setGoal] = createSignal<GoalSnapshot | null>(null)
  createEffect(
    on(
      () => props.sessionID,
      (sessionID) => {
        setPhases([])
        setGoal(null)
        onCleanup(props.feed.follow(sessionID, (nextPhases, nextGoal) => {
          setPhases(nextPhases)
          setGoal(nextGoal)
        }))
      },
    ),
  )
  const block = createMemo(() => goalBlock(goal()))
  const rows = createMemo(() => todoRows(phases()))
  const title = () => todoRowStyle(props.theme, "title")
  const fg = (row: TodoRow) => todoRowStyle(props.theme, row.role).fg
  const attributes = (row: TodoRow) => attributesOf(todoRowStyle(props.theme, row.role))

  return (
    <Show when={block() || rows()}>
      <box>
        <Show when={block()}>
          {(shown) => (
            <box>
              <box flexDirection="row">
                <text flexShrink={0} fg={title().fg} attributes={attributesOf(title())}>
                  Goal{" "}
                </text>
                <text
                  flexShrink={0}
                  fg={goalStatusStyle(props.theme, shown().status).fg}
                  attributes={attributesOf(goalStatusStyle(props.theme, shown().status))}
                >
                  {shown().status}
                </text>
              </box>
              <text wrapMode="word" fg={props.theme.text.base}>
                {shown().objective}
              </text>
              <Show when={shown().reason}>
                {(reason) => (
                  <text wrapMode="word" fg={props.theme.text.muted}>
                    {reason()}
                  </text>
                )}
              </Show>
            </box>
          )}
        </Show>
        <Show when={rows()}>
          {(list) => (
            <box marginTop={block() ? 1 : 0}>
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
      </box>
    </Show>
  )
}
