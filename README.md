**English** | [한국어](README.ko.md)

# opencode-todo-goal

A plugin for opencode 2.4.3 that gives the agent a phased `todo` tool and a goal it keeps working on until the goal is really done. A goal can't be marked complete while todo items are still open. When no goal is set, the agent gets at most two quiet reminders about unfinished items before you're told.

The todo tool behaves like pi-todotools v0.2.1. The goal rules follow senpi. Our `/goal` replaces opencode's built-in goal, and opencode's own goal indicator under the prompt shows our goal.

<img src="docs/images/sidebar.png" alt="opencode sidebar with the Goal block (Goal active and its objective) above the Todo block (active phase and its tasks)" width="404">

## Install

Add one entry to `opencode.json`. It loads both the server part and the TUI part:

```json
{
  "plugins": ["-opencode.goal", "github:donghae0414/opencode-todo-goal#v0.2.0"]
}
```

`"-opencode.goal"` turns off opencode's built-in goal so there's only one `/goal`. If the built-in goal is still on, the TUI shows a warning toast once per launch.

Two more settings are recommended:

- Add `"-opencode.sidebar.todo"` to `plugins` in `~/.config/opencode/cli.json` (the same config directory as `opencode.json`). For example:

  ```json
  {
    "plugins": ["-opencode.sidebar.todo"]
  }
  ```

  opencode's built-in todo sidebar only shows the last built-in `todowrite` list and ignores `todo`, so in sessions that used `todowrite` before it would show stale tasks.
- Keep opencode's `todo` experimental flag off (`OPENCODE_FLAGS=todo` or `experimental.todo`). With it on, the built-in `todowrite` shows up beside `todo`.

**Updating.** opencode stays on the commit it installed for a given spec. To upgrade, change the ref after `#` to the new tag or commit.

**Options.** To turn off the no-goal reminders, use the object form of the entry:

```json
{
  "plugins": [
    "-opencode.goal",
    { "package": "github:donghae0414/opencode-todo-goal#v0.2.0", "options": { "backstop": false } }
  ]
}
```

## The `todo` tool

The agent gets one native tool named `todo`. Tasks and phases are referenced by their exact text, and there are no generated IDs like `task-1`.

| op | Required fields | Effect |
|----|-----------------|--------|
| `init` | `list: [{phase, items}]` or flat `items` | Initialize the full list (replaces existing) |
| `start` | `task` | Mark a task in progress (demotes the previous one) |
| `done` | `task` or `phase` | Mark completed |
| `drop` | `task` or `phase` | Mark abandoned |
| `rm` | `task` or `phase` (optional) | Remove a task or a phase's tasks; omit both to clear all |
| `append` | `phase`, `items` | Append tasks to a phase; lazily creates the phase |
| `view` | none | Read-only echo of the list |

Each call is all or nothing. If any part fails validation, the list stays as it was and the call returns an error. When a task finishes, the earliest open task is promoted to in progress. Several `todo` calls in one assistant message are applied one after another, so the result is the same as calling them in order.

The list belongs to the session. It survives an opencode restart and compaction, a revert drops what the reverted turns did, and a fork starts with the parent's list at the fork point. If a session used the built-in `todowrite` earlier and never called `todo`, its last `todowrite` list loads as one phase named "Tasks".

Every model request whose tool list includes `todo` gets pi's task-management section in the system prompt. Agents without the tool don't get it.

The TUI sidebar shows a Todo block with the active phase and task while there's something to do, and hides it when everything is completed or abandoned. Above it, a Goal block shows the session's goal (see [Goals](#goals)).

## Goals

The agent gets three tools:

- `create_goal` sets a goal for the session. It fails while another goal is still unfinished, and only works in a top-level session.
- `update_goal` sets the status to `complete` or `blocked`. `blocked` needs a reason. Only you can pause or resume.
- `get_goal` returns the current goal.

You use `/goal`:

| Command | Effect |
|---------|--------|
| `/goal <objective>` | Set a goal and start working on it |
| `/goal pause` | Pause the goal; no new continuations start |
| `/goal resume` | Resume a paused or blocked goal |
| `/goal clear` | Remove the goal |

opencode's goal indicator and dialog under the prompt show our goal, its status and its reason. The dialog's pause, resume and clear buttons run our `goal` command.

The sidebar's Goal block shows the status, the objective and, for a paused or blocked goal, the reason it stopped. It's hidden when the session has no goal.

| Active | Paused | Blocked | Complete |
| --- | --- | --- | --- |
| <img src="docs/images/goal-active.png" alt="Goal active" width="200"> | <img src="docs/images/goal-paused.png" alt="Goal paused, with the reason Paused by the user" width="200"> | <img src="docs/images/goal-blocked.png" alt="Goal blocked, with the reason Waiting for the release key" width="200"> | <img src="docs/images/goal-complete.png" alt="Goal complete" width="200"> |

### Continuation rules

While a goal is active, each time the agent goes idle it gets a continuation prompt and keeps working. It keeps going as long as it's making progress. The goal is blocked, with the reason shown, after 8 rounds in a row where nothing changed, or after 60 rounds without real tool progress.

The goal pauses when you interrupt the turn (ESC), when the session fails, and after a server restart. Other interrupt reasons (inactivity, a superseded turn, shutdown) leave it active, and a shutdown is then caught by the restart rule. Pausing stops new continuations. A turn that was already running can still be finished by opencode's own restart recovery, which the plugin can't stop.

A connected TUI shows a toast when a goal pauses or gets blocked. A TUI that wasn't connected at the time sees the paused or blocked state and its reason in the goal indicator after it reconnects.

### Todo gate

`update_goal` with `status: "complete"` is refused while any todo is pending or in progress. When `init` or `append` leaves open tasks and there's no goal, or the goal is already complete, the todo result ends with a reminder to set a new goal.

### Reminders without a goal (backstop)

With no goal, or a complete one, a turn that ends with open todos and doesn't ask you a question gets a hidden reminder to finish them. That happens at most twice in a row; the second starts with "Second and final reminder." After that you get one warning toast instead. The count starts over when you send a message, or when a task that was open at the last reminder gets closed. A task added and finished after the reminder doesn't reset it. No reminders are sent while a goal is paused or blocked. Set the `backstop` option to `false` to turn reminders off.

## Limitations

- A server stop between a revert being staged and the plugin handling its outcome may leave the list as it was before the revert. Nothing recovers it, but the list stays editable.
- A revert or fork whose boundary is hidden by a compaction (and further forks of such forks) isn't covered yet. Its result is unspecified.
- Only normal use is supported: the plugin installed as shown above and loaded for the whole session. Uninstalling, disabling or reloading it mid-session isn't supported.
- Tool calls show in the session timeline with opencode's generic tool row style. The list itself shows in the sidebar.
- There's no desktop or web GUI panel.
- Desktop, web and headless users still get continuations and reminders, but no toasts.
- Subagents get the `todo` tool and its prompt section too.

## Development

```sh
bun install
bun test           # unit tests
bunx tsc --noEmit  # typecheck
bun run qa:e2e     # real opencode 2.4.3 end-to-end suite (needs opencode credentials)
bun run qa:tui     # TUI screenshots
```

## License

MIT. See [LICENSE](LICENSE) and [NOTICE.md](NOTICE.md) for third-party attributions.
