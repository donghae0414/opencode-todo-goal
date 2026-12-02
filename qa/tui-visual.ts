// Drives the real opencode TUI with this plugin loaded and asserts, on rendered terminal cells, that the sidebar shows
// the goal block above the todo block and that opencode's own goal indicator under the prompt shows the goal.
//   bun run qa:tui                    exits 0; writes cell text and sidebar.png, goal.png, terminal.png to .omo/evidence/tui
//   QA_TUI_DISABLE=1 bun run qa:tui   removes the plugin's TUI part; exits 1 with "todo block missing" and writes the same
//                                     files to .omo/evidence/tui/disabled
//   QA_PLUGIN_SPEC=<spec>             the plugin spec under test (default: this checkout)
import { Terminal } from "@xterm/xterm"
import { writeFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import { sessionEvent } from "./lib/e2e-events.ts"
import { QaHost, check, isRecord } from "./lib/e2e-host.ts"
import { createQaEnv, writeEvidence } from "./lib/qa-env.ts"
import { shotArgument } from "./lib/screenshot.ts"
import type { CellRect } from "./lib/screenshot.ts"

const COLS = 160
const ROWS = 48
const FULL = { left: 0, top: 0, width: COLS, height: ROWS } as const satisfies CellRect
const SCREEN_CAP_MS = 60_000
const RUN_CAP_MS = 300_000
const TODO_PROMPT = 'Use the todo tool once with these ops in order: init three phases - Plan with tasks "Read the brief" and "Sketch the layout"; Build with tasks "Add the goal rows", "Forward the goal in the feed", "Draw the goal block" and "Write the tests"; Ship with tasks "Capture the sidebar" and "Open the PR" - then done "Read the brief", done "Sketch the layout", done "Add the goal rows", start "Forward the goal in the feed". Do not do the tasks and do not change the todos again; reply with one short sentence.'
const GOAL_OBJECTIVE = "Show the active goal in the sidebar above the todo list"
const GOAL_COMMAND = `/goal ${GOAL_OBJECTIVE}`
/** The first line of the sidebar's goal block while the goal runs. */
const GOAL_TITLE = "Goal active"
const GOAL_INDICATOR = "◎ goal"
const MARKERS = { pending: "[ ]", in_progress: "[•]", completed: "[✓]", abandoned: "[×]" } as const

const tuiPartLoaded = process.env.QA_TUI_DISABLE !== "1"
const spec = process.env.QA_PLUGIN_SPEC ?? resolve(import.meta.dir, "..")
const evidence = resolve(import.meta.dir, "../.omo/evidence/tui", tuiPartLoaded ? "" : "disabled")

type Env = Awaited<ReturnType<typeof createQaEnv>>
type Phases = Awaited<ReturnType<QaHost["todo"]>>["phases"]

/** The TUI's screen: every chunk of the PTY stream goes into a headless xterm.js terminal, whose cells are read. */
class Screen {
  readonly #terminal = new Terminal({ cols: COLS, rows: ROWS, scrollback: 0 })
  // Mutable recording: the chunks parsed so far, a prefix of which reproduces any screen that was read.
  readonly #parsed: Uint8Array[] = []
  readonly #watchers = new Set<() => void>()
  #bytes = 0

  /** How many bytes of the stream the cells reflect. */
  get bytes() {
    return this.#bytes
  }

  write(chunk: Uint8Array) {
    const copy = chunk.slice()
    this.#terminal.write(copy, () => {
      this.#parsed.push(copy)
      this.#bytes += copy.length
      for (const watch of this.#watchers) watch()
    })
  }

  /** The first `bytes` bytes of the stream. */
  stream(bytes: number) {
    return Buffer.concat(this.#parsed).subarray(0, bytes)
  }

  /** The cell text of a rectangle, one string per row. The TUI paints every cell, so trailing blanks are dropped here. */
  text({ left, top, width, height }: CellRect): string[] {
    const buffer = this.#terminal.buffer.active
    return Array.from({ length: height }, (_, y) =>
      buffer.getLine(top + y)?.translateToString(false, left, left + width).trimEnd() ?? "")
  }

  /** The background of every cell in a row, one comparable number per cell. */
  backgrounds(y: number): number[] {
    const line = this.#terminal.buffer.active.getLine(y)
    return Array.from({ length: COLS }, (_, x) => {
      const cell = line?.getCell(x)
      return cell ? cell.getBgColorMode() + cell.getBgColor() : 0
    })
  }

  /**
   * Reads the screen now and after every parsed chunk, and resolves with the latest reading once `done` accepts it.
   * When the cap passes first it resolves with the latest reading there was, which may be none.
   */
  until<T>(read: () => T | undefined, done: (reading: T) => boolean = () => true): Promise<T | undefined> {
    const { promise, resolve } = Promise.withResolvers<T | undefined>()
    let latest: T | undefined
    const settle = () => {
      clearTimeout(timer)
      this.#watchers.delete(watch)
      resolve(latest)
    }
    const watch = () => {
      latest = read() ?? latest
      if (latest !== undefined && done(latest)) settle()
    }
    const timer = setTimeout(settle, SCREEN_CAP_MS)
    this.#watchers.add(watch)
    watch()
    return promise
  }
}

/** Cell rows as running text, without box edges and line wrapping. */
function plain(rows: readonly string[]): string {
  return rows.join(" ").replaceAll("┃", " ").replace(/\s+/g, " ")
}

/**
 * The regions of the session screen, found from its cells. The sidebar is a borderless pane with a background of its
 * own, so its first column is where the background run that reaches the right edge starts on most rows. The prompt
 * box is the rows starting with `┃` above its `╹▀▀▀` bottom edge, and the prompt footer is the rows under that edge.
 */
function locate(screen: Screen) {
  const starts = new Map<number, number>()
  for (let y = 0; y < ROWS; y++) {
    const row = screen.backgrounds(y)
    const start = row.findLastIndex(color => color !== row[COLS - 1]) + 1
    starts.set(start, (starts.get(start) ?? 0) + 1)
  }
  const left = [...starts].find(([, rows]) => rows > ROWS / 2)?.[0]
  if (!left) return undefined
  const pane = screen.text({ ...FULL, width: left })
  const edge = pane.findLastIndex(row => /^\s*╹▀+$/.test(row))
  if (edge === -1 || edge === ROWS - 1) return undefined
  const box = pane.findLastIndex((row, y) => y < edge && !row.trimStart().startsWith("┃")) + 1
  return {
    chat: { left: 0, top: 0, width: left, height: box },
    composer: { left: 0, top: box, width: left, height: ROWS - box },
    footer: { left: 0, top: edge + 1, width: left, height: ROWS - edge - 1 },
    sidebar: { left, top: 0, width: COLS - left, height: ROWS },
  } satisfies Record<string, CellRect>
}

/** The sidebar's block for a list: the title, the phase holding the next task to work on, and that phase's tasks. */
function todoBlock(phases: Phases): readonly string[] | undefined {
  const active = phases.find(phase => phase.tasks.some(task => task.status === "in_progress")) ??
    phases.find(phase => phase.tasks.some(task => task.status === "pending"))
  return active && ["Todo", active.name, ...active.tasks.map(task => `${MARKERS[task.status]} ${task.content}`)]
}

/**
 * What the session screen shows where the goal block, the todo block and the goal indicator belong, frozen at one
 * parsed chunk. The goal block is its title row followed by the objective, which may wrap, above the todo block.
 */
function read(screen: Screen, block: readonly string[]) {
  const regions = locate(screen)
  if (!regions) return undefined
  const sidebar = screen.text(regions.sidebar)
  const lines = sidebar.map(row => row.trim())
  const footer = screen.text(regions.footer)
  const todoAt = lines.findIndex((_, y) => block.every((line, offset) => lines[y + offset] === line))
  const goalAt = lines.indexOf(GOAL_TITLE)
  return {
    regions, sidebar, footer, chat: screen.text(regions.chat), screen: screen.text(FULL), bytes: screen.bytes,
    todo: todoAt !== -1,
    goalBlock: goalAt !== -1 && todoAt > goalAt && plain(lines.slice(goalAt + 1, todoAt)).includes(GOAL_OBJECTIVE),
    marked: lines.filter(line => Object.values(MARKERS).some(marker => line.startsWith(`${marker} `))).length,
    goal: footer.some(row => row.includes(GOAL_INDICATOR)),
  }
}

/** Types a todo prompt and a `/goal` command into the TUI, then captures the screen that shows both results. */
async function capture(env: Env) {
  // given
  if (!tuiPartLoaded) {
    // opencode 2.4.3 keeps the TUI's own plugin list in cli.json; a `-<id>` entry removes that TUI plugin.
    await writeFile(join(env.env.OPENCODE_CONFIG_DIR, "cli.json"), JSON.stringify({ plugins: ["-opencode-todo-goal.tui"] }))
  }
  await using scope = new AsyncDisposableStack()
  const host = new QaHost(env, AbortSignal.timeout(RUN_CAP_MS))
  scope.defer(() => host.close())
  const feed = await host.events()
  await host.plugin()
  const screen = new Screen()
  await using terminal = new Bun.Terminal({ cols: COLS, rows: ROWS, data: (_terminal, chunk) => screen.write(chunk) })
  env.track(Bun.spawn(["opencode", "--server", env.url], {
    cwd: env.work, env: { ...env.env, TERM: "xterm-256color", COLORTERM: "truecolor" }, terminal,
  }))
  const type = async (keys: string, shown = keys) => {
    terminal.write(keys)
    const echoed = await screen.until(() => plain(screen.text(FULL)).includes(shown) || undefined)
    check(echoed, `the TUI did not show ${JSON.stringify(shown)}`)
  }
  // The row above the prompt box's bottom edge names the agent and the model once the TUI has loaded them.
  check(await screen.until(() => screen.text(FULL).some((row, y, rows) =>
    /^\s*╹▀+$/.test(row) && rows[y - 1]?.includes(" · ")) || undefined), "the TUI did not show its prompt")

  // when
  await type(TODO_PROMPT)
  terminal.write("\r")
  const listed: unknown = (await feed.wait("rpc.opencode-todo-goal.changed")).data
  check(isRecord(listed) && typeof listed.sessionID === "string", "the todo change names no session")
  const session = { sessionID: listed.sessionID, directory: env.work }
  await host.idle(session)
  const list = await host.todo(session, "todo")
  const block = todoBlock(list.phases)
  check(block && list.phases.length === 3 && list.phases.some(phase => phase.tasks.some(task => task.status === "in_progress")),
    "the model did not init a three-phase todo list and start a task")
  const typed = feed.events.length
  // A space after the command name closes the command popup, so Enter submits the whole line.
  await type("/goal")
  await type(GOAL_COMMAND.slice("/goal".length), GOAL_COMMAND)
  terminal.write("\r")
  const goal = await feed.wait("rpc.opencode.goal.changed", { after: typed, match: sessionEvent(session.sessionID) })

  // then
  // The prompt box can give way to a dialog later in the goal's turn, so a wait that runs out keeps the last session
  // screen it could locate.
  const seen = await screen.until(() => read(screen, block), view => view.todo && view.goalBlock && view.goal)
  check(seen, "the TUI did not show a session screen with a sidebar and a prompt")
  const texts = { screen: seen.screen, sidebar: seen.sidebar, footer: seen.footer, chat: seen.chat }
  for (const [name, rows] of Object.entries(texts)) await writeEvidence(join(evidence, `${name}.txt`), `${rows.join("\n")}\n`)
  const stream = join(env.root, "stream.ansi")
  await Bun.write(stream, screen.stream(seen.bytes))
  const shots = { terminal: FULL, sidebar: seen.regions.sidebar, goal: seen.regions.composer }
  const child = env.track(Bun.spawn([
    process.execPath, join(import.meta.dir, "lib/screenshot.ts"), stream, String(COLS), String(ROWS),
    ...Object.entries(shots).map(([name, rect]) => shotArgument(join(evidence, `${name}.png`), rect)),
  ], { env: env.env, stdin: "ignore", stdout: "pipe", stderr: "inherit", timeout: SCREEN_CAP_MS }))
  const [rendered, code] = await Promise.all([new Response(child.stdout).text(), child.exited])
  check(code === 0, "the screenshot child failed")
  check(rendered === `${seen.screen.join("\n")}\n`, "the browser rendered another screen than the asserted one")
  return { seen, block, list, goal: goal.data, plugin: host.pluginSources[env.work] }
}

function show(name: string, rect: CellRect, rows: readonly string[]) {
  console.log(`${name} region: columns ${rect.left}-${rect.left + rect.width - 1}, rows ${rect.top}-${rect.top + rect.height - 1}`)
  for (const row of rows) if (row.trim()) console.log(`  | ${row}`)
}

async function run(): Promise<number> {
  const env = await createQaEnv({ pluginSpec: { package: spec, options: { backstop: false } } })
  try {
    const { seen, block, list, goal, plugin } = await capture(env)
    const cleanup = await env.stop()
    // The phase and task names are also in the typed prompt, so the chat region keeps them when the sidebar has none.
    const named = block.slice(1).map(line => line.replace(/^\[.\] /, "")).filter(name => plain(seen.chat).includes(name))
    const failures = [
      ...(seen.todo ? [] : [
        `todo block missing: the sidebar region has no "${block.join(" / ")}" block and ${seen.marked} marked task rows, ` +
          `while the chat region still shows ${named.map(name => `"${name}"`).join(", ")}`,
      ]),
      ...(seen.goalBlock ? [] : [
        `goal block missing: the sidebar region has no "${GOAL_TITLE}" row with "${GOAL_OBJECTIVE}" above the todo block`,
      ]),
      ...(seen.goal ? [] : [`goal indicator missing: the footer region has no "${GOAL_INDICATOR}"`]),
    ]
    await writeEvidence(join(evidence, "receipt.json"), `${JSON.stringify({
      tuiPart: tuiPartLoaded ? "loaded" : "removed", pass: failures.length === 0, failures,
      plugin, terminal: { cols: COLS, rows: ROWS }, regions: seen.regions,
      todoBlock: block, todo: list, goal, cleanup,
    }, null, 2)}\n`)
    show("sidebar", seen.regions.sidebar, seen.sidebar)
    show("footer", seen.regions.footer, seen.footer)
    if (seen.goalBlock) console.log(`PASS sidebar region shows the goal block above the todo block: ${GOAL_TITLE} / ${GOAL_OBJECTIVE}`)
    if (seen.todo) console.log(`PASS sidebar region shows the todo block: ${block.join(" / ")}`)
    if (seen.goal) console.log(`PASS footer region shows "${GOAL_INDICATOR}"`)
    for (const failure of failures) console.log(`FAIL ${failure}`)
    console.log(`evidence: ${evidence}`)
    console.log(`cleanup: ${JSON.stringify(cleanup)}`)
    return failures.length === 0 ? 0 : 1
  } finally {
    await env.stop()
  }
}

try {
  process.exitCode = await run()
} catch (error) { // no-excuse-ok: catch -- CLI boundary
  console.error(`FAIL ${error instanceof Error ? error.message : "unknown QA failure"}`)
  process.exitCode = 1
}
