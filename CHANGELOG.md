# Changelog

## [0.2.0]

### Added

- TUI sidebar Goal block above the Todo block: the goal's status (`active`, `paused`, `blocked` or `complete`), its objective (sanitized and clipped to 200 characters) and, for a paused or blocked goal, the reason it stopped. Hidden when the session has no goal.
- README screenshots of the sidebar and of each goal status, in English and Korean.

## [0.1.0]

### Added

- `todo` tool with pi-todotools v0.2.1 ops (`init`, `start`, `done`, `drop`, `rm`, `append`, `view`), per-session state that survives restart, compaction, revert and fork, and migration of earlier `todowrite` lists.
- Task-management system prompt section for agents that have the `todo` tool.
- Goal tools `create_goal`, `update_goal` and `get_goal`, plus `/goal <objective>|pause|resume|clear`, replacing opencode's built-in goal and shown in its native goal indicator.
- Goal continuation with stop guards (8 unchanged rounds, 60 rounds without tool progress) and pausing on interrupt, failure and restart.
- Todo gate on goal completion and a stale-goal reminder.
- No-goal reminder backstop (two reminders, then a toast), which can be turned off with the `backstop` option.
- TUI todo sidebar and notice toasts.
