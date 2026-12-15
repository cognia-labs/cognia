/**
 * Paint screencast frames (`decodeRemoteBrowserFrame`) into a canvas — the one
 * draw path behind both streamed browser panes (`LocalChromiumPreview` and
 * `RemoteBrowserPreview`).
 *
 * Newest wins: a frame that arrives while the previous one is still decoding
 * replaces any frame already waiting, and is painted as soon as the decoder is
 * free. Dropping it instead (what the local pane did) could leave the canvas
 * on a stale picture: the screencast only sends frames on damage, so when the
 * last frame of a scroll was the one dropped, nothing came to replace it.
 *
 * The canvas keeps the bitmap's own resolution (Retina frames stay sharp) and
 * is only resized when that resolution changes — assigning `width`/`height`
 * clears and reallocates the backing store even when the value is the same.
 */

import type { RemoteBrowserFrame } from "@/lib/browser/remote-stream"

export interface FramePainter {
  paint: (frame: RemoteBrowserFrame) => void
  dispose: () => void
}

export type DecodeFrameBitmap = (jpeg: Blob) => Promise<ImageBitmap>

interface FramePainterOptions {
  /** Rechecked after decoding: the page or viewport may have changed meanwhile. */
  canPaint?: (frame: RemoteBrowserFrame) => boolean
  onPaint?: (frame: RemoteBrowserFrame) => void
  onTiming?: (frame: RemoteBrowserFrame, decodeMs: number, paintMs: number) => void
}

interface WebCodecsDecodedImage {
  displayWidth: number
  displayHeight: number
  codedWidth?: number
  codedHeight?: number
  close(): void
}

interface WebCodecsImageDecoderInstance {
  decode(): Promise<{ image: WebCodecsDecodedImage }>
  close(): void
}

interface WebCodecsImageDecoderConstructor {
  new (init: { type: string; data: Uint8Array }): WebCodecsImageDecoderInstance
  isTypeSupported?: (type: string) => Promise<boolean>
}

interface DecodedSurface {
  drawable: CanvasImageSource
  width: number
  height: number
  close(): void
}

const decodeWithBrowser: DecodeFrameBitmap = (jpeg) => createImageBitmap(jpeg)

function frameMimeType(frame: RemoteBrowserFrame): string {
  return frame.codec === "webp" ? "image/webp" : "image/jpeg"
}

/**
 * Zero-Blob WebCodecs `ImageDecoder` fast path for JPEG/WebP screencast frames.
 * Decodes directly from the `Uint8Array` view into a GPU-backed `VideoFrame`
 * without allocating a temporary `Blob`; falls back cleanly when WebCodecs is
 * absent or unsupported for the codec.
 */
async function tryDecodeWithWebCodecs(frame: RemoteBrowserFrame): Promise<DecodedSurface | null> {
  if (frame.codec !== "jpeg" && frame.codec !== "webp") return null
  const Ctor = (globalThis as { ImageDecoder?: WebCodecsImageDecoderConstructor }).ImageDecoder
  if (typeof Ctor !== "function") return null
  const mime = frameMimeType(frame)
  if (typeof Ctor.isTypeSupported === "function") {
    const supported = await Ctor.isTypeSupported(mime).catch(() => false)
    if (!supported) return null
  }
  const decoder = new Ctor({ type: mime, data: frame.jpeg })
  try {
    const { image } = await decoder.decode()
    return {
      drawable: image as unknown as CanvasImageSource,
      width: image.displayWidth || image.codedWidth || frame.width,
      height: image.displayHeight || image.codedHeight || frame.height,
      close() {
        image.close()
        decoder.close()
      },
    }
  } catch {
    decoder.close()
    return null
  }
}

export function createFramePainter(
  getCanvas: () => HTMLCanvasElement | null,
  decode?: DecodeFrameBitmap,
  { canPaint, onPaint, onTiming }: FramePainterOptions = {}
): FramePainter {
  const customDecode = decode !== undefined
  const fallbackDecode = decode ?? decodeWithBrowser
  let waiting: RemoteBrowserFrame | null = null
  let painting = false
  let disposed = false

  const pump = async () => {
    painting = true
    try {
      while (waiting && !disposed) {
        const frame = waiting
        waiting = null
        if (canPaint && !canPaint(frame)) continue
        const started = onTiming ? performance.now() : 0
        let surface: DecodedSurface | null = null
        try {
          if (!customDecode) {
            surface = await tryDecodeWithWebCodecs(frame)
          }
          if (!surface) {
            // Only copy out when backed by a SharedArrayBuffer (not a valid
            // BlobPart); ordinary ArrayBuffer views pass directly to Blob
            // without an extra per-frame allocation.
            const part: BlobPart =
              frame.jpeg.buffer instanceof ArrayBuffer
                ? (frame.jpeg as Uint8Array<ArrayBuffer>)
                : new Uint8Array(frame.jpeg)
            const bitmap = await fallbackDecode(new Blob([part], { type: frameMimeType(frame) }))
            surface = {
              drawable: bitmap,
              width: bitmap.width,
              height: bitmap.height,
              close: () => bitmap.close(),
            }
          }
          const decoded = onTiming ? performance.now() : 0
          const canvas = getCanvas()
          if (disposed || !canvas || (canPaint && !canPaint(frame))) continue
          if (canvas.width !== surface.width) canvas.width = surface.width
          if (canvas.height !== surface.height) canvas.height = surface.height
          const context = canvas.getContext("2d")
          if (!context) continue
          context.drawImage(surface.drawable, 0, 0)
          onTiming?.(frame, decoded - started, performance.now() - decoded)
          onPaint?.(frame)
        } catch {
          // A frame that fails to decode is skipped; the next one repaints.
        } finally {
          surface?.close()
        }
      }
    } finally {
      painting = false
    }
  }

  return {
    paint(frame) {
      if (disposed) return
      waiting = frame
      if (!painting) void pump()
    },
    dispose() {
      disposed = true
      waiting = null
    },
  }
}
