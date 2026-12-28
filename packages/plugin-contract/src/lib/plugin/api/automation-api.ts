/**
 * The plugin contract's share of `lib/plugin/api/automation-api.ts`, which re-exports these.
 */
import type {
  ActionRequest,
  AppLocator,
  ElementHandle,
  GetAppStateOptions,
  Locator,
  MouseButton,
  Point,
} from "../../automation/action-schemas"
import type {
  ActionResult,
  Capabilities,
  ElementInfo,
  ElementRef,
  ExpandedElements,
  Rect,
  ResolvedApplication,
  Screenshot,
  ScreenshotOpts,
  TreeOpts,
  UiStateRevision,
  UiTreeNode,
  ZoomedRegion,
} from "../../automation/types"
import type {
  AppOcrState,
  ClickScreenTextResult,
  FindScreenTextResult,
} from "../../automation/ocr-click"

/** Desktop automation surface exposed to plugins (ADR-0020). */
export interface PluginAutomationAPI {
  // ----------------------------------------------------- read (automation:read)
  /** Report which automation primitives the host platform supports. */
  capabilities(): Promise<Capabilities>
  /** Describe the currently-focused UI element. */
  getFocus(): Promise<ElementInfo>
  /** Read the accessibility tree under `root` (whole desktop when null). */
  readTree(root?: ElementRef | null, opts?: TreeOpts): Promise<ElementInfo[]>
  /** Current cursor position in screen coordinates. */
  cursorPosition(): Promise<Point>
  /** Topmost UI element at the given screen point. */
  pickAtPoint(point: Point): Promise<ElementInfo>

  // --------------------------------------------- screenshot (automation:screenshot)
  /** Capture a desktop screenshot (full screen or a region). */
  screenshot(opts?: ScreenshotOpts): Promise<Screenshot>
  /** Ask the browser/WebView to share a display and return a PNG file. */
  captureDisplay(): Promise<File | null>

  // -------------------------------- app-session Computer Use (ADR-0020)
  /** List native apps available to the revision-bound Computer Use surface. */
  listApps(origin?: PluginComputerUseOrigin): Promise<ResolvedApplication[]>
  /** Read one app's accessibility tree and screenshot as a new revision. */
  getAppState(
    sessionId: string,
    locator: AppLocator,
    options?: GetAppStateOptions,
    origin?: PluginComputerUseOrigin
  ): Promise<UiStateRevision>
  /** Query elements from an already-read revision without taking another screenshot. */
  queryElements(
    state: Pick<UiStateRevision, "sessionId" | "lineageId" | "revision">,
    locator: Locator,
    limit?: number,
    origin?: PluginComputerUseOrigin
  ): Promise<UiTreeNode[]>
  /**
   * Crop the current revision's frame to one region, at the resolution it was
   * captured. Read-only, and gated exactly like the other capture-bearing
   * reads.
   */
  zoom(
    state: Pick<UiStateRevision, "sessionId" | "lineageId" | "revision">,
    region: Rect,
    origin?: PluginComputerUseOrigin
  ): Promise<ZoomedRegion>
  /** Expand one element from the current revision. */
  expandElement(
    handle: ElementHandle,
    continuationToken?: string | null,
    limit?: number,
    origin?: PluginComputerUseOrigin
  ): Promise<ExpandedElements>
  /**
   * Execute one revision-bound native UI action. Aborting `signal` stops an
   * action that has not been sent yet; the result says what went out.
   */
  performAction(
    request: ActionRequest,
    origin?: PluginComputerUseOrigin & { signal?: AbortSignal }
  ): Promise<ActionResult>

  /**
   * Locate on-screen text by OCR and report screen-space coordinates.
   *
   * The accessibility tree is the better instrument whenever it can see the
   * target, but it cannot see into a canvas, a game, a remote-desktop window
   * or a custom-drawn control. This is the fallback for exactly those, and it
   * is why the element-handle path alone is not sufficient coverage.
   */
  findText(
    args: {
      query?: string
      languages?: string[]
      opts?: ScreenshotOpts
      state?: AppOcrState
      signal?: AbortSignal
    },
    origin?: PluginComputerUseOrigin
  ): Promise<FindScreenTextResult>
  /**
   * Click the block of an app revision's frame that reads exactly `query`
   * (case-insensitive, whitespace-collapsed). Several such blocks need
   * `occurrence`, 1-based in reading order; a block that only contains the text
   * is never clicked. Rejects when the click did not go out or may not have.
   */
  clickText(
    args: {
      query: string
      state: AppOcrState
      occurrence?: number
      signal?: AbortSignal
      button?: MouseButton
      doubleClick?: boolean
      languages?: string[]
    },
    origin?: PluginComputerUseOrigin
  ): Promise<ClickScreenTextResult>
}

/** Chat/runtime provenance used to scope consent and remote-desktop placement. */
export interface PluginComputerUseOrigin {
  sessionId?: string
  messageId?: string
  /**
   * The placement the originating send resolved — `PluginToolContext.sandboxRuntimeRef`,
   * forwarded verbatim. A send is bound once, so this ref, not whatever the
   * session happens to be bound to when the call lands, decides where the
   * desktop runs. Omit it only for callers with no send envelope.
   */
  sandboxRuntimeRef?: string
}
