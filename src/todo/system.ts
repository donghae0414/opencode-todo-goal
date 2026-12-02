import type { SessionContext } from "@opencode/plugin/promise/session"
import { TASK_MANAGEMENT_SECTION, TODO_PROMPT_GUIDELINES, TODO_PROMPT_SNIPPET } from "./prompt.ts"

const taskSection = `${TASK_MANAGEMENT_SECTION}\n\n## todo\n${TODO_PROMPT_SNIPPET}\n${TODO_PROMPT_GUIDELINES.map((line) => `- ${line}`).join("\n")}`

export function addTaskSection({ tools, system }: Pick<SessionContext, "tools" | "system">): void {
  if (Object.hasOwn(tools, "todo") && !system.some((part) => part.type === "text" && part.text.includes(TASK_MANAGEMENT_SECTION)))
    system.push({ type: "text", text: taskSection })
}
