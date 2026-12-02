import { Plugin } from "@opencode/plugin/tui"
import type { Warn } from "./hooks.ts"
import { createTodoFeed } from "./tui/feed.ts"
import { TodoSidebar } from "./tui/sidebar.tsx"

const warn: Warn = (error) => console.warn("opencode-todo-goal: tui event handler failed", error)

export default Plugin.define({
  id: "opencode-todo-goal.tui",
  setup(context) {
    const feed = createTodoFeed(context, warn)
    // opencode's indicator under the prompt reads the goal's status through the compatible RPC; the sidebar block
    // adds what that indicator leaves out, the objective and the reason a held goal stopped.
    context.ui.slot({
      append: "sidebar.content",
      render: (props) => <TodoSidebar feed={feed} theme={context.theme} sessionID={props.sessionID} />,
    })
    return feed.dispose
  },
})
