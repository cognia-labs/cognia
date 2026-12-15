/**
 * Cross-platform clipboard *image* read for the Ctrl+V paste flow.
 * Shells out to the native clipboard helper, captures the image as a PNG, and
 * reports the temp path back to the caller. Mirrors the write-only sibling
 * `clipboard.ts`: the spawner (and the disk-existence check) are injected so the
 * App router can unit-test the platform selection + child lifecycle without
 * touching a real clipboard or disk.
 *
 * ## stdout-vs-file: the per-platform difference the controller must know
 *
 * There are two distinct capture mechanisms depending on the helper:
 *
 * - **win32 / darwin — the helper writes the file itself.** PowerShell's
 *   `Clipboard.GetImage().Save(...)` and AppKit's PNG encoder both
 *   produce `outPath` directly. We only need to wait for the child to exit and
 *   then confirm the file is non-empty. `child.stdout` is ignored.
 *
 * - **linux — the helper streams the PNG to stdout.** `xclip -t image/png -o` or `wl-paste --type image/png`
 *   prints raw PNG bytes to stdout and does NOT create a file. Here we pipe the
 *   child's stdout into a write stream at `outPath` ourselves, then confirm the
 *   resulting file is non-empty.
 *
 * `imageWritesToStdout(platform)` is the single source of truth for which mode a
 * platform uses, so a controller never has to special-case linux by hand.
 */
import { createWriteStream as fsCreateWriteStream, statSync, unlinkSync } from "node:fs"
import { spawn as nodeSpawn } from "node:child_process"

import type { Spawn } from "./clipboard"
export type { Spawn }

/** Default subprocess timeout (ms) for clipboard helpers (P08). */
export const CLIPBOARD_HELPER_TIMEOUT_MS = 1_500

/** Temp clipboard image files created in this session, cleaned up on exit (P08). */
const createdTempImages = new Set<string>()

/** Remove all temp clipboard image files written during this session (P08). */
export function cleanupClipboardTempFiles(unlink: (p: string) => void = unlinkSync): number {
  let removed = 0
  for (const file of createdTempImages) {
    try {
      unlink(file)
      removed += 1
    } catch {
      // Best-effort cleanup; ignore already-removed files.
    }
  }
  createdTempImages.clear()
  return removed
}

/** Pick the best advertised Linux image MIME type (`image/png` preferred, P08). */
export function selectLinuxImageMime(mimeListOutput: string): { mime: string; ext: string } | null {
  const mimes = mimeListOutput
    .split(/\r?\n/)
    .map((line) => line.trim().toLowerCase())
    .filter((line) => line.startsWith("image/"))
  if (mimes.length === 0) return null
  const preferred: Array<[string, string]> = [
    ["image/png", "png"],
    ["image/jpeg", "jpg"],
    ["image/webp", "webp"],
    ["image/gif", "gif"],
    ["image/bmp", "bmp"],
  ]
  for (const [mime, ext] of preferred) {
    if (mimes.includes(mime)) return { mime, ext }
  }
  return { mime: mimes[0], ext: "png" }
}

/** A resolved clipboard-image command: the executable plus its argv. */
export interface ClipboardImageCmd {
  cmd: string
  args: string[]
}

interface RunSpawnOptions<T> {
  spawn: Spawn
  command: ClipboardImageCmd
  stdio: ["ignore", "pipe" | "ignore", "ignore"]
  timeoutMs: number
  fallback: T
  attach?: (child: ReturnType<Spawn>, finish: (value: T) => void) => void
  onClose: (code: number | null, finish: (value: T) => void) => void
}

/** Run a clipboard helper child process bounded by an unref'd timeout. */
function runSpawnWithTimeout<T>(opts: RunSpawnOptions<T>): Promise<T> {
  return new Promise<T>((resolve) => {
    let settled = false
    let timer: ReturnType<typeof setTimeout> | null = null
    const finish = (value: T) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      resolve(value)
    }
    try {
      const child = opts.spawn(opts.command.cmd, opts.command.args, { stdio: opts.stdio })
      if (opts.timeoutMs > 0) {
        timer = setTimeout(() => {
          try {
            child.kill?.()
          } catch {
            // ignore kill error
          }
          finish(opts.fallback)
        }, opts.timeoutMs)
        ;(timer as unknown as { unref?: () => void }).unref?.()
      }
      opts.attach?.(child, finish)
      child.on("error", () => finish(opts.fallback))
      child.on("close", (code) => opts.onClose(code, finish))
    } catch {
      finish(opts.fallback)
    }
  })
}

/**
 * Whether the helper for `platform` emits the PNG on stdout (true) instead of
 * writing `outPath` itself (false). Only Linux helpers stream to stdout.
 */
export function imageWritesToStdout(platform: NodeJS.Platform): boolean {
  return platform === "linux"
}

/** Image file extensions that Windows `System.Drawing.Image.FromFile` can load directly. */
const WIN32_READABLE_IMAGE_EXT = "\\.(png|jpe?g|gif|bmp|tiff?)$"

/**
 * Pick the clipboard-image command + args for a platform, or null if
 * unsupported. The `outPath` is baked into the win32/darwin commands (they write
 * the file directly); on linux the command writes to stdout and `outPath` is
 * used by the caller for the redirect target instead.
 */
export function clipboardImageCommand(
  platform: NodeJS.Platform,
  outPath: string,
  env: NodeJS.ProcessEnv = process.env,
  linuxMime = "image/png"
): ClipboardImageCmd | null {
  if (platform === "win32") {
    // Grab either bitmap image pixels OR an image file copied from Explorer
    // (mirroring clipboardImageProbeCommand's ContainsFileDropList check) and
    // save as PNG. Nothing is written when the clipboard holds no image.
    const escapedOut = outPath.replace(/'/g, "''")
    const script =
      "Add-Type -AssemblyName System.Windows.Forms; " +
      "Add-Type -AssemblyName System.Drawing; " +
      "$c=[System.Windows.Forms.Clipboard]; " +
      "$img=$c::GetImage(); " +
      "if(-not $img -and $c::ContainsFileDropList()){ " +
      `$f=$c::GetFileDropList() | Where-Object { $_ -match '${WIN32_READABLE_IMAGE_EXT}' } | Select-Object -First 1; ` +
      "if($f -and (Test-Path -LiteralPath $f)){ $img=[System.Drawing.Image]::FromFile($f) } }; " +
      `if($img){ try { $img.Save('${escapedOut}', [System.Drawing.Imaging.ImageFormat]::Png) } finally { $img.Dispose() } }`
    return {
      cmd: "powershell",
      args: ["-NoProfile", "-NonInteractive", "-STA", "-Command", script],
    }
  }
  if (platform === "darwin") {
    // AppKit accepts native TIFF/bitmap data as well as PNG. Pass paths as
    // argv so spaces, quotes and backslashes cannot alter the helper script.
    const script = `ObjC.import('AppKit');
function run(argv) {
  const board = argv[1] ? $.NSPasteboard.pasteboardWithName(argv[1]) : $.NSPasteboard.generalPasteboard;
  const file = board.stringForType('public.file-url');
  const url = file && !file.isNil() ? $.NSURL.URLWithString(file) : null;
  const image = url && url.isFileURL ? $.NSImage.alloc.initWithContentsOfURL(url) : $.NSImage.alloc.initWithPasteboard(board);
  if (!image || image.isNil()) return;
  const bitmap = $.NSBitmapImageRep.imageRepWithData(image.TIFFRepresentation);
  const png = bitmap.representationUsingTypeProperties($.NSPNGFileType, {});
  if (!png || png.isNil() || !png.writeToFileAtomically(argv[0], true)) throw Error('Could not save clipboard image');
}`
    return { cmd: "osascript", args: ["-l", "JavaScript", "-e", script, outPath] }
  }
  if (platform === "linux") {
    if (env.WAYLAND_DISPLAY) return { cmd: "wl-paste", args: ["--no-newline", "--type", linuxMime] }
    // xclip prints raw image bytes to stdout; the caller redirects them to outPath.
    return {
      cmd: "xclip",
      args: ["-selection", "clipboard", "-t", linuxMime, "-o"],
    }
  }
  return null
}

/** A default temp image path under the OS temp dir. */
function defaultOutPath(ext = "png"): string {
  const dir = process.env.TMPDIR || process.env.TEMP || process.env.TMP || "/tmp"
  const sep = dir.endsWith("/") || dir.endsWith("\\") ? "" : "/"
  return `${dir}${sep}cognia-clip-${Date.now()}-${Math.floor(Math.random() * 1e6)}.${ext}`
}

/** Default existence + non-empty check via `fs.statSync` (size > 0). */
function defaultFileReady(path: string): boolean {
  try {
    return statSync(path).size > 0
  } catch {
    return false
  }
}

/** Options for {@link readClipboardImage}; everything is injectable for tests. */
export interface ReadClipboardImageOpts {
  /** Override the detected platform (default: `process.platform`). */
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
  /** Inject a fake `child_process.spawn` (default: node's spawn). */
  spawn?: Spawn
  /** Inject the temp output path (default: a random file in the temp dir). */
  outPath?: string
  /** Inject the existence + non-empty check (default: `fs.statSync` size > 0). */
  fileReady?: (p: string) => boolean
  /** Inject the stdout sink factory (default: `fs.createWriteStream`). */
  createWriteStream?: (p: string) => NodeJS.WritableStream
  /** Preferred MIME type on Linux (e.g. `image/jpeg`). Defaults to `image/png`. */
  mimeType?: string
  /** Subprocess deadline in ms (default {@link CLIPBOARD_HELPER_TIMEOUT_MS}, P08). */
  timeoutMs?: number
}

export function readClipboardImage(
  opts: ReadClipboardImageOpts = {}
): Promise<{ path: string } | null> {
  const platform = opts.platform ?? process.platform
  const spawn = opts.spawn ?? nodeSpawn
  const mimeType = opts.mimeType ?? "image/png"
  const ext = mimeType === "image/jpeg" ? "jpg" : mimeType === "image/webp" ? "webp" : "png"
  const ownTemp = opts.outPath === undefined
  const outPath = opts.outPath ?? defaultOutPath(ext)
  const fileReady = opts.fileReady ?? defaultFileReady
  const timeoutMs = opts.timeoutMs ?? CLIPBOARD_HELPER_TIMEOUT_MS
  const createWriteStream =
    opts.createWriteStream ??
    ((p: string) => fsCreateWriteStream(p) as unknown as NodeJS.WritableStream)

  const command = clipboardImageCommand(platform, outPath, opts.env, mimeType)
  if (!command) return Promise.resolve(null)

  const toStdout = imageWritesToStdout(platform)
  // linux: stream image bytes from stdout into outPath ourselves.
  let sink: NodeJS.WritableStream | null = null

  return runSpawnWithTimeout<{ path: string } | null>({
    spawn,
    command,
    stdio: ["ignore", toStdout ? "pipe" : "ignore", "ignore"],
    timeoutMs,
    fallback: null,
    attach: (child, finish) => {
      if (toStdout && child.stdout) {
        sink = createWriteStream(outPath)
        sink.on("error", () => finish(null))
        child.stdout.on("data", (chunk: Buffer) => sink?.write(chunk))
      }
    },
    onClose: (code, finish) => {
      if (code !== 0) {
        sink?.end()
        finish(null)
        return
      }
      // A stdout helper can exit before its image has finished flushing to disk.
      const complete = () => finish(fileReady(outPath) ? { path: outPath } : null)
      if (sink) sink.end(complete)
      else complete()
    },
  }).then((res) => {
    if (res && ownTemp) createdTempImages.add(res.path)
    return res
  })
}

// ---------------------------------------------------------------------------
// Presence probe
//
// `readClipboardImage` above answers "give me the image"; the probe answers
// "is there an image" without writing a file, so a poll loop can run it every
// couple of seconds without leaking temp PNGs. Each platform's command prints
// "1"/"0" (macOS, Windows) or the clipboard's advertised MIME list (Linux).
// ---------------------------------------------------------------------------

/** Native image UTIs the macOS pasteboard advertises. */
const MAC_IMAGE_UTI =
  /^(public\.(png|tiff|jpeg|gif|webp|heic|heif|heics|bmp|pict|avif)|com\.(compuserve\.gif|apple\.pict)|NeXT TIFF)/i

/** Extension check for clipboard *file* drops (an image path, not pixels). */
const IMAGE_FILE_EXT = /\.(png|jpe?g|gif|webp|bmp|tiff?|heic|heif|heics|svg|avif)(\?|#|$)/i

/**
 * Command that reports whether the clipboard CURRENTLY holds an image —
 * either image pixels or a file drop pointing at an image. Prints "1"/"0" on
 * macOS/Windows; on Linux it prints the advertised type list for the caller
 * to scan ({@link probeOutputHasImage}). Returns null on unsupported
 * platforms. Exported for tests.
 */
export function clipboardImageProbeCommand(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv = process.env
): ClipboardImageCmd | null {
  if (platform === "win32") {
    const script =
      "Add-Type -AssemblyName System.Windows.Forms; " +
      "$c=[System.Windows.Forms.Clipboard]; " +
      "if($c.ContainsImage()){ '1' } " +
      `elseif($c.ContainsFileDropList() -and @($c.GetFileDropList() | Where-Object { $_ -match '${WIN32_READABLE_IMAGE_EXT}' }).Count -gt 0){ '1' } ` +
      "else { '0' }"
    return {
      cmd: "powershell",
      args: ["-NoProfile", "-NonInteractive", "-STA", "-Command", script],
    }
  }
  if (platform === "darwin") {
    // Optional argv[0] = a named pasteboard (tests). Same surface as the
    // reader script, but it only inspects `types` — no decode, no file.
    const script = `ObjC.import('AppKit');
function run(argv) {
  const board = argv[0] ? $.NSPasteboard.pasteboardWithName(argv[0]) : $.NSPasteboard.generalPasteboard;
  const types = ObjC.deepUnwrap(board.types) || [];
  const imageUti = ${String(MAC_IMAGE_UTI)};
  const imageFile = ${String(IMAGE_FILE_EXT)};
  for (const t of types) {
    if (imageUti.test(String(t))) return '1';
  }
  const file = board.stringForType('public.file-url');
  if (file && !file.isNil() && imageFile.test(String(ObjC.unwrap(file)))) return '1';
  return '0';
}`
    return { cmd: "osascript", args: ["-l", "JavaScript", "-e", script] }
  }
  if (platform === "linux") {
    if (env.WAYLAND_DISPLAY) return { cmd: "wl-paste", args: ["--list-types"] }
    return { cmd: "xclip", args: ["-selection", "clipboard", "-t", "TARGETS", "-o"] }
  }
  return null
}

/**
 * Interpret a probe command's stdout: `true` when the clipboard advertises
 * image content. Linux helpers list MIME types — any `image/*` line counts;
 * Windows/macOS probes print a literal "1".
 */
export function probeOutputHasImage(platform: NodeJS.Platform, stdout: string): boolean {
  if (platform === "linux") return /^image\//im.test(stdout)
  return stdout.trim() === "1"
}

/** Options for {@link hasClipboardImage}; everything is injectable for tests. */
export interface HasClipboardImageOpts {
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
  spawn?: Spawn
  /** Subprocess deadline in ms (default {@link CLIPBOARD_HELPER_TIMEOUT_MS}, P08). */
  timeoutMs?: number
}

/**
 * Check whether the system clipboard currently holds an image. Cheap and
 * side-effect free — reads only the advertised type list, bounded by a short
 * timeout so a wedged clipboard helper can never stall the poll loop (P08).
 */
export function hasClipboardImage(opts: HasClipboardImageOpts = {}): Promise<boolean> {
  const platform = opts.platform ?? process.platform
  const spawn = opts.spawn ?? nodeSpawn
  const timeoutMs = opts.timeoutMs ?? CLIPBOARD_HELPER_TIMEOUT_MS
  const command = clipboardImageProbeCommand(platform, opts.env)
  if (!command) return Promise.resolve(false)
  let out = ""
  return runSpawnWithTimeout<boolean>({
    spawn,
    command,
    stdio: ["ignore", "pipe", "ignore"],
    timeoutMs,
    fallback: false,
    attach: (child) => {
      child.stdout?.on("data", (chunk: Buffer) => {
        out += chunk.toString("utf8")
      })
    },
    onClose: (code, finish) => {
      finish(code === 0 && probeOutputHasImage(platform, out))
    },
  })
}
