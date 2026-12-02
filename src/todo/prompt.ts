// Adapted from oh-my-pi's todo prompt (MIT License).
// Copyright (c) 2025 Mario Zechner
// Copyright (c) 2025-2026 Can Bölük
// https://github.com/can1357/oh-my-pi

export const TODO_TOOL_DESCRIPTION = `**Tasks referenced by verbatim content string, NEVER an auto-generated ID — no "task-1"/"task-N" exists. Pass the content text in the task field.**

On each completion the earliest still-open task (in phase order) auto-promotes to in_progress.
Completing tasks out of phase order can move this pointer **back** to an earlier phase — expected; completed tasks are never reverted.

## Operations

| op | Required fields | Effect |
|---|---|---|
| init | list: [{phase, items: string[]}] | Initialize full list (replaces existing) |
| init | items: string[] | Flattened single-phase init |
| start | task | Mark in progress |
| done | task or phase | Mark completed |
| drop | task or phase | Mark abandoned |
| rm | task or phase (optional) | Remove task or phase; omit both to clear |
| append | phase, items: string[] | Append tasks to phase; lazily creates phase |
| view | — | Read-only: echo list |

## Anatomy
- **Task content**: 5–10 words; what, not how. Unique identifier.
- **Phase name**: short noun phrase (e.g. Foundation, Auth, Verification). Unique identifier. NEVER prefix 1., A), Phase 1:.

## Rules
- Mark tasks done immediately after finishing. Complete phases in order.
- NEVER make a todo call your turn's only tool call — batch it with the real work: init with the first reads/edits, each done/start with the next action. Solo todo turns waste a round trip.
- Blocked? append a task to the active phase, or drop.
- Keep task/phase strings stable once introduced.
- Lost the exact task text? view echoes the list — NEVER guess from memory.

## When to create a list
- Task requires 3+ distinct steps
- User explicitly requests one
- User provides a set of tasks
- New instructions arrive mid-task — capture before proceeding

<critical>
User hands you a multi-step plan — phased todo, numbered/bulleted checklist, or "N bugs/items/tasks":
- You MUST init the list with EVERY item as its own task before working.
- Enumerate all; NEVER summarize into fewer tasks, sample "the important ones", drop items, or track the rest from memory.
</critical>`;

export const TASK_MANAGEMENT_SECTION = `
<Task_Management>
## Todo Management (CRITICAL)

Use the todo tool for multi-step work. It is one op-based operation at a time: initialize a phased list, then start, complete, abandon, append, remove, or view tasks by their exact content. The earliest open task auto-promotes after each completion.

${TODO_TOOL_DESCRIPTION}

## Evidence
- File edit: inspect the changed files and diagnostics.
- Build command: require exit code 0.
- Test run: require passing output, or state the pre-existing failure.
</Task_Management>
`;

export const TODO_PROMPT_SNIPPET = "Track phased tasks with one op-based todo tool; reference tasks by their exact content.";

export const TODO_PROMPT_GUIDELINES = [
			"Use one todo operation at a time; batch it with the real work rather than making a solo todo turn.",
			"Reference tasks and phases by their exact content/name; use view when the text is uncertain.",
			"Mark work done immediately and use drop for tasks that are no longer needed.",
		];

export const TODO_PARAMS_JSON_SCHEMA = {
  "type": "object",
  "required": [
    "op"
  ],
  "properties": {
    "op": {
      "anyOf": [
        {
          "type": "string",
          "const": "init"
        },
        {
          "type": "string",
          "const": "start"
        },
        {
          "type": "string",
          "const": "done"
        },
        {
          "type": "string",
          "const": "rm"
        },
        {
          "type": "string",
          "const": "drop"
        },
        {
          "type": "string",
          "const": "append"
        },
        {
          "type": "string",
          "const": "view"
        }
      ]
    },
    "list": {
      "type": "array",
      "items": {
        "type": "object",
        "required": [
          "phase",
          "items"
        ],
        "properties": {
          "phase": {
            "type": "string",
            "description": "Phase name"
          },
          "items": {
            "type": "array",
            "items": {
              "type": "string",
              "description": "Task content"
            },
            "description": "Tasks for this phase",
            "minItems": 1
          }
        }
      },
      "description": "Phased task list for init"
    },
    "task": {
      "type": "string",
      "description": "Task content"
    },
    "phase": {
      "type": "string",
      "description": "Phase name"
    },
    "items": {
      "type": "array",
      "items": {
        "type": "string",
        "description": "Task content"
      },
      "description": "Tasks to append"
    }
  }
} as const;
