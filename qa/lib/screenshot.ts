// Renders a recorded terminal stream in xterm.js inside a browser of its own and captures cell rectangles as PNG files.
// It runs as a child process (`bun qa/lib/screenshot.ts`) started with the QA run marker, so the browser it starts is
// found by the harness's cleanup scan. Its standard output is the cell text the browser rendered, one row per line.
import { dirname, join } from "node:path"

/** A rectangle of terminal cells. */
export type CellRect = {
  readonly left: number
  readonly top: number
  readonly width: number
  readonly height: number
}

/** A recorded terminal stream and the size of the terminal it was written to. */
type Recording = { readonly stream: string; readonly cols: number; readonly rows: number }
type Shot = { readonly path: string; readonly rect: CellRect }
type Rendered = {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
  readonly rows: readonly string[]
}

class ScreenshotError extends Error {}

const FONT_SIZE = 16
const USAGE = "usage: bun qa/lib/screenshot.ts <stream file> <cols> <rows> <png path>=<left>,<top>,<width>,<height>..."

/** One capture as the argument this program reads: a PNG path and the cell rectangle captured into it. */
export function shotArgument(path: string, rect: CellRect): string {
  return `${path}=${rect.left},${rect.top},${rect.width},${rect.height}`
}

function parseShot(argument: string): Shot {
  const match = /^(.+)=(\d+),(\d+),(\d+),(\d+)$/.exec(argument)
  if (!match) throw new ScreenshotError(USAGE)
  const [, path, left, top, width, height] = match
  return { path, rect: { left: Number(left), top: Number(top), width: Number(width), height: Number(height) } }
}

/** A page that replays the stream into a terminal and resolves `window.rendered` once the browser has painted it. */
async function page({ stream, cols, rows }: Recording): Promise<string> {
  const [script, style, bytes] = await Promise.all([
    Bun.file(Bun.resolveSync("@xterm/xterm/lib/xterm.js", import.meta.dir)).text(),
    Bun.file(Bun.resolveSync("@xterm/xterm/css/xterm.css", import.meta.dir)).text(),
    Bun.file(stream).bytes(),
  ])
  const options = {
    cols, rows, scrollback: 0, cursorBlink: false,
    fontFamily: '"DejaVu Sans Mono", "Noto Sans Mono", monospace', fontSize: FONT_SIZE,
  }
  return `<!doctype html><html><head><meta charset="utf-8"><style>${style}
html, body { margin: 0; background: #000; } #terminal { display: inline-block; }</style></head>
<body><div id="terminal"></div><script>${script.replaceAll("</script", "<\\/script")}</script><script>
const term = new Terminal(${JSON.stringify(options)})
term.open(document.getElementById("terminal"))
const stream = Uint8Array.from(atob("${Buffer.from(bytes).toString("base64")}"), (char) => char.charCodeAt(0))
window.rendered = document.fonts.ready.then(() => new Promise((resolve) => {
  term.write(stream, () => {
    const painted = term.onRender(() => {
      painted.dispose()
      requestAnimationFrame(() => requestAnimationFrame(() => {
        const box = document.querySelector(".xterm-screen").getBoundingClientRect()
        const text = (y) => term.buffer.active.getLine(y)?.translateToString().trimEnd() ?? ""
        const lines = Array.from({ length: term.rows }, (_, y) => text(y))
        resolve({ x: box.x, y: box.y, width: box.width, height: box.height, rows: lines })
      }))
    })
  })
}))
</script></body></html>`
}

/** Captures every shot of the recording's final screen and returns the cell text the browser showed. */
async function screenshot(recording: Recording, shots: readonly Shot[]): Promise<readonly string[]> {
  const { cols, rows } = recording
  const file = join(dirname(recording.stream), "terminal.html")
  await Bun.write(file, await page(recording))
  // `url: false` always starts a browser of this process's own and never attaches to one that is already running.
  await using view = new Bun.WebView({
    // Wide and tall enough for any monospace cell at this font size, so every capture lies inside the viewport.
    width: cols * FONT_SIZE, height: rows * FONT_SIZE * 2,
    backend: { type: "chrome", url: false },
  })
  await view.navigate(Bun.pathToFileURL(file).href)
  const rendered = await view.evaluate<Rendered>("window.rendered")
  const cell = { width: rendered.width / cols, height: rendered.height / rows }
  for (const { path, rect } of shots) {
    // Whole pixels inside the rectangle: a cell edge can fall between two pixels, and the outer one is the neighbor's.
    const x = Math.ceil(rendered.x + rect.left * cell.width)
    const y = Math.ceil(rendered.y + rect.top * cell.height)
    const clip = {
      x, y, scale: 1,
      width: Math.floor(rendered.x + (rect.left + rect.width) * cell.width) - x,
      height: Math.floor(rendered.y + (rect.top + rect.height) * cell.height) - y,
    }
    const { data } = await view.cdp<{ readonly data: string }>("Page.captureScreenshot", { format: "png", clip })
    const png = Buffer.from(data, "base64")
    await Bun.write(path, png)
    // A PNG stores its pixel width and height as big-endian integers at bytes 16 and 20.
    console.error(`${path} ${png.readUInt32BE(16)}x${png.readUInt32BE(20)}`)
  }
  return rendered.rows
}

if (import.meta.main) {
  const [stream, cols, rows, ...shots] = process.argv.slice(2)
  const recording = { stream, cols: Number(cols), rows: Number(rows) }
  if (!recording.stream || !recording.cols || !recording.rows || shots.length === 0) throw new ScreenshotError(USAGE)
  console.log((await screenshot(recording, shots.map(parseShot))).join("\n"))
}
