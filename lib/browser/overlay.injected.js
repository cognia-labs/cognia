/*
 * cognia in-app browser — injected selection overlay.
 *
 * This file is injected verbatim into the previewed dev-server page via Tauri's
 * `WebviewBuilder::initialization_script` (see `src-tauri/src/browser/overlay.rs`,
 * which `include_str!`s this exact file — keep it dependency-free, ES5-safe,
 * and self-contained). It also runs under jsdom in `overlay.injected.test.ts`.
 *
 * Page -> Rust channel: on selection we navigate to a sentinel URL
 * `https://cognia.invalid/__cognia_select?data=<encodeURIComponent(json)>`.
 * The Rust `on_navigation` handler intercepts that host+path, parses `data`,
 * emits `browser://element-selected`, and cancels the navigation. This works
 * across WKWebView/WebView2 with no IPC injection and no capability grants
 * (a remote/external page cannot reach `__TAURI_INTERNALS__`).
 */
;(function () {
  "use strict"

  // Idempotent: initialization scripts re-run on every document load.
  if (typeof window === "undefined") return
  if (window.__cogniaOverlayInstalled) return
  window.__cogniaOverlayInstalled = true
  // Chromium supplies these feeds through Playwright; the embedded WebView
  // still needs the page hooks and sentinel batches below.
  var runtimeDiagnostics = window.__cogniaRuntimeDiagnostics === true

  var SENTINEL = "https://cognia.invalid/__cognia_select?data="
  var MAX_OUTER_HTML = 4000
  var MAX_TEXT = 200
  var HOVER_BOX_ID = "__cognia-hover-box"
  // Persistent post-selection chrome (drawn in the page — the native webview
  // floats above React and can't be clipped, so the info panel can only live
  // here, next to the element).
  var SELECT_BOX_ID = "__cognia-select-box"
  var PANEL_ID = "__cognia-info-panel"
  // Shallow-props caps (tier 1): keep the payload bounded so the enrichment
  // stays well under the sentinel-URL transport limit.
  var MAX_PROPS_KEYS = 10
  var MAX_PROP_VALUE = 80
  var MAX_PROPS_TOTAL = 500
  var MAX_STACK_DEPTH = 6
  var SOURCE_ATTR_DEPTH = 4

  var active = false
  var hoverBox = null
  // Post-selection panel state (survives the cancelled sentinel navigation).
  var selectedEls = []
  var selectedPayloads = []
  var preferredDetail = false
  var panelLabels = { details: "", collapse: "" }
  var reflowScheduled = false
  var dragStart = null
  var dragCurrent = null
  var marquee = null
  var suppressClick = false
  var SELECTION_STORAGE_KEY = "__cognia_selection_buffer"
  var SELECTION_STORAGE_VERSION = 1
  var MAX_BUFFERED_SELECTIONS = 20
  var MAX_SELECTION_STORAGE_BYTES = 200000
  var MAX_SELECTION_DRAIN_BYTES = 190000
  var SELECTION_BUFFER_TTL_MS = 120000
  var selectionBuffer = []
  var selectionGeneration = 0
  var frozen = false
  var freezeStyle = null
  var pausedAnimations = []
  var pausedVideos = []
  var queuedTimeouts = []
  var queuedFrames = []
  var freezeWatchdog = null
  var originalSetTimeout = window.setTimeout.bind(window)
  var originalSetInterval = window.setInterval.bind(window)
  var originalRequestAnimationFrame = window.requestAnimationFrame
    ? window.requestAnimationFrame.bind(window)
    : function (callback) {
        return originalSetTimeout(callback, 16)
      }

  function invokeTimerCallback(callback, args) {
    if (typeof callback === "function") callback.apply(window, args)
    else (0, eval)(String(callback))
  }

  if (!runtimeDiagnostics) {
    window.setTimeout = function (callback, delay) {
      var args = Array.prototype.slice.call(arguments, 2)
      return originalSetTimeout(function () {
        if (frozen) queuedTimeouts.push({ callback: callback, args: args })
        else invokeTimerCallback(callback, args)
      }, delay)
    }
    window.setInterval = function (callback, delay) {
      var args = Array.prototype.slice.call(arguments, 2)
      return originalSetInterval(function () {
        if (!frozen) invokeTimerCallback(callback, args)
      }, delay)
    }
    window.requestAnimationFrame = function (callback) {
      return originalRequestAnimationFrame(function (timestamp) {
        if (frozen) queuedFrames.push({ callback: callback, timestamp: timestamp })
        else callback(timestamp)
      })
    }
  }

  function isChromeNode(node) {
    return !!(node && node.closest && node.closest("[data-cognia-chrome]"))
  }

  function freezePage() {
    if (frozen) return
    frozen = true
    freezeStyle = document.createElement("style")
    freezeStyle.setAttribute("data-cognia-chrome", "freeze")
    freezeStyle.textContent =
      "*:not([data-cognia-chrome]):not([data-cognia-chrome] *)," +
      "*:not([data-cognia-chrome]):not([data-cognia-chrome] *)::before," +
      "*:not([data-cognia-chrome]):not([data-cognia-chrome] *)::after{" +
      "animation-play-state:paused!important;transition:none!important}"
    ;(document.head || document.documentElement).appendChild(freezeStyle)
    try {
      if (document.getAnimations) {
        var animations = document.getAnimations()
        for (var i = 0; i < animations.length; i++) {
          var animation = animations[i]
          if (
            animation.playState === "running" &&
            !isChromeNode(animation.effect && animation.effect.target)
          ) {
            animation.pause()
            pausedAnimations.push(animation)
          }
        }
      }
    } catch {}
    var videos = document.querySelectorAll("video")
    for (var v = 0; v < videos.length; v++) {
      if (!isChromeNode(videos[v]) && !videos[v].paused && !videos[v].ended) {
        try {
          videos[v].pause()
          pausedVideos.push(videos[v])
        } catch {}
      }
    }
    if (freezeWatchdog) window.clearTimeout(freezeWatchdog)
    freezeWatchdog = originalSetTimeout(function () {
      unfreezePage()
    }, 3000)
  }

  function replayFrozenCallback(item, isFrame) {
    if (frozen) {
      if (isFrame) queuedFrames.push(item)
      else queuedTimeouts.push(item)
      return
    }
    if (isFrame) item.callback(item.timestamp)
    else invokeTimerCallback(item.callback, item.args)
  }

  function frozenEnvelope(ok, error) {
    return JSON.stringify({ ok: ok, error: error || null, frozen: frozen })
  }

  function settleFrozenFrame() {
    return new Promise(function (resolve) {
      function fail(error) {
        resolve(frozenEnvelope(false, String(error)))
      }
      try {
        originalRequestAnimationFrame(function () {
          try {
            originalRequestAnimationFrame(function () {
              try {
                originalSetTimeout(function () {
                  resolve(frozenEnvelope(true, null))
                }, 16)
              } catch (error) {
                fail(error)
              }
            })
          } catch (error) {
            fail(error)
          }
        })
      } catch (error) {
        fail(error)
      }
    })
  }

  function unfreezePage() {
    if (!frozen) return
    frozen = false
    if (freezeWatchdog) window.clearTimeout(freezeWatchdog)
    freezeWatchdog = null
    if (freezeStyle && freezeStyle.parentNode) freezeStyle.parentNode.removeChild(freezeStyle)
    freezeStyle = null
    for (var i = 0; i < pausedAnimations.length; i++) {
      try {
        pausedAnimations[i].play()
      } catch {}
    }
    pausedAnimations = []
    for (var v = 0; v < pausedVideos.length; v++) {
      try {
        pausedVideos[v].play()
      } catch {}
    }
    pausedVideos = []
    var timeouts = queuedTimeouts.splice(0)
    var frames = queuedFrames.splice(0)
    for (var t = 0; t < timeouts.length; t++) replayFrozenCallback(timeouts[t], false)
    for (var f = 0; f < frames.length; f++) replayFrozenCallback(frames[f], true)
  }

  function truncate(value, max) {
    if (typeof value !== "string") return ""
    return value.length > max ? value.slice(0, max) + "…" : value
  }

  /**
   * A CSS selector that matches `el` and nothing else in its document: tag +
   * :nth-of-type up to the nearest ancestor with an id of its own (or <body>).
   * Returns "" for non-element nodes.
   */
  function cssSelector(el) {
    if (!el || el.nodeType !== 1) return ""
    var parts = []
    var node = el
    while (node && node.nodeType === 1 && node.tagName.toLowerCase() !== "html") {
      var tag = node.tagName.toLowerCase()
      var byId = node.id ? "#" + cssEscape(node.id) : ""
      if (byId && node.ownerDocument.querySelectorAll(byId).length < 2) {
        parts.unshift(byId)
        break
      }
      parts.unshift(isOnlyOfType(node) ? tag : tag + ":nth-of-type(" + nthOfType(node) + ")")
      node = node.parentElement
    }
    return parts.join(" > ")
  }

  function cssEscape(value) {
    if (typeof CSS !== "undefined" && CSS && typeof CSS.escape === "function") {
      return CSS.escape(value)
    }
    return String(value).replace(/[^a-zA-Z0-9_-]/g, "\\$&")
  }

  function nthOfType(node) {
    var i = 1
    var sib = node
    while ((sib = sib.previousElementSibling)) {
      if (sib.tagName === node.tagName) i++
    }
    return i
  }

  function isOnlyOfType(node) {
    if (nthOfType(node) > 1) return false
    var sib = node
    while ((sib = sib.nextElementSibling)) {
      if (sib.tagName === node.tagName) return false
    }
    return true
  }

  /** Short human-readable path: "div.card > button#submit". For the prompt. */
  function domPath(el) {
    if (!el || el.nodeType !== 1) return ""
    var parts = []
    var node = el
    var depth = 0
    while (node && node.nodeType === 1 && depth < 6) {
      var tag = node.tagName.toLowerCase()
      if (tag === "html" || tag === "body") break
      var label = tag
      if (node.id) label += "#" + node.id
      else if (node.classList && node.classList.length) label += "." + node.classList[0]
      parts.unshift(label)
      node = node.parentElement
      depth++
    }
    return parts.join(" > ")
  }

  function roundRect(rect) {
    return {
      x: Math.round(rect.left),
      y: Math.round(rect.top),
      width: Math.round(rect.width),
      height: Math.round(rect.height),
    }
  }

  function readParentLayout(el) {
    var parent = el && el.parentElement
    if (!parent || typeof window.getComputedStyle !== "function") return null
    var style = window.getComputedStyle(parent)
    if (style.display !== "flex" && style.display !== "grid") return null
    var layout = { display: style.display, selector: truncate(cssSelector(parent), 80) }
    if (style.display === "flex" && style.flexDirection) layout.flexDirection = style.flexDirection
    if (style.display === "grid" && style.gridTemplateColumns) {
      layout.gridTemplateColumns = truncate(style.gridTemplateColumns, 60)
    }
    if (style.gap && style.gap !== "normal" && style.gap !== "0px") layout.gap = style.gap
    return layout
  }

  function readContentArea() {
    var container = document.querySelector("main")
    if (!container) {
      var children = document.body ? document.body.children : []
      var widest = null
      var widestWidth = 0
      for (var i = 0; i < children.length; i++) {
        var candidate = children[i]
        if (candidate.hasAttribute("data-cognia-chrome")) continue
        var candidateRect = candidate.getBoundingClientRect()
        if (candidateRect.width > widestWidth) {
          widest = candidate
          widestWidth = candidateRect.width
        }
      }
      if (widest && widestWidth > 0 && widestWidth < window.innerWidth * 0.98) container = widest
    }
    if (!container || container.hasAttribute("data-cognia-chrome")) return null
    var rect = container.getBoundingClientRect()
    if (!rect.width) return null
    return {
      selector: truncate(cssSelector(container), 80),
      left: Math.round(rect.left),
      right: Math.round(rect.right),
      width: Math.round(rect.width),
      centerX: Math.round(rect.left + rect.width / 2),
    }
  }

  function readNearbyText(el) {
    var parent = el && el.parentElement
    if (!parent) return ""
    return truncate((parent.textContent || "").replace(/\s+/g, " ").trim(), 500)
  }

  function readComputedStyles(el) {
    if (typeof window.getComputedStyle !== "function") return null
    var style = window.getComputedStyle(el)
    var keys = [
      "display",
      "position",
      "width",
      "height",
      "margin",
      "padding",
      "gap",
      "color",
      "backgroundColor",
      "fontSize",
      "fontWeight",
    ]
    var result = {}
    for (var i = 0; i < keys.length; i++) {
      var value = style[keys[i]]
      if (value) result[keys[i]] = truncate(value, 80)
    }
    return result
  }

  /** Compose the selection payload sent to Rust. Exposed for tests. */
  function outerHtmlLimit(selectionCount) {
    if (selectionCount <= 1) return MAX_OUTER_HTML
    if (selectionCount <= 3) return 2000
    return 800
  }

  function applySelectionBudget(payload, selectionCount) {
    var limit = outerHtmlLimit(selectionCount)
    if (payload.outerHTML) payload.outerHTML = truncate(payload.outerHTML, limit)
    if (selectionCount > 1) {
      payload.detailReduced = {
        selectionCount: selectionCount,
        outerHTMLLimit: limit,
        reason: "multi-selection-budget",
      }
    } else delete payload.detailReduced
    return payload
  }

  function buildPayload(el, selectionCount) {
    var rect = el.getBoundingClientRect()
    var payload = {
      selector: cssSelector(el),
      domPath: domPath(el),
      tagName: el.tagName.toLowerCase(),
      id: el.id || null,
      classes: el.className && typeof el.className === "string" ? el.className : null,
      rect: roundRect(rect),
      outerHTML: truncate(el.outerHTML, MAX_OUTER_HTML),
      text: truncate((el.textContent || "").replace(/\s+/g, " ").trim(), MAX_TEXT),
      pageUrl: String(window.location.href),
      pageTitle: String(document.title || ""),
      viewport: { width: Math.round(window.innerWidth), height: Math.round(window.innerHeight) },
      nearbyText: readNearbyText(el),
      computedStyles: readComputedStyles(el),
      accessibility: { role: roleOf(el), name: accessibleName(el) },
      devicePixelRatio: window.devicePixelRatio || 1,
      timestamp: new Date().toISOString(),
      kind: "element",
    }
    var parentLayout = readParentLayout(el)
    if (parentLayout) payload.parentLayout = parentLayout
    var contentArea = readContentArea()
    if (contentArea) payload.contentArea = contentArea
    // Component-aware enrichment (tier 1/2). Best-effort: a broken fiber tree or
    // an exotic page must never break the core DOM selection, so this is fully
    // guarded and every field stays optional.
    try {
      var ci = componentInfo(el)
      if (ci) {
        if (ci.name) payload.componentName = ci.name
        if (ci.stack) payload.componentStack = ci.stack
        if (ci.props) payload.props = ci.props
        payload.framework = "react"
      }
      var sh = readSourceHint(el)
      if (sh) payload.sourceHint = sh
    } catch {
      // enrichment is additive — swallow and ship the DOM-only payload
    }
    return applySelectionBudget(payload, selectionCount || 1)
  }

  function buildAreaPayload(rect) {
    return {
      kind: "area",
      selector: "",
      domPath: "",
      tagName: "",
      id: null,
      classes: null,
      rect: rect,
      outerHTML: "",
      text: "",
      pageUrl: String(window.location.href),
      pageTitle: String(document.title || ""),
      viewport: { width: Math.round(window.innerWidth), height: Math.round(window.innerHeight) },
      contentArea: readContentArea() || undefined,
    }
  }

  /**
   * Page -> Rust transport. Tests override `window.__cogniaSignal`; production
   * navigates to the sentinel URL (intercepted + cancelled by Rust).
   */
  function signal(payload) {
    if (typeof window.__cogniaSignal === "function") {
      window.__cogniaSignal(payload)
      return
    }
    var json = JSON.stringify(payload)
    window.location.href = SENTINEL + encodeURIComponent(json)
  }

  function persistSelectionBuffer() {
    try {
      if (!selectionBuffer.length) {
        sessionStorage.removeItem(SELECTION_STORAGE_KEY)
        return
      }
      selectionBuffer = selectionBuffer.slice(-MAX_BUFFERED_SELECTIONS)
      var serialized = JSON.stringify({
        version: SELECTION_STORAGE_VERSION,
        savedAt: Date.now(),
        generation: selectionGeneration,
        selections: selectionBuffer,
      })
      if (serialized.length > MAX_SELECTION_STORAGE_BYTES) {
        sessionStorage.removeItem(SELECTION_STORAGE_KEY)
        return
      }
      sessionStorage.setItem(SELECTION_STORAGE_KEY, serialized)
    } catch {}
  }

  function restoreSelectionBuffer() {
    try {
      var raw = sessionStorage.getItem(SELECTION_STORAGE_KEY)
      if (!raw || raw.length > MAX_SELECTION_STORAGE_BYTES)
        throw new Error("invalid selection buffer")
      var parsed = JSON.parse(raw)
      if (
        !parsed ||
        parsed.version !== SELECTION_STORAGE_VERSION ||
        typeof parsed.savedAt !== "number" ||
        Date.now() - parsed.savedAt > SELECTION_BUFFER_TTL_MS ||
        !Array.isArray(parsed.selections) ||
        !parsed.selections.every(isSelectionPayloadShape)
      )
        throw new Error("invalid selection buffer")
      selectionBuffer = parsed.selections.slice(-MAX_BUFFERED_SELECTIONS)
      selectionGeneration =
        typeof parsed.generation === "number" && isFinite(parsed.generation)
          ? Math.max(0, Math.floor(parsed.generation))
          : 0
      if (selectionBuffer.length) {
        persistSelectionBuffer()
        originalSetTimeout(function () {
          signal({ count: selectionBuffer.length, generation: selectionGeneration })
        }, 0)
      }
    } catch {
      selectionBuffer = []
      selectionGeneration = 0
      try {
        sessionStorage.removeItem(SELECTION_STORAGE_KEY)
      } catch {}
    }
  }

  function isSelectionPayloadShape(value) {
    if (!value || typeof value !== "object" || Array.isArray(value)) return false
    var rect = value.rect
    return (
      typeof value.selector === "string" &&
      typeof value.domPath === "string" &&
      typeof value.tagName === "string" &&
      (value.id === null || typeof value.id === "string") &&
      (value.classes === null || typeof value.classes === "string") &&
      rect &&
      typeof rect.x === "number" &&
      isFinite(rect.x) &&
      typeof rect.y === "number" &&
      isFinite(rect.y) &&
      typeof rect.width === "number" &&
      isFinite(rect.width) &&
      typeof rect.height === "number" &&
      isFinite(rect.height) &&
      typeof value.outerHTML === "string" &&
      typeof value.text === "string" &&
      typeof value.pageUrl === "string" &&
      typeof value.pageTitle === "string"
    )
  }

  function drainSelection() {
    try {
      var selections = selectionBuffer.slice()
      var result = JSON.stringify({ ok: true, error: null, selections: selections })
      if (result.length > MAX_SELECTION_DRAIN_BYTES) {
        return JSON.stringify({
          ok: false,
          error: "selection drain exceeds byte limit",
          selections: [],
        })
      }
      selectionBuffer = []
      persistSelectionBuffer()
      return result
    } catch (error) {
      return JSON.stringify({ ok: false, error: String(error), selections: [] })
    }
  }

  function ensureHoverBox() {
    if (hoverBox && hoverBox.parentNode) return hoverBox
    hoverBox = document.createElement("div")
    hoverBox.id = HOVER_BOX_ID
    hoverBox.setAttribute("aria-hidden", "true")
    var s = hoverBox.style
    s.position = "fixed"
    s.zIndex = "2147483647"
    s.pointerEvents = "none"
    s.border = "2px solid #6366f1"
    s.background = "rgba(99,102,241,0.12)"
    s.borderRadius = "2px"
    s.transition = "all 60ms ease-out"
    s.display = "none"
    s.top = "0"
    s.left = "0"
    ;(document.body || document.documentElement).appendChild(hoverBox)
    return hoverBox
  }

  function moveHoverBox(el) {
    var box = ensureHoverBox()
    var r = el.getBoundingClientRect()
    box.style.display = "block"
    box.style.left = r.left + "px"
    box.style.top = r.top + "px"
    box.style.width = r.width + "px"
    box.style.height = r.height + "px"
  }

  function clearHoverBox() {
    if (hoverBox) hoverBox.style.display = "none"
  }

  function targetAt(e) {
    var el = e.target
    // Never select our own overlay chrome (hover box, selection box, info panel
    // and everything inside the panel).
    if (!el || el === hoverBox || el.id === HOVER_BOX_ID) return null
    if (el.nodeType !== 1) return null
    if (el.closest && el.closest("[data-cognia-chrome]")) return null
    return el
  }

  function onMove(e) {
    if (!active) return
    var el = targetAt(e)
    if (el) moveHoverBox(el)
  }

  function onClick(e) {
    if (!active) return
    if (suppressClick) {
      suppressClick = false
      e.preventDefault()
      e.stopPropagation()
      return
    }
    var el = targetAt(e)
    if (!el) return
    e.preventDefault()
    e.stopPropagation()
    var rangePayload = buildTextSelection()
    if (rangePayload) {
      setSelections([rangePayload.element], [rangePayload.payload])
      setSelectMode(false, true)
      signal(replaceSelectionBuffer(selectedPayloads))
      return
    }
    var els = e.shiftKey ? selectedEls.slice() : []
    var existing = els.indexOf(el)
    if (existing < 0) els.push(el)
    var payloads = []
    for (var i = 0; i < els.length; i++) payloads.push(buildPayload(els[i], els.length))
    setSelections(els, payloads)
    if (!e.shiftKey) setSelectMode(false, true)
    signal(replaceSelectionBuffer(payloads))
  }

  function rectFromPoints(a, b) {
    var left = Math.min(a.x, b.x)
    var top = Math.min(a.y, b.y)
    var right = Math.max(a.x, b.x)
    var bottom = Math.max(a.y, b.y)
    return {
      x: Math.round(left),
      y: Math.round(top),
      width: Math.round(right - left),
      height: Math.round(bottom - top),
    }
  }

  function intersects(a, b) {
    return a.left < b.x + b.width && a.right > b.x && a.top < b.y + b.height && a.bottom > b.y
  }

  function isInteractiveMarqueeTarget(el) {
    var tag = el.tagName && el.tagName.toLowerCase()
    return !!(
      tag === "button" ||
      tag === "a" ||
      tag === "input" ||
      tag === "select" ||
      tag === "textarea" ||
      tag === "summary" ||
      el.getAttribute("role") ||
      el.hasAttribute("tabindex")
    )
  }

  function marqueeTargets(rect) {
    var nodes = document.querySelectorAll("body *")
    var candidates = []
    for (var i = 0; i < nodes.length; i++) {
      if (!isChromeNode(nodes[i]) && intersects(nodes[i].getBoundingClientRect(), rect)) {
        candidates.push(nodes[i])
      }
    }
    var useful = []
    for (var c = 0; c < candidates.length; c++) {
      var candidate = candidates[c]
      var insideInteractive = false
      var parent = candidate.parentElement
      while (parent) {
        if (candidates.indexOf(parent) >= 0 && isInteractiveMarqueeTarget(parent)) {
          insideInteractive = true
          break
        }
        parent = parent.parentElement
      }
      if (insideInteractive) continue
      var containsCandidate = false
      for (var j = 0; j < candidates.length; j++) {
        if (candidate !== candidates[j] && candidate.contains(candidates[j])) {
          containsCandidate = true
          break
        }
      }
      if (isInteractiveMarqueeTarget(candidate) || !containsCandidate) useful.push(candidate)
    }
    return useful
  }

  function ensureMarquee() {
    if (marquee && marquee.parentNode) return marquee
    marquee = document.createElement("div")
    marquee.setAttribute("data-cognia-chrome", "1")
    marquee.style.position = "fixed"
    marquee.style.zIndex = "2147483645"
    marquee.style.pointerEvents = "none"
    marquee.style.border = "1px dashed #6366f1"
    marquee.style.background = "rgba(99,102,241,0.08)"
    ;(document.body || document.documentElement).appendChild(marquee)
    return marquee
  }

  function onPointerDown(e) {
    if (!active || e.button !== 0 || isChromeNode(e.target)) return
    dragStart = { x: e.clientX, y: e.clientY }
    dragCurrent = dragStart
  }

  function onPointerMove(e) {
    if (!active || !dragStart) return
    dragCurrent = { x: e.clientX, y: e.clientY }
    var rect = rectFromPoints(dragStart, dragCurrent)
    if (rect.width < 4 && rect.height < 4) return
    var box = ensureMarquee()
    box.style.left = rect.x + "px"
    box.style.top = rect.y + "px"
    box.style.width = rect.width + "px"
    box.style.height = rect.height + "px"
    e.preventDefault()
    e.stopPropagation()
  }

  function buildTextSelection() {
    var selection = window.getSelection && window.getSelection()
    if (!selection || selection.isCollapsed || !selection.rangeCount) return null
    var range = selection.getRangeAt(0)
    var text = truncate(String(selection.toString()).replace(/\s+/g, " ").trim(), 2000)
    if (!text) return null
    var node = range.commonAncestorContainer
    var el = node.nodeType === 1 ? node : node.parentElement
    if (!el || isChromeNode(el)) return null
    var payload = buildPayload(el, 1)
    payload.kind = "text"
    payload.selectedText = text
    payload.rect = roundRect(
      range.getBoundingClientRect ? range.getBoundingClientRect() : el.getBoundingClientRect()
    )
    return { element: el, payload: payload }
  }

  function onPointerUp(e) {
    if (!active || !dragStart) return
    var rect = rectFromPoints(dragStart, { x: e.clientX, y: e.clientY })
    dragStart = null
    dragCurrent = null
    if (marquee && marquee.parentNode) marquee.parentNode.removeChild(marquee)
    marquee = null
    if (rect.width < 4 && rect.height < 4) return
    suppressClick = true
    e.preventDefault()
    e.stopPropagation()
    var els = marqueeTargets(rect)
    var payloads = []
    if (els.length) {
      for (var p = 0; p < els.length; p++) payloads.push(buildPayload(els[p], els.length))
    } else payloads.push(buildAreaPayload(rect))
    setSelections(els, payloads)
    setSelectMode(false, true)
    signal(replaceSelectionBuffer(payloads))
  }

  function onKeyDown(e) {
    if (active && (e.key === "Escape" || e.keyCode === 27)) setSelectMode(false)
  }

  function setSelectMode(on, preserveSelection) {
    var next = !!on
    if (next === active) return
    active = next
    if (active) {
      // Arming a new pick supersedes any prior selection panel.
      if (!preserveSelection && selectedPayloads.length === 0) clearSelection()
      document.addEventListener("mousemove", onMove, true)
      document.addEventListener("click", onClick, true)
      document.addEventListener("keydown", onKeyDown, true)
      document.addEventListener("mousedown", onPointerDown, true)
      document.addEventListener("mousemove", onPointerMove, true)
      document.addEventListener("mouseup", onPointerUp, true)
      if (document.body) document.body.style.cursor = "crosshair"
    } else {
      document.removeEventListener("mousemove", onMove, true)
      document.removeEventListener("click", onClick, true)
      document.removeEventListener("keydown", onKeyDown, true)
      document.removeEventListener("mousedown", onPointerDown, true)
      document.removeEventListener("mousemove", onPointerMove, true)
      document.removeEventListener("mouseup", onPointerUp, true)
      if (document.body) document.body.style.cursor = ""
      clearHoverBox()
    }
  }

  function replaceSelectionBuffer(payloads) {
    selectionBuffer = payloads.slice(-MAX_BUFFERED_SELECTIONS)
    selectionGeneration++
    persistSelectionBuffer()
    return { count: selectionBuffer.length, generation: selectionGeneration }
  }

  // -----------------------------------------------------------------------
  // Component-aware enrichment (tier 1/2). Reads the DOM node's React fiber for
  // the owning component (name / stack / props) and any inspector source hint.
  // All best-effort and framework-specific — a non-React page yields nothing and
  // the payload degrades to the DOM-only fields. React 19 safe: we never touch
  // the removed `_debugSource`, only `.type` / `.memoizedProps` / `.return`.
  // -----------------------------------------------------------------------

  /** The React fiber attached to a DOM node (`__reactFiber$…`), or null. */
  function reactFiberOf(el) {
    var keys = Object.keys(el)
    for (var i = 0; i < keys.length; i++) {
      var k = keys[i]
      if (k.indexOf("__reactFiber$") === 0 || k.indexOf("__reactInternalInstance$") === 0) {
        return el[k]
      }
    }
    return null
  }

  /**
   * Resolve a fiber `type` to a component display name. Host tags (string type)
   * are not components → null; unwraps `memo` / `forwardRef` wrappers.
   */
  function displayNameOf(type) {
    if (!type) return null
    if (typeof type === "string") return null
    if (typeof type === "function") return type.displayName || type.name || null
    if (typeof type === "object") {
      if (type.displayName) return type.displayName
      if (type.render) return displayNameOf(type.render) // forwardRef
      if (type.type) return displayNameOf(type.type) // memo
    }
    return null
  }

  /**
   * Shallow, bounded snapshot of a component's props: primitives only, values
   * truncated, functions/elements skipped, nested objects flattened to a marker.
   * Returns null when nothing survives the filter.
   */
  function shallowProps(props) {
    if (!props || typeof props !== "object") return null
    var out = {}
    var count = 0
    var total = 0
    var keys = Object.keys(props)
    for (var i = 0; i < keys.length; i++) {
      if (count >= MAX_PROPS_KEYS || total >= MAX_PROPS_TOTAL) break
      var k = keys[i]
      if (k === "children") continue
      var v = props[k]
      var t = typeof v
      var s
      if (v === null) s = "null"
      else if (t === "string") s = truncate(v, MAX_PROP_VALUE)
      else if (t === "number" || t === "boolean") s = String(v)
      else if (t === "function")
        continue // event handlers etc. — pure noise
      else if (t === "object") {
        if (v.$$typeof) continue // React element / portal — skip
        s = Array.isArray(v) ? "[Array]" : "[Object]"
      } else continue // undefined / symbol
      out[k] = s
      total += k.length + s.length
      count++
    }
    return count ? out : null
  }

  /**
   * Walk up the fiber tree from a DOM node to the nearest named components,
   * returning `{ name, stack, props }` (innermost name, outermost→innermost
   * stack, owning component's shallow props). Null when the node has no fiber.
   */
  function componentInfo(el) {
    try {
      var fiber = reactFiberOf(el)
      if (!fiber) return null
      var names = []
      var ownerFiber = null
      var f = fiber
      var guard = 0
      while (f && guard < 80 && names.length < MAX_STACK_DEPTH) {
        guard++
        var t = f.type
        if (t && typeof t !== "string") {
          var name = displayNameOf(t)
          if (name) {
            if (!ownerFiber) ownerFiber = f
            if (names[names.length - 1] !== name) names.push(name)
          }
        }
        f = f.return
      }
      if (!names.length) return { name: null, stack: null, props: null }
      var stack = names.slice().reverse().join(" > ")
      return {
        name: names[0],
        stack: names.length > 1 ? stack : null,
        props: ownerFiber ? shallowProps(ownerFiber.memoizedProps) : null,
      }
    } catch {
      return null
    }
  }

  /**
   * Read a react-dev-inspector-style source hint off the node (or a near
   * ancestor — the JSX host element the plugin annotated may be a parent).
   * Real DOM attributes, so this survives React 19's `_debugSource` removal.
   */
  function readSourceHint(el) {
    var node = el
    var depth = 0
    while (node && node.nodeType === 1 && depth < SOURCE_ATTR_DEPTH) {
      if (node.getAttribute) {
        var p = node.getAttribute("data-inspector-relative-path")
        var l = node.getAttribute("data-inspector-line")
        if (p && l) {
          var line = parseInt(l, 10)
          if (!isNaN(line)) {
            var col = parseInt(node.getAttribute("data-inspector-column"), 10)
            var hint = { path: truncate(p, 300), line: line }
            if (!isNaN(col)) hint.column = col
            return hint
          }
        }
      }
      node = node.parentElement
      depth++
    }
    return null
  }

  // -----------------------------------------------------------------------
  // In-page info panel. After a pick we keep a selection outline plus a small
  // panel (basic identity → expandable detail) anchored to the element. Toggle
  // labels arrive from React via `__cogniaSetPanelLabels` (the injected script
  // can't reach next-intl); the chevron alone is the pre-label fallback.
  // -----------------------------------------------------------------------

  function toggleText(expanded) {
    var word = expanded ? panelLabels.collapse : panelLabels.details
    var chev = expanded ? "▴" : "▾"
    return word ? word + " " + chev : chev
  }

  function createSelectBox(index) {
    var box = document.createElement("div")
    if (index === 0) box.id = SELECT_BOX_ID
    box.setAttribute("data-cognia-select-box", String(index))
    box.setAttribute("aria-hidden", "true")
    box.setAttribute("data-cognia-chrome", "1")
    var s = box.style
    s.position = "fixed"
    s.zIndex = "2147483646"
    s.pointerEvents = "none"
    s.border = "2px solid #6366f1"
    s.background = "rgba(99,102,241,0.10)"
    s.borderRadius = "2px"
    s.top = "0"
    s.left = "0"
    ;(document.body || document.documentElement).appendChild(box)
    return box
  }

  function onToggleDetail(e) {
    e.preventDefault()
    e.stopPropagation()
    preferredDetail = !preferredDetail
    renderSelectionPanel()
  }

  function detailLine(label, value) {
    var line = document.createElement("div")
    line.style.whiteSpace = "pre-wrap"
    line.style.wordBreak = "break-word"
    var k = document.createElement("span")
    k.style.color = "#9ca3af"
    k.textContent = label + ": "
    line.appendChild(k)
    line.appendChild(document.createTextNode(value))
    return line
  }

  function buildDetailDom(payload) {
    var box = document.createElement("div")
    box.style.marginTop = "5px"
    box.style.paddingTop = "5px"
    box.style.borderTop = "1px solid rgba(255,255,255,0.12)"
    box.style.fontFamily = "ui-monospace, monospace"
    box.style.fontSize = "11px"
    if (payload.selector) box.appendChild(detailLine("selector", payload.selector))
    if (payload.componentStack) box.appendChild(detailLine("stack", payload.componentStack))
    if (payload.sourceHint) {
      var sh = payload.sourceHint
      var loc = sh.path + ":" + sh.line + (sh.column != null ? ":" + sh.column : "")
      box.appendChild(detailLine("source", loc))
    }
    if (payload.props) {
      var pairs = []
      for (var k in payload.props) {
        if (Object.prototype.hasOwnProperty.call(payload.props, k)) {
          pairs.push(k + "=" + payload.props[k])
        }
      }
      if (pairs.length) box.appendChild(detailLine("props", pairs.join("  ")))
    }
    if (payload.text) box.appendChild(detailLine("text", payload.text))
    return box
  }

  function removeSelectionAt(index) {
    selectedEls.splice(index, 1)
    selectedPayloads.splice(index, 1)
    signal(replaceSelectionBuffer(selectedPayloads))
    if (!selectedPayloads.length) clearSelection()
    else renderSelectionPanel()
  }

  function buildPanelDom(payloads) {
    var panel = document.createElement("div")
    panel.id = PANEL_ID
    panel.setAttribute("aria-hidden", "true")
    panel.setAttribute("data-cognia-chrome", "1")
    var ps = panel.style
    ps.position = "fixed"
    ps.zIndex = "2147483647"
    ps.pointerEvents = "auto"
    ps.maxWidth = "360px"
    ps.font = "12px ui-sans-serif, system-ui, sans-serif"
    ps.lineHeight = "1.5"
    ps.color = "#e5e7eb"
    ps.background = "#1e1e2e"
    ps.border = "1px solid #6366f1"
    ps.borderRadius = "6px"
    ps.boxShadow = "0 4px 16px rgba(0,0,0,0.35)"
    ps.padding = "5px 8px"
    ps.top = "0"
    ps.left = "0"

    for (var i = 0; i < payloads.length; i++) {
      var payload = payloads[i]
      var row = document.createElement("div")
      row.style.display = "flex"
      row.style.alignItems = "center"
      row.style.gap = "6px"
      row.style.whiteSpace = "nowrap"
      var tag = document.createElement("span")
      tag.textContent = payload.kind === "area" ? "area" : payload.tagName
      tag.style.fontFamily = "ui-monospace, monospace"
      tag.style.fontSize = "10px"
      tag.style.padding = "1px 5px"
      tag.style.borderRadius = "4px"
      tag.style.background = "rgba(99,102,241,0.25)"
      row.appendChild(tag)
      var ident = document.createElement("span")
      ident.style.fontWeight = "600"
      ident.textContent = payload.componentName
        ? "<" + payload.componentName + ">"
        : payload.domPath ||
          payload.selector ||
          (payload.kind === "area" ? "selected region" : payload.tagName)
      row.appendChild(ident)
      var size = document.createElement("span")
      size.style.color = "#9ca3af"
      size.textContent = payload.rect.width + "×" + payload.rect.height
      row.appendChild(size)
      var remove = document.createElement("button")
      remove.type = "button"
      remove.setAttribute("data-cognia-remove", String(i))
      remove.textContent = "×"
      remove.style.marginLeft = "auto"
      remove.style.cursor = "pointer"
      remove.style.border = "0"
      remove.style.color = "#c7d2fe"
      remove.style.background = "transparent"
      ;(function (selectionIndex) {
        remove.addEventListener(
          "click",
          function (event) {
            event.preventDefault()
            event.stopPropagation()
            removeSelectionAt(selectionIndex)
          },
          true
        )
      })(i)
      row.appendChild(remove)
      panel.appendChild(row)
      if (preferredDetail) panel.appendChild(buildDetailDom(payload))
    }

    var toggle = document.createElement("button")
    toggle.type = "button"
    toggle.setAttribute("data-cognia-toggle", "1")
    toggle.textContent = toggleText(preferredDetail)
    var tstyle = toggle.style
    tstyle.marginTop = "4px"
    tstyle.cursor = "pointer"
    tstyle.border = "0"
    tstyle.borderRadius = "4px"
    tstyle.padding = "1px 6px"
    tstyle.font = "inherit"
    tstyle.color = "#c7d2fe"
    tstyle.background = "rgba(99,102,241,0.18)"
    toggle.addEventListener("click", onToggleDetail, true)
    panel.appendChild(toggle)
    return panel
  }

  /** Position the selection box + panel against the live element rect. */
  function positionSelection() {
    if (!selectedPayloads.length) return
    var oldBoxes = document.querySelectorAll("[data-cognia-select-box]")
    for (var b = 0; b < oldBoxes.length; b++)
      if (oldBoxes[b].parentNode) oldBoxes[b].parentNode.removeChild(oldBoxes[b])
    for (var i = 0; i < selectedPayloads.length; i++) {
      var item = selectedPayloads[i]
      var itemRect =
        selectedEls[i] && document.contains(selectedEls[i])
          ? selectedEls[i].getBoundingClientRect()
          : {
              left: item.rect.x,
              top: item.rect.y,
              right: item.rect.x + item.rect.width,
              bottom: item.rect.y + item.rect.height,
              width: item.rect.width,
              height: item.rect.height,
            }
      var itemBox = createSelectBox(i)
      itemBox.style.display = "block"
      itemBox.style.left = itemRect.left + "px"
      itemBox.style.top = itemRect.top + "px"
      itemBox.style.width = itemRect.width + "px"
      itemBox.style.height = itemRect.height + "px"
    }

    var panel = document.getElementById(PANEL_ID)
    if (!panel) return
    var first = selectedPayloads[0]
    var r =
      selectedEls[0] && document.contains(selectedEls[0])
        ? selectedEls[0].getBoundingClientRect()
        : {
            left: first.rect.x,
            top: first.rect.y,
            right: first.rect.x + first.rect.width,
            bottom: first.rect.y + first.rect.height,
          }
    var vw = window.innerWidth || 1024
    var vh = window.innerHeight || 768
    var pw = panel.offsetWidth || 0
    var ph = panel.offsetHeight || 0
    var GAP = 6
    var top = r.top - ph - GAP
    if (top < 4) top = r.bottom + GAP // flip below when clipped at the top edge
    if (top + ph > vh - 4) top = Math.max(4, vh - ph - 4)
    var left = r.left
    if (left + pw > vw - 4) left = Math.max(4, vw - pw - 4)
    if (left < 4) left = 4
    panel.style.top = top + "px"
    panel.style.left = left + "px"
  }

  /** (Re)build the panel from the stored payload + detail preference. */
  function renderSelectionPanel() {
    if (!selectedPayloads.length) return
    var existing = document.getElementById(PANEL_ID)
    if (existing && existing.parentNode) existing.parentNode.removeChild(existing)
    var panel = buildPanelDom(selectedPayloads)
    ;(document.body || document.documentElement).appendChild(panel)
    positionSelection()
  }

  function onSelectionReflow() {
    if (reflowScheduled) return
    reflowScheduled = true
    var run = function () {
      reflowScheduled = false
      if (!selectedPayloads.length) return
      for (var i = selectedEls.length - 1; i >= 0; i--) {
        if (selectedEls[i] && !document.contains(selectedEls[i])) {
          selectedEls.splice(i, 1)
          selectedPayloads.splice(i, 1)
        }
      }
      if (!selectedPayloads.length) {
        clearSelection()
        return
      }
      positionSelection()
    }
    if (typeof requestAnimationFrame === "function") requestAnimationFrame(run)
    else setTimeout(run, 16)
  }

  /** Show the selection outline + info panel for a freshly picked element. */
  function showSelection(el, payload) {
    setSelections([el], [payload])
  }

  function setSelections(els, payloads) {
    clearSelection()
    selectedEls = els.slice()
    selectedPayloads = payloads.slice()
    renderSelectionPanel()
    document.addEventListener("scroll", onSelectionReflow, true)
    window.addEventListener("resize", onSelectionReflow, true)
  }

  /** Tear down the selection outline + info panel and its follow listeners. */
  function clearSelection() {
    selectedEls = []
    selectedPayloads = []
    var panel = document.getElementById(PANEL_ID)
    if (panel && panel.parentNode) panel.parentNode.removeChild(panel)
    var boxes = document.querySelectorAll("[data-cognia-select-box]")
    for (var i = 0; i < boxes.length; i++)
      if (boxes[i].parentNode) boxes[i].parentNode.removeChild(boxes[i])
    document.removeEventListener("scroll", onSelectionReflow, true)
    window.removeEventListener("resize", onSelectionReflow, true)
  }

  /** React → page: localized toggle labels (`{details, collapse}` JSON/object). */
  function setPanelLabels(json) {
    try {
      var obj = typeof json === "string" ? JSON.parse(json) : json
      if (obj && typeof obj === "object") {
        if (typeof obj.details === "string") panelLabels.details = obj.details
        if (typeof obj.collapse === "string") panelLabels.collapse = obj.collapse
      }
      if (selectedPayloads.length) renderSelectionPanel() // re-label an open panel live
    } catch {
      // ignore malformed labels
    }
  }

  // -----------------------------------------------------------------------
  // Agent browser loop (Phase 1): snapshot, act-by-ref, console + network.
  // Rust pulls these via `webview.eval_with_callback` (JSON string returns).
  // Every entry point wraps its body in try/catch and returns an error-as-value
  // because eval_with_callback swallows exceptions on Windows.
  // -----------------------------------------------------------------------

  var refMap = {}
  // A ref handed out in one document must not name an element of the next one.
  // The runtime service scopes refs to page and generation itself.
  var refSeq = runtimeDiagnostics ? 0 : Math.floor(Math.random() * 1e6) * 1e3
  var generation = 0
  var automationCore = window.__cogniaAutomationCore || null

  var INTERACTIVE = {
    button: "button",
    a: "link",
    input: "textbox",
    select: "combobox",
    textarea: "textbox",
    summary: "button",
  }

  function roleOf(el) {
    if (automationCore) return automationCore.implicitRole(el) || ""
    var explicit = el.getAttribute && el.getAttribute("role")
    if (explicit) return explicit
    var tag = el.tagName.toLowerCase()
    if (tag === "input") {
      var t = (el.getAttribute("type") || "text").toLowerCase()
      if (t === "checkbox") return "checkbox"
      if (t === "radio") return "radio"
      if (t === "button" || t === "submit") return "button"
      if (t === "hidden") return ""
      return "textbox"
    }
    return INTERACTIVE[tag] || ""
  }

  function accessibleName(el) {
    if (automationCore) return truncate(automationCore.accessibleName(el), MAX_TEXT)
    var label = el.getAttribute && el.getAttribute("aria-label")
    if (label) return truncate(label, MAX_TEXT)
    if (el.tagName.toLowerCase() === "input") {
      var ph = el.getAttribute("placeholder")
      if (ph) return truncate(ph, MAX_TEXT)
    }
    return truncate((el.textContent || "").replace(/\s+/g, " ").trim(), MAX_TEXT)
  }

  function isVisible(el) {
    // jsdom reports 0x0 for every rect, so we cannot filter on size. Exclude
    // only elements explicitly hidden via attribute or computed style.
    if (el.hasAttribute && el.hasAttribute("hidden")) return false
    var st = typeof getComputedStyle === "function" ? getComputedStyle(el) : null
    if (st && (st.display === "none" || st.visibility === "hidden")) return false
    return true
  }

  /** `isVisible` for the element and everything it sits in. */
  function isShown(el) {
    if (automationCore) return automationCore.isVisible(el)
    for (var node = el; node && node.nodeType === 1; node = node.parentElement) {
      if (!isVisible(node)) return false
    }
    return true
  }

  function isDisabled(el) {
    if (automationCore) return automationCore.isDisabled(el)
    return !!(el.disabled || el.closest("[aria-disabled='true'], fieldset:disabled"))
  }

  function isRichText(el) {
    return !!el.isContentEditable || el.getAttribute("contenteditable") === "true"
  }

  // Inputs that hold no text of their own.
  var TEXTLESS_INPUT = /^(button|checkbox|file|image|radio|reset|submit)$/

  function takesText(el) {
    if (automationCore ? !automationCore.isEditable(el) : isDisabled(el) || el.readOnly)
      return false
    var tag = el.tagName.toLowerCase()
    if (tag === "input") return !TEXTLESS_INPUT.test(el.type)
    return tag === "textarea" || isRichText(el)
  }

  function takesPointer(el) {
    if (!automationCore || automationCore.receivesEvents(el)) return true
    // A styled checkbox is covered by the label that operates it.
    var labels = el.labels || []
    for (var i = 0; i < labels.length; i++) {
      if (automationCore.receivesEvents(labels[i])) return true
    }
    return false
  }

  /** Why a person could not do `action` to `el` right now, or null. */
  function actionProblem(el, action) {
    if (!el.isConnected) return "The element is no longer on the page. Take a new snapshot."
    if (action === "scroll_by") return null
    if (action === "key") return isDisabled(el) ? "The element is disabled." : null
    if (!isShown(el)) return "The element is not visible."
    if (action !== "hover" && action !== "focus" && isDisabled(el))
      return "The element is disabled."
    var isSelect = el.tagName.toLowerCase() === "select"
    if ((action === "type" || (action === "fill" && !isSelect)) && !takesText(el))
      return "The element does not take text."
    if (action === "select" && !isSelect) return "The element is not a dropdown list."
    if (
      (action === "click" || action === "double_click" || action === "hover") &&
      !takesPointer(el)
    )
      return "Another element covers this one."
    return null
  }

  var NO_TEXT = "No text was given. An empty text clears the field."

  function refused(error) {
    return { ok: false, error: error, generation: generation }
  }

  function nextRef(el) {
    var ref = "e" + ++refSeq
    refMap[ref] = el
    return ref
  }

  /** The current ref of `el`, minting one when the last snapshot left it out. */
  function mintRef(el) {
    var existing = el.getAttribute("data-cognia-ref")
    if (existing && refMap[existing] === el) return existing
    var ref = nextRef(el)
    el.setAttribute("data-cognia-ref", ref)
    return ref
  }

  function tristate(v) {
    return v === true ? true : v === false ? false : null
  }

  // Bounds for the recursive scan so a pathological page (deeply nested frames,
  // huge DOM) can't produce an unbounded snapshot.
  var MAX_SNAPSHOT_NODES = 2000
  var MAX_FRAME_DEPTH = 8

  // Block-level tags whose direct text is worth surfacing when the caller opts
  // into `includeText` (non-interactive content the agent may need to read).
  var TEXT_TAGS = {
    h1: 1,
    h2: 1,
    h3: 1,
    h4: 1,
    h5: 1,
    h6: 1,
    p: 1,
    li: 1,
    td: 1,
    th: 1,
    label: 1,
    legend: 1,
    figcaption: 1,
    caption: 1,
    dt: 1,
    dd: 1,
    blockquote: 1,
  }

  /** Direct (non-descendant) text of an element, whitespace-collapsed. */
  function directText(el) {
    if (automationCore) return automationCore.directText(el)
    var s = ""
    var kids = el.childNodes
    for (var i = 0; i < kids.length; i++) {
      if (kids[i].nodeType === 3) s += kids[i].nodeValue
    }
    return s.replace(/\s+/g, " ").trim()
  }

  function textRole(tag) {
    return /^h[1-6]$/.test(tag) ? "heading" : "text"
  }

  var LANDMARK_TAGS = {
    main: 1,
    nav: 1,
    header: 1,
    footer: 1,
    aside: 1,
    section: 1,
    article: 1,
    form: 1,
    dialog: 1,
    table: 1,
    ul: 1,
    ol: 1,
  }
  var LANDMARK_ROLES = {
    main: 1,
    navigation: 1,
    banner: 1,
    contentinfo: 1,
    complementary: 1,
    region: 1,
    form: 1,
    dialog: 1,
    alertdialog: 1,
    table: 1,
    list: 1,
    menu: 1,
    menubar: 1,
    tablist: 1,
    tabpanel: 1,
    toolbar: 1,
    tree: 1,
  }

  function structuralDepth(el) {
    var depth = 0
    var cur = el && el.parentElement
    while (cur && depth < 8) {
      var tag = cur.tagName ? cur.tagName.toLowerCase() : ""
      var role = cur.getAttribute ? (cur.getAttribute("role") || "").toLowerCase() : ""
      if (LANDMARK_TAGS[tag] || (role && LANDMARK_ROLES[role])) depth++
      cur = cur.parentElement
    }
    return depth
  }

  function snapshotNode(el, ref, role, nameOverride, rectOverride) {
    var rect = rectOverride || roundRect(el.getBoundingClientRect())
    var depth = structuralDepth(el)
    var node = {
      ref: ref,
      role: role != null ? role : roleOf(el),
      name: nameOverride != null ? truncate(nameOverride, MAX_TEXT) : accessibleName(el),
      tag: el.tagName.toLowerCase(),
      rect: rect,
      // A credential field's value never leaves the page (ADR-0201): the node
      // stays so the agent can see the form, but its value is withheld and the
      // node is flagged — acting on it is refused (`agentSecretRefusal`).
      value: isAgentSecretField(el)
        ? null
        : typeof el.value === "string"
          ? truncate(el.value, MAX_TEXT)
          : null,
      state: {
        disabled: !!el.disabled,
        checked: el.type === "checkbox" || el.type === "radio" ? !!el.checked : null,
        expanded:
          el.getAttribute && el.getAttribute("aria-expanded") != null
            ? tristate(el.getAttribute("aria-expanded") === "true")
            : null,
      },
    }
    if (depth > 0) node.depth = depth
    return node
  }

  function pushSnap(el, role, nameOverride, ctx) {
    var rawRect = el.getBoundingClientRect()
    var rect = roundRect(rawRect)
    if (ctx.viewportOnly && ctx.vw > 0 && ctx.vh > 0 && (rawRect.width > 0 || rawRect.height > 0)) {
      if (
        rawRect.bottom < 0 ||
        rawRect.top > ctx.vh ||
        rawRect.right < 0 ||
        rawRect.left > ctx.vw
      ) {
        ctx.clippedTotal++
        if (rawRect.bottom < 0) ctx.clippedAbove++
        else if (rawRect.top > ctx.vh) ctx.clippedBelow++
        return
      }
    }
    // An exact fit is complete. Count overflow only after finding another
    // eligible node, including in the last shadow tree or frame.
    if (ctx.nodes.length >= MAX_SNAPSHOT_NODES) {
      ctx.truncated = true
      return
    }
    var ref = nextRef(el)
    var node = snapshotNode(el, ref, role, nameOverride, rect)
    if (isAgentSecretField(el)) node.secret = true
    if (ctx.frame) node.frame = true
    ctx.nodes.push(node)
    // Defer attribute mutation until after all layout reads complete so
    // `getBoundingClientRect` / `getComputedStyle` never interleave with writes.
    ctx.pendingAttrs.push({ el: el, ref: ref })
  }

  /**
   * Flat-scan a root (Document/ShadowRoot) for interactive (and, when opted in,
   * salient text) nodes, then descend into shadow roots and same-origin iframes
   * — neither of which `querySelectorAll` crosses. Cross-origin frames throw on
   * `contentDocument` access and are skipped. Nodes carry `frame: true` when
   * they originate inside an iframe (their rect is frame-relative — act by ref,
   * not by coordinate).
   */
  function scanRoot(root, ctx) {
    if (ctx.depth > MAX_FRAME_DEPTH) return
    var all
    try {
      all = root.querySelectorAll("*")
    } catch {
      return
    }
    for (var i = 0; i < all.length; i++) {
      if (ctx.truncated) return
      var el = all[i]
      if (el.id === HOVER_BOX_ID || el.id === SELECT_BOX_ID || el.id === PANEL_ID) continue
      if (el.getAttribute && el.getAttribute("data-cognia-chrome")) continue
      var role = roleOf(el)
      if (role && isVisible(el)) {
        pushSnap(el, role, null, ctx)
      } else if (ctx.includeText && !role && isVisible(el)) {
        var tag = el.tagName.toLowerCase()
        if (TEXT_TAGS[tag]) {
          var txt = directText(el)
          if (txt) pushSnap(el, textRole(tag), txt, ctx)
        }
      }
      if (el.shadowRoot) {
        ctx.depth++
        scanRoot(el.shadowRoot, ctx)
        ctx.depth--
      }
      if (!ctx.skipSameOriginIframes && (el.tagName === "IFRAME" || el.tagName === "FRAME")) {
        var doc = null
        try {
          doc = el.contentDocument
        } catch {
          doc = null
        }
        if (doc) {
          var wasFrame = ctx.frame
          ctx.frame = true
          ctx.depth++
          scanRoot(doc, ctx)
          ctx.depth--
          ctx.frame = wasFrame
        }
      }
    }
  }

  function buildSnapshot(opts) {
    refMap = {}
    generation++
    var ctx = {
      nodes: [],
      pendingAttrs: [],
      includeText: !!(opts && opts.includeText),
      viewportOnly: !!(opts && opts.viewportOnly),
      vw: window.innerWidth || 0,
      vh: window.innerHeight || 0,
      clippedAbove: 0,
      clippedBelow: 0,
      clippedTotal: 0,
      skipSameOriginIframes:
        opts && typeof opts.skipSameOriginIframes === "boolean"
          ? opts.skipSameOriginIframes
          : runtimeDiagnostics,
      depth: 0,
      frame: false,
    }
    scanRoot(document, ctx)
    for (var i = 0; i < ctx.pendingAttrs.length; i++) {
      try {
        ctx.pendingAttrs[i].el.setAttribute("data-cognia-ref", ctx.pendingAttrs[i].ref)
      } catch {
        // Ignore exotic/detached elements during deferred ref stamping.
      }
    }
    var snapshot = {
      generation: generation,
      url: String(window.location.href),
      title: String(document.title || ""),
      nodes: ctx.nodes,
    }
    if (ctx.truncated) snapshot.truncated = true
    if (ctx.clippedTotal > 0) {
      snapshot.clipped = {
        above: ctx.clippedAbove,
        below: ctx.clippedBelow,
        total: ctx.clippedTotal,
      }
    }
    return snapshot
  }

  var SOM_ROOT_ID = "__cognia_som_root"
  var MAX_SOM_MARKS = 150

  /**
   * Toggle a visual Set-of-Mark overlay over currently visible interactive refs
   * so vision models can map screenshots directly back to snapshot refs.
   * All injected DOM carries `data-cognia-chrome="1"` and is ignored by both
   * snapshots and DOM mutation observers.
   */
  function setOfMark(on, labelMap) {
    var existing = document.getElementById(SOM_ROOT_ID)
    if (existing && existing.parentNode) existing.parentNode.removeChild(existing)
    if (!on) return { ok: true, count: 0, generation: generation }
    var keys = Object.keys(refMap)
    if (keys.length === 0) {
      buildSnapshot({ viewportOnly: true })
      keys = Object.keys(refMap)
    }
    var host = document.body || document.documentElement
    if (!host) return { ok: true, count: 0, generation: generation }
    var vw = window.innerWidth || 1280
    var vh = window.innerHeight || 800
    var root = document.createElement("div")
    root.id = SOM_ROOT_ID
    root.setAttribute("data-cognia-chrome", "1")
    root.style.position = "fixed"
    root.style.inset = "0"
    root.style.pointerEvents = "none"
    root.style.zIndex = "2147483646"
    var count = 0
    for (var i = 0; i < keys.length && count < MAX_SOM_MARKS; i++) {
      var nativeRef = keys[i]
      var el = refMap[nativeRef]
      if (!el || !document.contains(el) || isAgentSecretField(el)) continue
      var rect = el.getBoundingClientRect()
      if (
        (rect.width <= 0 && rect.height <= 0) ||
        rect.bottom < 0 ||
        rect.top > vh ||
        rect.right < 0 ||
        rect.left > vw
      ) {
        continue
      }
      var label =
        labelMap && typeof labelMap[nativeRef] === "string" ? labelMap[nativeRef] : nativeRef
      var box = document.createElement("div")
      box.setAttribute("data-cognia-chrome", "1")
      box.setAttribute("data-cognia-som-ref", label)
      box.style.position = "fixed"
      box.style.left = Math.max(0, Math.round(rect.left)) + "px"
      box.style.top = Math.max(0, Math.round(rect.top)) + "px"
      box.style.width = Math.max(4, Math.round(rect.width)) + "px"
      box.style.height = Math.max(4, Math.round(rect.height)) + "px"
      box.style.border = "1.5px solid #2563eb"
      box.style.borderRadius = "3px"
      box.style.boxSizing = "border-box"
      box.style.pointerEvents = "none"
      var tag = document.createElement("span")
      tag.setAttribute("data-cognia-chrome", "1")
      tag.textContent = label
      tag.style.position = "absolute"
      tag.style.left = "-1px"
      tag.style.top = rect.top >= 18 ? "-17px" : "0px"
      tag.style.background = "#1d4ed8"
      tag.style.color = "#ffffff"
      tag.style.font = "600 11px/15px ui-monospace, SFMono-Regular, Menlo, monospace"
      tag.style.padding = "0 4px"
      tag.style.borderRadius = "3px"
      tag.style.whiteSpace = "nowrap"
      tag.style.boxShadow = "0 1px 2px rgba(0,0,0,0.35)"
      box.appendChild(tag)
      root.appendChild(box)
      count++
    }
    host.appendChild(root)
    return { ok: true, count: count, generation: generation }
  }

  /** Coordinate fallback action (`click` / `double_click` / `hover`) for canvas/WebGL/custom widgets. */
  function actAt(x, y, action, argsJson) {
    try {
      var cx = Number(x)
      var cy = Number(y)
      if (!Number.isFinite(cx) || !Number.isFinite(cy)) {
        return JSON.stringify({
          ok: false,
          error: "Coordinates x and y must be finite numbers",
          generation: generation,
        })
      }
      var args = argsJson ? JSON.parse(argsJson) : {}
      var mods = args && Array.isArray(args.modifiers) ? args.modifiers : []
      var mouseInit = {
        bubbles: true,
        cancelable: true,
        clientX: cx,
        clientY: cy,
        ctrlKey: mods.indexOf("ctrl") >= 0 || mods.indexOf("control") >= 0,
        shiftKey: mods.indexOf("shift") >= 0,
        altKey: mods.indexOf("alt") >= 0 || mods.indexOf("option") >= 0,
        metaKey: mods.indexOf("meta") >= 0 || mods.indexOf("cmd") >= 0,
      }
      var el =
        typeof document.elementFromPoint === "function" ? document.elementFromPoint(cx, cy) : null
      if (!el) {
        return JSON.stringify({
          ok: false,
          error: "No element at (" + cx + ", " + cy + ")",
          generation: generation,
        })
      }
      if (isAgentSecretField(el)) return JSON.stringify(agentSecretRefusal())
      if (action !== "hover" && isDisabled(el))
        return JSON.stringify(refused("The element at that point is disabled."))
      if (action === "hover") {
        el.dispatchEvent(new MouseEvent("pointerover", mouseInit))
        el.dispatchEvent(new MouseEvent("mouseover", mouseInit))
        el.dispatchEvent(new MouseEvent("mousemove", mouseInit))
      } else if (action === "double_click") {
        el.dispatchEvent(new MouseEvent("mousedown", mouseInit))
        el.dispatchEvent(new MouseEvent("mouseup", mouseInit))
        el.dispatchEvent(new MouseEvent("click", mouseInit))
        el.dispatchEvent(new MouseEvent("mousedown", mouseInit))
        el.dispatchEvent(new MouseEvent("mouseup", mouseInit))
        el.dispatchEvent(new MouseEvent("click", mouseInit))
        el.dispatchEvent(new MouseEvent("dblclick", mouseInit))
      } else if (action === "click") {
        if (el.focus) el.focus()
        el.dispatchEvent(new MouseEvent("mousedown", mouseInit))
        el.dispatchEvent(new MouseEvent("mouseup", mouseInit))
        el.dispatchEvent(new MouseEvent("click", mouseInit))
      } else {
        return JSON.stringify({
          ok: false,
          error: "Unsupported coordinate action: " + String(action),
          generation: generation,
        })
      }
      return JSON.stringify({ ok: true, error: null, generation: generation })
    } catch (err) {
      return JSON.stringify({ ok: false, error: String(err), generation: generation })
    }
  }

  function safeSnapshot(optsJson) {
    try {
      var opts = optsJson ? JSON.parse(optsJson) : {}
      return JSON.stringify({ ok: true, error: null, snapshot: buildSnapshot(opts) })
    } catch (err) {
      return JSON.stringify({ ok: false, error: String(err), snapshot: null })
    }
  }

  // WAI-ARIA "name from content". A row is left out: its cells are its text.
  var NAMED_BY_CONTENT =
    /^(button|cell|checkbox|columnheader|gridcell|heading|link|menuitem|menuitemcheckbox|menuitemradio|option|radio|rowheader|switch|tab|treeitem)$/
  // Here the content is a value.
  var FIELD_ROLES = /^(combobox|listbox|searchbox|slider|spinbutton|textbox)$/

  /**
   * What tells `el` from its neighbours: its role, and its name if it has one
   * of its own. The text of whatever it happens to contain is not a name.
   */
  function identityOf(el) {
    var role = roleOf(el) || ""
    var named =
      NAMED_BY_CONTENT.test(role) ||
      (!el.firstElementChild && !FIELD_ROLES.test(role)) ||
      el.getAttribute("aria-label") ||
      el.getAttribute("aria-labelledby") ||
      el.getAttribute("alt") ||
      el.getAttribute("title") ||
      el.getAttribute("placeholder") ||
      (el.labels && el.labels.length)
    return { role: role || null, name: (named && accessibleName(el)) || null }
  }

  // Longer than this is a part of the page, not a row of a list.
  var MAX_ROW_TEXT = 1000

  /**
   * The text in `el` without what its fields hold, or null if it is longer than
   * `max`. Hidden text counts, so that opening a menu does not change it.
   */
  function textWithin(el, max) {
    var parts = []
    var length = -1
    function read(node) {
      if (node.nodeType === 3) {
        var text = node.data.replace(/\s+/g, " ").trim()
        if (!text) return true
        parts.push(text)
        length += text.length + 1
        return length <= max
      }
      if (node.nodeType !== 1 || isRichText(node)) return true
      if (/^(noscript|script|select|style|template|textarea)$/i.test(node.tagName)) return true
      for (var child = node.firstChild; child; child = child.nextSibling) {
        if (!read(child)) return false
      }
      return true
    }
    return read(el) ? parts.join(" ") : null
  }

  /** Whether `el` is, or is in, something that reads exactly `text`. */
  function standsIn(el, text) {
    for (var node = el; node; node = node.parentElement) {
      if (textWithin(node, text.length) === text) return true
    }
    return false
  }

  /**
   * The text of the row that tells `el` from the elements of the same role and
   * name in other rows. "" when there are none, or no text tells them apart:
   * then its place is all there is to go by.
   */
  function rowOf(el) {
    var me = identityOf(el)
    var role = me.role || ""
    if (
      !me.name &&
      !NAMED_BY_CONTENT.test(role) &&
      !FIELD_ROLES.test(role) &&
      !/^(listitem|row)$/.test(role)
    )
      return ""
    var some = Array.prototype.some
    function isEqual(other) {
      return (
        other !== el &&
        other.tagName === el.tagName &&
        (roleOf(other) || null) === me.role &&
        identityOf(other).name === me.name &&
        !isChromeNode(other)
      )
    }
    function holdsEqual(node) {
      return isEqual(node) || some.call(node.getElementsByTagName(el.tagName), isEqual)
    }
    // An element with a name is told apart by what stands around it.
    for (var row = me.name ? el.parentElement : el; row; row = row.parentElement) {
      var list = row.parentElement ? row.parentElement.children : []
      var beside = some.call(list, function (other) {
        return other !== row && other.tagName === row.tagName && holdsEqual(other)
      })
      if (!beside) continue
      var text = textWithin(row, MAX_ROW_TEXT)
      if (text === null) return ""
      // Two buttons of one name in every row: the part around each reads the
      // same everywhere, so the row itself has to tell.
      var shared = some.call(document.getElementsByTagName(row.tagName), function (other) {
        return (
          !row.contains(other) &&
          !other.contains(row) &&
          textWithin(other, text.length) === text &&
          holdsEqual(other)
        )
      })
      if (text && !shared) return text
    }
    return ""
  }

  /**
   * The element a recorded step meant: the one at its selector if it is still
   * called what it was called then and in the same row, else the only visible
   * element that is. Null when nothing, or more than one element, answers to it,
   * and when the element is in one of several rows and the step names none.
   */
  function findRecorded(target) {
    var role = target.role || null
    var name = target.name || null
    var row = target.row || ""
    var known = "role" in target
    function only(list, relocated) {
      var found = null
      for (var i = 0; i < list.length; i++) {
        var el = list[i]
        if (isChromeNode(el)) continue
        if (known && (roleOf(el) || null) !== role) continue
        if (row && !standsIn(el, row)) continue
        if (known && (name || row) && identityOf(el).name !== name) continue
        if (relocated && !isShown(el)) continue
        if (found) return null
        found = el
      }
      return known && !row && found && rowOf(found) ? null : found
    }
    var here = only(document.querySelectorAll(target.selector), false)
    return here || !known || !(name || row) ? here : only(document.querySelectorAll("*"), true)
  }

  /**
   * Resolve a recorded target to a snapshot ref, minting one if the element is
   * not in the current tree. Recorded steps carry a durable description because
   * refs die with their generation, but acting still goes through `refMap`
   * (ADR-0055). `target` is `{selector, role, name, row}` as JSON, or a bare
   * selector. Returns "" when no single element matches.
   */
  function refFor(target) {
    try {
      var text = String(target)
      var el = findRecorded(text.charAt(0) === "{" ? JSON.parse(text) : { selector: text })
      return el ? mintRef(el) : ""
    } catch {
      // A malformed target must not throw across the eval bridge.
      return ""
    }
  }

  /** Whether the page currently has an element matching the CSS selector. */
  function hasSelector(selector) {
    try {
      return !!document.querySelector(String(selector))
    } catch {
      return false
    }
  }

  /** Whether the page's visible text currently contains `text`. */
  function hasText(text) {
    try {
      var body = document.body
      var hay = (body && (body.innerText || body.textContent)) || ""
      return hay.indexOf(String(text)) >= 0
    } catch {
      return false
    }
  }

  function nativeSetValue(el, value) {
    if (automationCore) return automationCore.setValue(el, value, false)
    if (isRichText(el)) {
      el.textContent = value
      el.dispatchEvent(new Event("input", { bubbles: true }))
      return
    }
    var proto =
      el.tagName.toLowerCase() === "textarea"
        ? window.HTMLTextAreaElement && window.HTMLTextAreaElement.prototype
        : window.HTMLInputElement && window.HTMLInputElement.prototype
    var desc = proto && Object.getOwnPropertyDescriptor(proto, "value")
    if (desc && desc.set) desc.set.call(el, value)
    else el.value = value
    el.dispatchEvent(new Event("input", { bubbles: true }))
    el.dispatchEvent(new Event("change", { bubbles: true }))
  }

  /** Put `text` where the caret is, as typing it would. */
  function insertText(el, text) {
    if (isRichText(el)) {
      var doc = el.ownerDocument
      var done = typeof doc.execCommand === "function" && doc.execCommand("insertText", false, text)
      if (!done) nativeSetValue(el, (el.textContent || "") + text)
      return
    }
    var value = String(el.value)
    // Number, email and date inputs report no caret.
    var start = typeof el.selectionStart === "number" ? el.selectionStart : value.length
    var end = typeof el.selectionEnd === "number" ? el.selectionEnd : value.length
    nativeSetValue(el, value.slice(0, start) + text + value.slice(end))
    moveCaret(el, start + text.length)
  }

  function moveCaret(el, position) {
    try {
      el.setSelectionRange(position, position)
    } catch {
      // The input types without a caret throw here.
    }
  }

  /** Choose one option by value, else by label. The control is left alone when there is none. */
  function chooseOption(el, wanted) {
    if (typeof wanted !== "string") return "A value to select is required."
    var options = el.options
    var index = -1
    for (var i = 0; i < options.length && index < 0; i++) {
      if (options[i].value === wanted) index = i
    }
    for (var j = 0; j < options.length && index < 0; j++) {
      if (options[j].label.trim() === wanted.trim()) index = j
    }
    if (index < 0)
      return "The list has no option " + JSON.stringify(truncate(wanted, MAX_TEXT)) + "."
    var group = options[index].parentElement
    if (options[index].disabled || (group && group !== el && group.disabled))
      return "That option is disabled."
    el.selectedIndex = index
    el.dispatchEvent(new Event("input", { bubbles: true }))
    el.dispatchEvent(new Event("change", { bubbles: true }))
    return null
  }

  // --- Credential fields (ADR-0201) -------------------------------------
  // The agent never types into, clicks, focuses or presses keys in a credential
  // field: the same rule, regex and error code as the remote/local Chromium
  // service (`act` / `pressKey` in services/workspace-runtime/src/
  // browser-service.mjs). A human-authorized replay of a recorded secret step
  // (ADR-0072, value typed by the user into the recorder panel) opts in with
  // `humanProvidedSecret: true` — the plugin tools only ever forward
  // `text`/`value`/`modifiers`, so an agent cannot set it. Autofill never goes
  // through here: Rust calls `__cogniaFillLogin` directly.
  var SECRET_FIELD_RE =
    /password|passcode|one[\s-]?time|otp|token|secret|verification[\s-]?code|密码|口令|验证码/i
  var HUMAN_INPUT_REQUIRED = "browser_human_input_required"

  function isAgentSecretField(el) {
    if (!el || el.nodeType !== 1 || !el.getAttribute) return false
    var tag = el.tagName.toLowerCase()
    if (tag !== "input" && tag !== "textarea") return false
    if (isSecretField(el)) return true
    var descriptor = [
      el.getAttribute("type") || "",
      el.getAttribute("name") || "",
      el.id || "",
      el.getAttribute("autocomplete") || "",
      el.getAttribute("placeholder") || "",
      el.getAttribute("aria-label") || "",
    ].join(" ")
    return SECRET_FIELD_RE.test(descriptor)
  }

  /** The focused element, descending into open shadow roots. */
  function deepActiveElement() {
    var el = document.activeElement
    while (el && el.shadowRoot && el.shadowRoot.activeElement) el = el.shadowRoot.activeElement
    return el
  }

  function agentSecretRefusal() {
    return {
      ok: false,
      code: HUMAN_INPUT_REQUIRED,
      error: HUMAN_INPUT_REQUIRED + ": Credential fields require human takeover",
      generation: generation,
    }
  }

  // --- Login forms (ADR-0201 autofill) ----------------------------------
  // `__cogniaDetectLogin` reports login forms by ref (never values);
  // `__cogniaFillLogin` is called by Rust only (the password never crosses the
  // renderer) and fills through the native value setter so framework-controlled
  // inputs (React/Vue) see the change. Neither ever logs a value.
  var USERNAME_TYPES = { text: 1, email: 1, tel: 1, "": 1 }

  function isPasswordInput(el) {
    return (
      el.tagName.toLowerCase() === "input" &&
      (el.getAttribute("type") || "").toLowerCase() === "password"
    )
  }

  function isFillable(el) {
    return !el.disabled && !el.readOnly && isVisible(el)
  }

  /** Every <input> in the document and its open shadow roots, in tree order. */
  function collectInputs(root, out, depth) {
    if (depth > MAX_FRAME_DEPTH) return out
    var all
    try {
      all = root.querySelectorAll("*")
    } catch {
      return out
    }
    for (var i = 0; i < all.length; i++) {
      var el = all[i]
      if (el.tagName === "INPUT") out.push(el)
      if (el.shadowRoot) collectInputs(el.shadowRoot, out, depth + 1)
    }
    return out
  }

  function usernameScore(el) {
    var tokens = (el.getAttribute("autocomplete") || "").toLowerCase().split(/\s+/)
    for (var i = 0; i < tokens.length; i++) {
      if (tokens[i] === "username") return 3
      if (tokens[i] === "email") return 2
    }
    if ((el.getAttribute("type") || "").toLowerCase() === "email") return 2
    var descriptor = [
      el.getAttribute("name") || "",
      el.id || "",
      el.getAttribute("placeholder") || "",
      el.getAttribute("aria-label") || "",
    ].join(" ")
    if (/user|login|email|e-mail|account|账号|用户名|邮箱|手机/i.test(descriptor)) return 1
    return 0
  }

  /**
   * The username field for a password field: within the same form (or the
   * whole document when the password field has none), the best-scoring
   * fillable text/email/tel input that precedes the password field, nearest
   * first on ties.
   */
  function usernameFieldFor(password, inputs) {
    var scope = password.form || null
    var best = null
    var bestScore = -1
    for (var i = 0; i < inputs.length; i++) {
      var el = inputs[i]
      if (el === password) break
      if ((el.form || null) !== scope) continue
      var type = (el.getAttribute("type") || "").toLowerCase()
      if (!USERNAME_TYPES[type] || !isFillable(el) || isAgentSecretField(el)) continue
      var score = usernameScore(el)
      if (score >= bestScore) {
        best = el
        bestScore = score
      }
    }
    return best
  }

  /**
   * Login forms on the page: one entry per form (or per stray password field
   * outside any form) holding a fillable password input. A form with a second
   * password field (sign-up / change-password) still reports its first one.
   */
  function detectLoginForms() {
    var inputs = collectInputs(document, [], 0)
    var forms = []
    var seen = []
    for (var i = 0; i < inputs.length; i++) {
      var pw = inputs[i]
      if (!isPasswordInput(pw) || !isFillable(pw)) continue
      var container = pw.form || pw
      if (seen.indexOf(container) >= 0) continue
      seen.push(container)
      var user = usernameFieldFor(pw, inputs)
      forms.push({
        ref: mintRef(container),
        usernameRef: user ? mintRef(user) : null,
        passwordRef: mintRef(pw),
        origin: String(window.location.origin),
        pw: pw,
        user: user,
      })
    }
    return forms
  }

  function setFieldValue(el, value) {
    var proto = window.HTMLInputElement && window.HTMLInputElement.prototype
    var desc = proto && Object.getOwnPropertyDescriptor(proto, "value")
    if (el.focus) el.focus()
    if (desc && desc.set) desc.set.call(el, value)
    else el.value = value
    el.dispatchEvent(new Event("input", { bubbles: true }))
    el.dispatchEvent(new Event("change", { bubbles: true }))
  }

  function detectLogin() {
    var forms = detectLoginForms()
    var out = []
    for (var i = 0; i < forms.length; i++) {
      out.push({
        ref: forms[i].ref,
        usernameRef: forms[i].usernameRef,
        passwordRef: forms[i].passwordRef,
        origin: forms[i].origin,
      })
    }
    return { forms: out }
  }

  /**
   * Fill the page's login form. With several forms the one holding the focused
   * element wins, else the first. `expectedOrigin` (optional) guards against a
   * navigation between Rust's credential match and the fill.
   */
  function fillLogin(username, password, expectedOrigin) {
    if (expectedOrigin && String(expectedOrigin) !== String(window.location.origin)) {
      return { filled: false, username: null, reason: "origin_mismatch" }
    }
    var forms = detectLoginForms()
    if (!forms.length) return { filled: false, username: null, reason: "no_login_form" }
    var target = forms[0]
    var active = deepActiveElement()
    for (var i = 0; i < forms.length; i++) {
      var container = forms[i].pw.form || forms[i].pw
      if (active && (active === container || (container.contains && container.contains(active)))) {
        target = forms[i]
        break
      }
    }
    var filledUser = null
    if (target.user && username != null && String(username) !== "") {
      setFieldValue(target.user, String(username))
      filledUser = String(username)
    }
    setFieldValue(target.pw, String(password == null ? "" : password))
    return { filled: true, username: filledUser }
  }

  // --- Keyboard synthesis (browser_press_key) ----------------------------
  // Mirrors the chord vocabulary of the Rust keymap (automation/platform/shared/
  // keymap.rs) so one notation works across the pixel and DOM surfaces.
  // press_key dispatches keydown/(keypress)/keyup with the right modifier flags;
  // it does NOT insert text (use type/fill for that) — it is for shortcuts and
  // navigation keys (Enter/Tab/Escape/Arrow*, Ctrl+A, …). A synthetic key has no
  // effect of its own in the browser: `activateByKey` supplies it for Enter and
  // Space, every other key only reaches the page's own handlers.
  var NAMED_KEYS = {
    enter: { key: "Enter", code: "Enter" },
    return: { key: "Enter", code: "Enter" },
    tab: { key: "Tab", code: "Tab" },
    escape: { key: "Escape", code: "Escape" },
    esc: { key: "Escape", code: "Escape" },
    backspace: { key: "Backspace", code: "Backspace" },
    delete: { key: "Delete", code: "Delete" },
    del: { key: "Delete", code: "Delete" },
    space: { key: " ", code: "Space" },
    spacebar: { key: " ", code: "Space" },
    home: { key: "Home", code: "Home" },
    end: { key: "End", code: "End" },
    pageup: { key: "PageUp", code: "PageUp" },
    pgup: { key: "PageUp", code: "PageUp" },
    pagedown: { key: "PageDown", code: "PageDown" },
    pgdn: { key: "PageDown", code: "PageDown" },
    up: { key: "ArrowUp", code: "ArrowUp" },
    uparrow: { key: "ArrowUp", code: "ArrowUp" },
    arrowup: { key: "ArrowUp", code: "ArrowUp" },
    down: { key: "ArrowDown", code: "ArrowDown" },
    downarrow: { key: "ArrowDown", code: "ArrowDown" },
    arrowdown: { key: "ArrowDown", code: "ArrowDown" },
    left: { key: "ArrowLeft", code: "ArrowLeft" },
    leftarrow: { key: "ArrowLeft", code: "ArrowLeft" },
    arrowleft: { key: "ArrowLeft", code: "ArrowLeft" },
    right: { key: "ArrowRight", code: "ArrowRight" },
    rightarrow: { key: "ArrowRight", code: "ArrowRight" },
    arrowright: { key: "ArrowRight", code: "ArrowRight" },
  }

  function modifierFlag(token) {
    switch (String(token).toLowerCase()) {
      case "shift":
        return "shiftKey"
      case "ctrl":
      case "control":
        return "ctrlKey"
      case "alt":
      case "option":
      case "opt":
        return "altKey"
      case "meta":
      case "cmd":
      case "command":
      case "win":
      case "windows":
      case "super":
        return "metaKey"
      default:
        return null
    }
  }

  function functionKey(lower) {
    if (lower.charAt(0) !== "f") return null
    var rest = lower.slice(1)
    var n = parseInt(rest, 10)
    if (String(n) !== rest) return null
    if (n >= 1 && n <= 24) return { key: "F" + n, code: "F" + n }
    return null
  }

  function charCode(ch) {
    if (/^[a-zA-Z]$/.test(ch)) return "Key" + ch.toUpperCase()
    if (/^[0-9]$/.test(ch)) return "Digit" + ch
    return ""
  }

  /**
   * Parse a "+"-joined chord into a KeyboardEvent init. Throws on an empty chord
   * or one with two main keys (matching the Rust parser's contract).
   */
  function parseKeyChord(raw) {
    var trimmed = String(raw == null ? "" : raw).trim()
    if (!trimmed) throw new Error("empty key chord")
    var init = { ctrlKey: false, shiftKey: false, altKey: false, metaKey: false }
    var main = null
    var parts = trimmed.split("+")
    for (var i = 0; i < parts.length; i++) {
      var token = parts[i]
      if (!token) throw new Error("empty segment in chord: " + raw)
      var flag = modifierFlag(token)
      if (flag) {
        init[flag] = true
        continue
      }
      if (main) throw new Error("more than one main key in chord: " + raw)
      var lower = token.toLowerCase()
      if (NAMED_KEYS[lower]) main = NAMED_KEYS[lower]
      else if (functionKey(lower)) main = functionKey(lower)
      else if (token.length === 1) main = { key: token, code: charCode(token), printable: true }
      else throw new Error("unknown key token: " + token)
    }
    if (!main) throw new Error("chord has no main key: " + raw)
    init.key = main.key
    init.code = main.code || ""
    // Only printable single chars without a non-shift modifier emit keypress.
    init.printable = !!main.printable && !init.ctrlKey && !init.altKey && !init.metaKey
    return init
  }

  function dispatchKey(target, init) {
    var opts = {
      bubbles: true,
      cancelable: true,
      key: init.key,
      code: init.code || "",
      ctrlKey: init.ctrlKey,
      shiftKey: init.shiftKey,
      altKey: init.altKey,
      metaKey: init.metaKey,
    }
    var allowed = target.dispatchEvent(new KeyboardEvent("keydown", opts))
    if (allowed && (init.printable || init.key === "Enter"))
      allowed = target.dispatchEvent(new KeyboardEvent("keypress", opts))
    if (allowed && init.key === "Enter") activateByKey(target, init)
    var released = target.dispatchEvent(new KeyboardEvent("keyup", opts))
    if (allowed && released && init.key === " ") activateByKey(target, init)
  }

  /** What the browser itself does when a person presses Enter or Space on `el`. */
  function activateByKey(el, init) {
    if (!el.isConnected || init.ctrlKey || init.altKey || init.metaKey) return
    var tag = el.tagName.toLowerCase()
    var type = tag === "input" ? el.type : ""
    var pressable =
      tag === "button" || tag === "summary" || /^(button|image|reset|submit)$/.test(type)
    if (init.key === " ") {
      if (pressable || type === "checkbox" || type === "radio") el.click()
    } else if (pressable || (tag === "a" && el.href)) el.click()
    else if (tag === "textarea" || isRichText(el)) insertText(el, "\n")
    else if (tag === "input") submitImplicitly(el.form)
  }

  // HTML "implicit submission": two of these and no submit button means Enter
  // submits nothing.
  var BLOCKS_IMPLICIT_SUBMISSION =
    /^(date|datetime-local|email|month|number|password|search|tel|text|time|url|week)$/

  function submitImplicitly(form) {
    if (!form) return
    var fields = 0
    for (var i = 0; i < form.elements.length; i++) {
      var item = form.elements[i]
      if (item.type === "submit") {
        item.click()
        return
      }
      if (item.tagName === "INPUT" && BLOCKS_IMPLICIT_SUBMISSION.test(item.type)) fields++
    }
    if (fields > 1) return
    if (form.requestSubmit) form.requestSubmit()
    else if (form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })))
      form.submit()
  }

  function performKey(ref, args) {
    var target = ref ? refMap[ref] : null
    if (ref && !target) return refused("unknown ref: " + ref)
    if (!target) target = deepActiveElement() || document.body
    if (isAgentSecretField(target)) return agentSecretRefusal()
    var problem = actionProblem(target, "key")
    // Keys go to what has the focus, and a hidden element cannot be given it.
    if (!problem && ref && target !== deepActiveElement() && !isShown(target))
      problem = "The element is not visible."
    if (problem) return refused(problem)
    var spec = parseKeyChord(args && args.key)
    if (ref && target.focus) target.focus()
    dispatchKey(target, spec)
    return { ok: true, error: null, generation: generation }
  }

  function modifierInit(mods) {
    var init = { ctrlKey: false, shiftKey: false, altKey: false, metaKey: false }
    if (Array.isArray(mods)) {
      for (var i = 0; i < mods.length; i++) {
        var f = modifierFlag(mods[i])
        if (f) init[f] = true
      }
    }
    return init
  }

  function docScrollHeight() {
    var b = document.body
    var d = document.documentElement
    return Math.max((b && b.scrollHeight) || 0, (d && d.scrollHeight) || 0)
  }

  function performScroll(ref, args) {
    if (ref) {
      var el = refMap[ref]
      if (!el) return { ok: false, error: "unknown ref: " + ref, generation: generation }
      if (isAgentSecretField(el)) return agentSecretRefusal()
      try {
        if (el.scrollIntoView) el.scrollIntoView({ block: "center" })
      } catch {
        // no-op under jsdom
      }
      return { ok: true, error: null, generation: generation }
    }
    var dir = String((args && args.direction) || "down").toLowerCase()
    var amount = args && typeof args.amount === "number" ? args.amount : null
    var page = Math.round((window.innerHeight || 600) * 0.9)
    try {
      if (dir === "top") window.scrollTo(0, 0)
      else if (dir === "bottom") window.scrollTo(0, docScrollHeight())
      else if (dir === "up") window.scrollBy(0, -(amount || page))
      else if (dir === "down") window.scrollBy(0, amount || page)
      else if (dir === "left") window.scrollBy(-(amount || 400), 0)
      else if (dir === "right") window.scrollBy(amount || 400, 0)
      else return { ok: false, error: "unknown scroll direction: " + dir, generation: generation }
    } catch {
      // window.scrollTo/scrollBy are no-op stubs under jsdom; ignore.
    }
    return { ok: true, error: null, generation: generation }
  }

  function performAct(ref, action, args) {
    // Ref-optional actions (key target defaults to the focused element; page
    // scroll has no ref) are handled before the ref lookup.
    if (action === "key") return performKey(ref, args)
    if (action === "scroll") return performScroll(ref, args)
    var el = refMap[ref]
    if (!el) return refused("unknown ref: " + ref)
    if (isAgentSecretField(el)) {
      var humanFill =
        args && args.humanProvidedSecret === true && (action === "fill" || action === "type")
      if (!humanFill) return agentSecretRefusal()
    }
    try {
      // Not animated: what covers the element is read right after.
      if (action !== "scroll_by" && typeof el.scrollIntoView === "function")
        el.scrollIntoView({ block: "center", behavior: "instant" })
    } catch {
      // scrollIntoView is a no-op stub under jsdom; ignore.
    }
    var problem = actionProblem(el, action)
    if (problem) return refused(problem)
    switch (action) {
      case "click": {
        var ci = modifierInit(args.modifiers)
        el.dispatchEvent(
          new MouseEvent("click", {
            bubbles: true,
            cancelable: true,
            ctrlKey: ci.ctrlKey,
            shiftKey: ci.shiftKey,
            altKey: ci.altKey,
            metaKey: ci.metaKey,
          })
        )
        break
      }
      case "double_click": {
        var di = modifierInit(args.modifiers)
        var doubleClickInit = {
          bubbles: true,
          cancelable: true,
          ctrlKey: di.ctrlKey,
          shiftKey: di.shiftKey,
          altKey: di.altKey,
          metaKey: di.metaKey,
        }
        el.dispatchEvent(new MouseEvent("click", doubleClickInit))
        el.dispatchEvent(new MouseEvent("click", doubleClickInit))
        el.dispatchEvent(new MouseEvent("dblclick", doubleClickInit))
        break
      }
      case "hover":
        el.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }))
        break
      case "focus":
        if (el.focus) el.focus()
        break
      case "type": {
        if (args.text == null) return refused(NO_TEXT)
        var focused = el.getRootNode().activeElement === el
        if (el.focus) el.focus()
        // Where Playwright puts the caret of a field it has to focus first.
        if (!focused && el.tagName.toLowerCase() === "input") moveCaret(el, 0)
        insertText(el, String(args.text))
        break
      }
      case "fill":
      case "select": {
        if (action === "fill" && args.text == null) return refused(NO_TEXT)
        if (el.focus) el.focus()
        if (el.tagName.toLowerCase() !== "select") {
          nativeSetValue(el, String(args.text))
          break
        }
        var unselected = chooseOption(el, action === "fill" ? args.text : args.value)
        if (unselected) return refused(unselected)
        break
      }
      case "scroll_by": {
        var box = el === document.documentElement ? document.scrollingElement || el : el
        var by = Number(args.amount) || 0
        if (args.direction === "left" || args.direction === "right")
          box.scrollLeft += args.direction === "left" ? -by : by
        else box.scrollTop += args.direction === "up" ? -by : by
        break
      }
      default:
        return refused("unknown action: " + action)
    }
    return { ok: true, error: null, generation: generation }
  }

  function safeAct(ref, action, argsJson) {
    try {
      var args = argsJson ? JSON.parse(argsJson) : {}
      return JSON.stringify(performAct(ref, action, args))
    } catch (err) {
      return JSON.stringify({ ok: false, error: String(err), generation: generation })
    }
  }

  // -----------------------------------------------------------------------
  // Navigation plumbing. The embed is a single child webview with no popup /
  // tab support, so window.open and target="_blank" links would otherwise be
  // dead ends; SPA history navigations never reach Rust's `on_navigation`.
  // -----------------------------------------------------------------------

  var NAV_SENTINEL = "https://cognia.invalid/__cognia_nav?data="

  function absoluteHttpUrl(u) {
    try {
      var abs = new URL(String(u), window.location.href)
      return abs.protocol === "http:" || abs.protocol === "https:" ? abs.href : null
    } catch {
      return null
    }
  }

  /** In-view navigation. Tests override `window.__cogniaNavTo`. */
  function navTo(u) {
    var target = absoluteHttpUrl(u)
    if (!target) return false
    if (typeof window.__cogniaNavTo === "function") {
      window.__cogniaNavTo(target)
      return true
    }
    window.location.assign(target)
    return true
  }

  /**
   * Report an SPA URL change to Rust. Same channel as selection: navigate to a
   * sentinel URL that `on_navigation` intercepts, re-emits as
   * `browser://navigated`, and cancels. Tests override `window.__cogniaSignalNav`.
   *
   * `intent` is "push" | "replace" | "traverse" — the renderer models the
   * back/forward stack itself (neither webview exposes `canGoBack`), so it has
   * to know whether the page grew its history, overwrote the current entry, or
   * merely moved inside a stack that already existed.
   */
  function signalNav(url, intent) {
    var payload = { url: String(url), intent: intent || "push" }
    if (typeof window.__cogniaSignalNav === "function") {
      window.__cogniaSignalNav(payload)
      return
    }
    window.location.href = NAV_SENTINEL + encodeURIComponent(JSON.stringify(payload))
  }

  var LOADED_SENTINEL = "https://cognia.invalid/__cognia_loaded?data="

  /**
   * Report "document finished loading" to Rust over the same cancelled-
   * navigation channel as selection/nav: `on_navigation` intercepts the
   * sentinel, re-emits it as `browser://loaded`, and cancels. The preview pane
   * uses this to swap its first-load placeholder for the painted page. Tests
   * override `window.__cogniaSignalLoaded`.
   */
  function signalLoaded() {
    var here = String(window.location.href)
    if (!absoluteHttpUrl(here)) return
    var payload = { url: here }
    if (typeof window.__cogniaSignalLoaded === "function") {
      window.__cogniaSignalLoaded(payload)
      return
    }
    window.location.href = LOADED_SENTINEL + encodeURIComponent(JSON.stringify(payload))
  }

  /**
   * Fire the load-complete signal once the current document is fully loaded.
   * The init script runs at document-start (readyState "loading"), so we wait
   * for `window` `load`; if the document somehow already completed we report on
   * the next tick. Deferred via setTimeout so the cancelled sentinel navigation
   * never races the page's own load-time scripts. Guarded per document so
   * repeated init-script runs attach only one listener.
   */
  function installLoadHook() {
    if (window.__cogniaLoadHookInstalled) return
    window.__cogniaLoadHookInstalled = true
    var fire = function () {
      setTimeout(signalLoaded, 0)
    }
    if (document.readyState === "complete") {
      fire()
    } else {
      window.addEventListener("load", fire, { once: true })
    }
  }

  /**
   * window.open → same-view navigation, returning a minimal window stub so the
   * deferred-popup pattern (`var w = open(); w.location.href = url`) also lands
   * in this view instead of throwing on null.
   */
  function makeWindowStub() {
    var stub = {
      closed: false,
      close: function () {
        stub.closed = true
      },
      focus: function () {},
      blur: function () {},
      opener: window,
      postMessage: function () {},
    }
    var loc = {
      assign: navTo,
      replace: navTo,
      reload: function () {},
      toString: function () {
        return ""
      },
    }
    try {
      Object.defineProperty(loc, "href", {
        get: function () {
          return ""
        },
        set: function (u) {
          navTo(u)
        },
      })
    } catch {
      // very old engines: assign/replace still work
    }
    stub.location = loc
    stub.window = stub
    return stub
  }

  function installWindowOpenHook() {
    window.open = function (url) {
      if (url != null && String(url) !== "" && String(url) !== "about:blank") navTo(url)
      return makeWindowStub()
    }
  }

  /**
   * Rewrite target="_blank"/"_new" anchor clicks to in-view navigations.
   * Bubble phase on document, after the page's own handlers — a page that
   * preventDefault()s (SPA routers) keeps full control.
   */
  function onBlankLinkClick(e) {
    if (active) return // select mode owns clicks
    if (e.defaultPrevented) return
    if (typeof e.button === "number" && e.button !== 0) return
    var anchor = null
    var path = typeof e.composedPath === "function" ? e.composedPath() : null
    if (path) {
      for (var i = 0; i < path.length; i++) {
        var n = path[i]
        if (n && n.tagName && String(n.tagName).toUpperCase() === "A") {
          anchor = n
          break
        }
      }
    } else if (e.target && e.target.closest) {
      anchor = e.target.closest("a")
    }
    if (!anchor) return
    var tgt = String(anchor.getAttribute("target") || "").toLowerCase()
    if (tgt !== "_blank" && tgt !== "_new") return
    var href = anchor.getAttribute("href")
    if (!href) return
    if (navTo(href)) e.preventDefault()
  }

  var lastReportedUrl = String(window.location.href)
  var navReportTimer = null
  var pendingNavIntent = null

  /**
   * Precedence when several history operations land inside one debounce
   * window: a push definitively grew the stack, so it wins; a traverse moved
   * inside an existing stack, so it beats a replace; a replace only overwrites.
   * Reporting the weakest of a mixed batch would desync the renderer's index.
   */
  var NAV_INTENT_RANK = { push: 3, traverse: 2, replace: 1 }

  /** Debounced URL-change report (scroll-driven replaceState can be chatty). */
  function scheduleNavReport(intent) {
    var next = NAV_INTENT_RANK[intent] ? intent : "push"
    if (pendingNavIntent === null || NAV_INTENT_RANK[next] > NAV_INTENT_RANK[pendingNavIntent]) {
      pendingNavIntent = next
    }
    if (navReportTimer) return
    navReportTimer = setTimeout(function () {
      navReportTimer = null
      var reported = pendingNavIntent || "push"
      pendingNavIntent = null
      var now = String(window.location.href)
      if (now === lastReportedUrl) return
      if (!absoluteHttpUrl(now)) return
      lastReportedUrl = now
      signalNav(now, reported)
    }, 150)
  }

  function installHistoryHook() {
    var h = window.history
    if (h && typeof h.pushState === "function") {
      var origPush = h.pushState
      h.pushState = function () {
        var r = origPush.apply(h, arguments)
        scheduleNavReport("push")
        return r
      }
    }
    if (h && typeof h.replaceState === "function") {
      var origReplace = h.replaceState
      h.replaceState = function () {
        var r = origReplace.apply(h, arguments)
        scheduleNavReport("replace")
        return r
      }
    }
    // `popstate` is the page moving inside a stack it already has (its own
    // back/forward, or ours via `browser_embed_back`). Reporting it as a push
    // would grow the renderer's stack on every Back.
    window.addEventListener("popstate", function () {
      scheduleNavReport("traverse")
    })
    // A hash change appends a new history entry, same as pushState.
    window.addEventListener("hashchange", function () {
      scheduleNavReport("push")
    })
  }

  var RING = 200
  var consoleBuf = []
  var networkBuf = []
  var tick = 0
  // In-flight request count + monotonic completed counter power network-idle
  // waiting (the ring buffer only records completed requests and is drained).
  var pendingRequests = 0
  var netCompleted = 0

  function pushRing(buf, entry) {
    buf.push(entry)
    if (buf.length > RING) buf.shift()
  }

  // Request durations come from a monotonic clock, never from `tick` (an event
  // sequence number: unrelated console lines would inflate it, and a slow
  // request with no events in between would read as 1ms). fetch is timed to
  // its response headers (when the promise settles); XHR to `loadend` (body
  // included).
  function nowMs() {
    return typeof performance !== "undefined" && typeof performance.now === "function"
      ? performance.now()
      : Date.now()
  }

  function elapsedMs(start) {
    return Math.max(0, Math.round(nowMs() - start))
  }

  var MAX_ERROR_CAUSE_DEPTH = 3
  // Frames kept per error so a cause chain still fits the entry's text cap.
  var MAX_STACK_FRAMES = 6
  var MAX_CONSOLE_TEXT = 2000

  // `JSON.stringify(new Error("x"))` is "{}": name/message/stack are not own
  // enumerable properties. Format errors explicitly (with their cause chain)
  // and make every other fallback say what it could not serialize.
  function fmtError(err, depth) {
    var head = String(err.name || "Error") + ": " + String(err.message || "")
    var stack = typeof err.stack === "string" ? err.stack : ""
    var lines = stack.split("\n")
    // Keep the "Name: message" line plus the top frames; say how many were cut.
    var keep = MAX_STACK_FRAMES + (lines[0] && lines[0].indexOf("    at ") === 0 ? 0 : 1)
    if (lines.length > keep) {
      stack = lines.slice(0, keep).join("\n") + "\n    … " + (lines.length - keep) + " more frames"
    }
    // V8 stacks already start with "Name: message"; Safari/Firefox stacks do not.
    var text = stack && stack.indexOf(head) !== -1 ? stack : head + (stack ? "\n" + stack : "")
    if (err.cause !== undefined && depth < MAX_ERROR_CAUSE_DEPTH) {
      text += "\nCaused by: " + fmtValue(err.cause, depth + 1)
    }
    return text
  }

  function isErrorLike(a) {
    return (
      a instanceof Error ||
      (a !== null &&
        typeof a === "object" &&
        typeof a.message === "string" &&
        (typeof a.stack === "string" || typeof a.name === "string"))
    )
  }

  function fmtValue(a, depth) {
    if (typeof a === "string") return a
    if (typeof a === "bigint") return String(a) + "n"
    if (typeof a === "symbol" || typeof a === "function") return String(a)
    if (a === undefined) return "undefined"
    if (isErrorLike(a)) return fmtError(a, depth)
    if (typeof Node !== "undefined" && a instanceof Node) {
      return "[" + (a.nodeName || "Node") + "]"
    }
    try {
      var json = JSON.stringify(a, function (_key, value) {
        if (typeof value === "bigint") return String(value) + "n"
        if (value !== a && isErrorLike(value)) return fmtError(value, depth + 1)
        return value
      })
      return json === undefined ? String(a) : json
    } catch {
      // Circular structures and throwing getters land here.
      return "[unserializable " + Object.prototype.toString.call(a) + "]"
    }
  }

  function fmtArg(a) {
    return fmtValue(a, 0)
  }

  function installConsoleHook() {
    var levels = ["log", "info", "warn", "error", "debug"]
    for (var i = 0; i < levels.length; i++) {
      ;(function (level) {
        var orig = console[level]
        console[level] = function () {
          try {
            var parts = []
            for (var j = 0; j < arguments.length; j++) parts.push(fmtArg(arguments[j]))
            var consoleEntry = {
              level: level,
              text: truncate(parts.join(" "), MAX_CONSOLE_TEXT),
              ts: ++tick,
            }
            pushRing(consoleBuf, consoleEntry)
            schedulePush("console", consoleEntry)
          } catch {
            // never let logging instrumentation break the page
          }
          if (typeof orig === "function") return orig.apply(console, arguments)
        }
      })(levels[i])
    }
  }

  function recordNet(url, method, status, ok, durationMs) {
    var entry = {
      url: url,
      method: method,
      status: status,
      ok: ok,
      durationMs: durationMs,
    }
    pushRing(networkBuf, entry)
    schedulePush("network", entry)
  }

  function installNetworkHook() {
    if (typeof window.fetch !== "function") return
    var orig = window.fetch
    window.fetch = function (input, init) {
      var url = typeof input === "string" ? input : (input && input.url) || ""
      var method = (init && init.method) || (input && input.method) || "GET"
      var start = nowMs()
      pendingRequests++
      var settled = false
      function settle() {
        if (settled) return
        settled = true
        pendingRequests--
        netCompleted++
      }
      return orig.apply(window, arguments).then(
        function (res) {
          settle()
          recordNet(url, method, res.status, !!res.ok, elapsedMs(start))
          return res
        },
        function (err) {
          settle()
          recordNet(url, method, 0, false, null)
          throw err
        }
      )
    }
  }

  function installXhrHook() {
    if (typeof window.XMLHttpRequest !== "function") return
    var XHR = window.XMLHttpRequest
    var open = XHR.prototype.open
    var send = XHR.prototype.send
    if (!open || !send) return
    XHR.prototype.open = function (method, url) {
      this.__cogniaMethod = method || "GET"
      this.__cogniaUrl = url || ""
      return open.apply(this, arguments)
    }
    XHR.prototype.send = function () {
      var start = nowMs()
      pendingRequests++
      var settled = false
      // `xhr` is the request instance (the loadend handler's `this`); reading it
      // through the event handler avoids aliasing `this` to a local.
      function settle(xhr) {
        if (settled) return
        settled = true
        pendingRequests--
        netCompleted++
        recordNet(
          xhr.__cogniaUrl || "",
          xhr.__cogniaMethod || "GET",
          xhr.status || 0,
          xhr.status >= 200 && xhr.status < 400,
          elapsedMs(start)
        )
      }
      try {
        this.addEventListener("loadend", function () {
          settle(this)
        })
      } catch {
        // jsdom XHR may lack addEventListener in some envs; degrade gracefully.
      }
      return send.apply(this, arguments)
    }
  }

  function drain(buf) {
    var copy = buf.slice()
    buf.length = 0
    return JSON.stringify(copy)
  }

  // --- Push channels (ADR-0127) -------------------------------------------
  // The drain commands above stay the agent's pull path (they empty the ring
  // buffers on demand). These push a *copy* of new entries to Rust over the
  // same cancelled-navigation sentinel channel as selection / nav / loaded, so
  // the DevTools drawer can show console + network live and the agent engine
  // can invalidate its snapshot cache when the DOM changes. Pushing never
  // touches the ring buffers, so pull-after-push still returns everything.
  //
  // Sentinel navigations are one-at-a-time: a second `location.href` assignment
  // in the same task would replace the first before Rust's `on_navigation`
  // saw it, so pushes go through a small queue drained one per macrotask.
  var CONSOLE_SENTINEL = "https://cognia.invalid/__cognia_console?data="
  var NETWORK_SENTINEL = "https://cognia.invalid/__cognia_network?data="
  var SNAPSHOT_SENTINEL = "https://cognia.invalid/__cognia_snapshot?data="
  var PUSH_DEBOUNCE_MS = 250
  var SNAPSHOT_DEBOUNCE_MS = 500
  var PUSH_MAX_ENTRIES = 20
  var PUSH_MAX_CHARS = 12000
  var pushEnabled = {
    console: !runtimeDiagnostics,
    network: !runtimeDiagnostics,
    snapshot: !runtimeDiagnostics,
  }
  var pushPending = { console: [], network: [] }
  var pushTimers = { console: null, network: null, snapshot: null }
  var sentinelQueue = []
  var sentinelDraining = false
  var snapshotSeq = 0
  var snapshotMutations = 0
  // Only the newest evaluation of this script owns the push channels. The
  // init script runs once per document in production; the jsdom harness
  // re-evaluates it against one window, and without this every earlier layer's
  // console wrapper would push the same line again.
  var pushOwner = {}
  window.__cogniaPushOwner = pushOwner

  function sendSentinel(url) {
    if (window.__cogniaPushOwner !== pushOwner) return
    // Tests override `window.__cogniaSignalPush` to capture the payload.
    if (typeof window.__cogniaSignalPush === "function") {
      window.__cogniaSignalPush(url)
      return
    }
    window.location.href = url
  }

  function drainSentinelQueue() {
    if (!sentinelQueue.length) {
      sentinelDraining = false
      return
    }
    sentinelDraining = true
    var next = sentinelQueue.shift()
    try {
      sendSentinel(next)
    } catch {
      // never let push instrumentation break the page
    }
    setTimeout(drainSentinelQueue, 30)
  }

  function enqueueSentinel(url) {
    sentinelQueue.push(url)
    if (!sentinelDraining) drainSentinelQueue()
  }

  /** Cap a batch by entry count and serialized size so the sentinel URL stays small. */
  function capBatch(entries) {
    var out = entries.slice(-PUSH_MAX_ENTRIES)
    while (out.length > 1 && JSON.stringify(out).length > PUSH_MAX_CHARS) out.shift()
    return out
  }

  function flushPush(kind) {
    pushTimers[kind] = null
    var pending = pushPending[kind]
    if (!pending.length) return
    var batch = capBatch(pending)
    pushPending[kind] = []
    var prefix = kind === "console" ? CONSOLE_SENTINEL : NETWORK_SENTINEL
    enqueueSentinel(prefix + encodeURIComponent(JSON.stringify({ entries: batch })))
  }

  function schedulePush(kind, entry) {
    if (!pushEnabled[kind]) return
    pushPending[kind].push(entry)
    if (pushTimers[kind] != null) return
    pushTimers[kind] = setTimeout(function () {
      flushPush(kind)
    }, PUSH_DEBOUNCE_MS)
  }

  /** Nodes the overlay itself paints must never count as a page change. */
  function isOverlayNode(node) {
    var el = node && node.nodeType === 1 ? node : node && node.parentElement
    while (el) {
      if (
        (el.id && String(el.id).indexOf("__cognia") === 0) ||
        (el.hasAttribute && el.hasAttribute("data-cognia-chrome"))
      )
        return true
      el = el.parentElement
    }
    return false
  }

  function flushSnapshotDirty() {
    pushTimers.snapshot = null
    if (!snapshotMutations) return
    snapshotSeq++
    var payload = {
      url: String(window.location.href),
      seq: snapshotSeq,
      mutations: snapshotMutations,
    }
    snapshotMutations = 0
    enqueueSentinel(SNAPSHOT_SENTINEL + encodeURIComponent(JSON.stringify(payload)))
  }

  function onDomMutations(records) {
    if (!pushEnabled.snapshot) return
    var counted = 0
    for (var i = 0; i < records.length; i++) {
      var r = records[i]
      if (
        r.type === "attributes" &&
        (r.attributeName === "data-cognia-ref" || r.attributeName === "data-cognia-secret")
      )
        continue
      if (isOverlayNode(r.target)) continue
      counted++
    }
    if (!counted) return
    snapshotMutations += counted
    if (pushTimers.snapshot != null) return
    pushTimers.snapshot = setTimeout(flushSnapshotDirty, SNAPSHOT_DEBOUNCE_MS)
  }

  var mutationWatch = null
  function installMutationWatch() {
    if (mutationWatch || typeof MutationObserver !== "function") return
    try {
      mutationWatch = new MutationObserver(onDomMutations)
      mutationWatch.observe(document.documentElement || document, {
        childList: true,
        subtree: true,
        attributes: true,
        characterData: true,
      })
    } catch {
      mutationWatch = null
    }
  }

  /** Rust / tests flip individual push channels. */
  function setPushEnabled(json) {
    try {
      var next = typeof json === "string" ? JSON.parse(json) : json
      if (next && typeof next === "object") {
        for (var k in pushEnabled) {
          if (typeof next[k] === "boolean") pushEnabled[k] = next[k]
        }
      }
    } catch {
      // ignore malformed toggles
    }
    return JSON.stringify(pushEnabled)
  }

  // --- Action recording (ADR-0072) -----------------------------------------
  // Capture-phase, passive listeners that observe real user interaction and
  // buffer it as replayable steps. Two constraints shape the design:
  //
  //  - A real navigation destroys this JS context, and the click that triggers
  //    it is usually the most important step in the flow (a login submit). So
  //    the buffer is mirrored to sessionStorage on every step, which survives
  //    same-origin navigation, and restored on re-install. The renderer also
  //    polls and re-arms on `browser://loaded`, covering the cross-origin case
  //    where sessionStorage does not carry over.
  //  - A password's value is NEVER captured, only flagged. Flows persist to
  //    Dexie and the agent export is written into a model prompt.
  //
  // Navigation steps are added by the renderer (it already tracks
  // `browser://navigated`), not here — one detector, not two.
  //
  // One gesture is one step. What the browser adds to it (the click on a label's
  // control, the submit click behind Enter) is not recorded, and typing and
  // scrolling stay open until something else happens or the buffer is read.
  var RECORD_STEPS_KEY = "__cognia_record_steps"
  var RECORD_FLAG_KEY = "__cognia_recording"
  // Marks a field latched as a credential (see `latchSecret`). Named for the
  // `data-cognia-ref` / `data-cognia-chrome` markers this file already stamps.
  var RECORD_SECRET_ATTR = "data-cognia-secret"
  var MAX_RECORD_STEPS = 500
  // Keys worth a step on their own. Plain typing is captured as a single
  // settled fill, so recording every keystroke would bury the flow.
  var RECORDED_BARE_KEYS = [
    "Enter",
    "Tab",
    "Escape",
    "ArrowUp",
    "ArrowDown",
    "ArrowLeft",
    "ArrowRight",
  ]
  // The host keeps the steps of an isolated recording: nothing is buffered here.
  var isolated = !!window.__cogniaIsolatedRecording
  var recordBuf = []
  var recordCount = 0
  var recording = false
  var lastRecordedUrl = null
  // The step still growing. Typing: {url, target, field}. Scrolling: {url,
  // target, box, dx, dy, el, under, last}, see `onRecordWheel`.
  var openStep = null
  // The field recorded last and the value it had. `change` reports it once more.
  var settledField = null
  var settledValue = null
  // The element hovered last, by selector.
  var hoveredSelector = null
  // Set while the browser may still act on a click or key press of its own accord.
  var clickedControl = null
  var clickTask = false
  var keyHeld = false
  // The last wheel turn: what it scrolls, and where the pointer was.
  var wheel = null

  function recordTarget(el) {
    var identity = identityOf(el)
    var target = {
      selector: cssSelector(el),
      role: identity.role,
      name: identity.name,
      domPath: domPath(el) || null,
    }
    var row = rowOf(el)
    if (row) target.row = row
    return target
  }

  function sessionSet(key, value) {
    if (isolated) return
    try {
      window.sessionStorage.setItem(key, value)
    } catch {
      // Storage disabled / full / partitioned: the in-memory buffer still works
      // for this document; only carry-over across a navigation is lost, and the
      // renderer's poll covers most of that.
    }
  }

  function sessionGet(key) {
    if (isolated) return null
    try {
      return window.sessionStorage.getItem(key)
    } catch {
      return null
    }
  }

  function sessionRemove(key) {
    if (isolated) return
    try {
      window.sessionStorage.removeItem(key)
    } catch {
      // Same reasoning as `sessionSet`: storage is best-effort.
    }
  }

  function persistRecord() {
    if (isolated) return
    try {
      sessionSet(RECORD_STEPS_KEY, JSON.stringify(recordBuf))
    } catch {
      // A step that cannot be serialized must not break the page.
    }
  }

  /** Record a finished gesture, after the one that was still open. */
  function pushStep(step) {
    settleOpenStep()
    writeStep(step, String(window.location.href))
  }

  function writeStep(step, url) {
    // Keep the head: the opening steps define the flow, and a run this long is
    // already pathological. Dropping the oldest (pushRing) would silently
    // behead the recording instead of bounding its tail.
    if (!recording || recordCount >= MAX_RECORD_STEPS) return
    // The URL and the interaction share a journal. A delayed host URL
    // notification cannot move an interaction ahead of its own route.
    if (url !== lastRecordedUrl) {
      lastRecordedUrl = url
      journalStep({ act: "navigate", url: url })
    }
    journalStep(step)
    persistRecord()
  }

  function journalStep(step) {
    if (recordCount >= MAX_RECORD_STEPS) return
    recordCount++
    step.at = ++tick
    if (!isolated) recordBuf.push(step)
    else if (window.__cogniaRecordStep) window.__cogniaRecordStep(JSON.stringify(step))
  }

  /** Write down the typing or scrolling that is still open. */
  function settleOpenStep() {
    var step = openStep
    openStep = null
    if (!step) return
    if (step.field) recordField(step.field, step.target, step.url)
    else recordScroll(step)
  }

  /**
   * True while the field *currently* looks like a credential. This is a
   * point-in-time read and is never enough on its own — see `isSecretField`.
   *
   * `autocomplete` is a space-separated, case-insensitive token list
   * ("section-blue current-password"), so it is matched per token rather than
   * as a whole string.
   */
  function isCredentialish(el) {
    var tag = el.tagName.toLowerCase()
    if (tag !== "input" && tag !== "textarea") return false
    if ((el.getAttribute("type") || "").toLowerCase() === "password") return true
    var tokens = (el.getAttribute("autocomplete") || "").toLowerCase().split(/\s+/)
    for (var i = 0; i < tokens.length; i++) {
      if (
        tokens[i] === "current-password" ||
        tokens[i] === "new-password" ||
        tokens[i] === "one-time-code"
      )
        return true
    }
    var descriptor = [
      el.getAttribute("name") || "",
      el.getAttribute("id") || "",
      el.getAttribute("aria-label") || "",
      el.getAttribute("placeholder") || "",
    ].join(" ")
    return SECRET_FIELD_RE.test(descriptor)
  }

  function installCredentialMaskStyle() {
    if (document.getElementById("__cognia-credential-mask")) return
    var style = document.createElement("style")
    style.id = "__cognia-credential-mask"
    style.setAttribute("data-cognia-chrome", "1")
    style.textContent =
      "input[" + RECORD_SECRET_ATTR + '="1"]{-webkit-text-security:disc!important}'
    appendWhenRooted(style)
  }

  /**
   * Append to the head (else the root element), or as soon as there is one.
   * Chromium runs init scripts before the document has a root element (the
   * system webviews do not), and a throw here would abort the whole install.
   */
  function appendWhenRooted(node) {
    var parent = document.head || document.documentElement
    if (parent) {
      parent.appendChild(node)
      return
    }
    document.addEventListener(
      "DOMContentLoaded",
      function () {
        var late = document.head || document.documentElement
        if (late && !node.parentNode) late.appendChild(node)
      },
      { once: true }
    )
  }

  /**
   * Latch a credential field as secret for the life of the document.
   *
   * Secrecy is a property of the FIELD, not of one event: `change` fires on
   * BLUR, and by then a reveal toggle has already set `type="text"` (which
   * reflects to the attribute), so a point-in-time read at `change` sees an
   * ordinary text input holding the real password.
   *
   * The latch is a marker attribute rather than a `WeakSet` because this file
   * is injected verbatim into arbitrary pages and must stay ES5-safe; it also
   * matches the `data-cognia-ref` / `data-cognia-chrome` convention already
   * used here, and rides on the element so every closure agrees (the recording
   * listeners install once, but `isSecretField` may be called from another).
   */
  function latchSecret(el) {
    if (!el || el.nodeType !== 1 || !el.setAttribute) return
    if (!isCredentialish(el)) return
    try {
      el.setAttribute(RECORD_SECRET_ATTR, "1")
    } catch {
      // A frozen/exotic element must not break the page; `isSecretField` still
      // falls back to the live read below.
    }
  }

  /** Latch on the earliest signal we get, while the field is still masked. */
  function onRecordSecretProbe(e) {
    latchSecret(e.target)
  }

  function isSecretField(el) {
    if (!el || el.nodeType !== 1 || !el.getAttribute) return false
    // Once secret, always secret — the latch outlives any later reveal.
    if (el.getAttribute(RECORD_SECRET_ATTR)) return true
    return isCredentialish(el)
  }

  function modifiersOf(e) {
    var mods = []
    if (e.ctrlKey) mods.push("ctrl")
    if (e.shiftKey) mods.push("shift")
    if (e.altKey) mods.push("alt")
    if (e.metaKey) mods.push("meta")
    return mods
  }

  function onRecordClick(e) {
    // Select mode owns the click and cancels it — a pick is not an interaction.
    if (!recording || active) return
    var el = targetAt(e)
    if (!el) return
    // The browser's own click after a key press (submit button, radio group)
    // or after a click on a label, and one a page script makes in between.
    if ((!e.detail && (keyHeld || clickTask)) || (clickedControl && el === clickedControl)) return
    showClickPointer(e, el)
    clickTask = true
    var label = el.closest ? el.closest("label") : null
    clickedControl = label && label.control !== el ? label.control : null
    setTimeout(endClickTask, 0)
    var tag = el.tagName.toLowerCase()
    // A <select> reports its outcome through `change`; recording the click too
    // would replay as "open the dropdown" and then fight the select step.
    if (tag === "select" || tag === "option") return
    var step = { act: "click", target: recordTarget(el) }
    var mods = modifiersOf(e)
    if (mods.length) step.modifiers = mods
    pushStep(step)
  }

  function endClickTask() {
    clickTask = false
    clickedControl = null
  }

  function showClickPointer(e, el) {
    var x = Number(e.clientX) || 0
    var y = Number(e.clientY) || 0
    if (!x && !y && el.getBoundingClientRect) {
      var rect = el.getBoundingClientRect()
      x = Math.round(rect.left + rect.width / 2)
      y = Math.round(rect.top + rect.height / 2)
    }
    var previous = document.getElementById("__cognia-click-pointer")
    if (previous && previous.parentNode) previous.parentNode.removeChild(previous)
    var pointer = document.createElement("div")
    pointer.id = "__cognia-click-pointer"
    pointer.setAttribute("data-cognia-chrome", "1")
    var style = pointer.style
    style.position = "fixed"
    style.left = x + "px"
    style.top = y + "px"
    style.width = "18px"
    style.height = "18px"
    style.marginLeft = "-9px"
    style.marginTop = "-9px"
    style.border = "2px solid #ef4444"
    style.borderRadius = "9999px"
    style.background = "rgba(239,68,68,.18)"
    style.boxShadow = "0 0 0 4px rgba(239,68,68,.12)"
    style.pointerEvents = "none"
    style.zIndex = "2147483647"
    style.transition = "transform 180ms ease-out, opacity 420ms ease-out"
    ;(document.body || document.documentElement).appendChild(pointer)
    ;(
      window.requestAnimationFrame ||
      function (cb) {
        return setTimeout(cb, 0)
      }
    )(function () {
      pointer.style.transform = "scale(1.7)"
      pointer.style.opacity = "0"
    })
    setTimeout(function () {
      if (pointer.parentNode) pointer.parentNode.removeChild(pointer)
    }, 520)
  }

  // Its two clicks were recorded, and perhaps read, as they happened.
  // `appendSteps` in lib/browser/recording/protocol.ts folds them into this one.
  function onRecordDoubleClick(e) {
    if (!recording || active) return
    var el = targetAt(e)
    if (!el) return
    var step = { act: "double_click", target: recordTarget(el) }
    var mods = modifiersOf(e)
    if (mods.length) step.modifiers = mods
    pushStep(step)
  }

  function onRecordHover(e) {
    if (!recording || active) return
    // The page moved under a pointer that stayed where it was.
    if (wheel && e.clientX === wheel.x && e.clientY === wheel.y) return
    var el = targetAt(e)
    if (!el) return
    var target = recordTarget(el)
    if (target.selector === hoveredSelector) return
    hoveredSelector = target.selector
    pushStep({ act: "hover", target: target })
  }

  function pageBox() {
    return document.scrollingElement || document.documentElement
  }

  /** Whether a wheel turn of `delta` along "X" or "Y" moves `box`. */
  function canScroll(box, axis, delta) {
    if (!delta) return false
    var overflow = window.getComputedStyle(box)["overflow" + axis]
    if (box !== pageBox()) {
      if (!/auto|scroll|overlay/.test(overflow)) return false
    } else if (document.body && !/hidden|clip/.test(overflow)) {
      overflow = window.getComputedStyle(document.body)["overflow" + axis]
    }
    if (/hidden|clip/.test(overflow)) return false
    var at = axis === "Y" ? box.scrollTop : box.scrollLeft
    var shown = axis === "Y" ? box.clientHeight : box.clientWidth
    var whole = axis === "Y" ? box.scrollHeight : box.scrollWidth
    // Fractional positions stop short of the end by less than a pixel.
    return delta < 0 ? at !== 0 : at + shown < whole - 1
  }

  /** The innermost box on the event's path that the wheel moves, or null. */
  function scrollBoxOf(e, dx, dy) {
    var path = e.composedPath()
    for (var i = 0; i < path.length; i++) {
      var node = path[i]
      if (node.nodeType !== 1 || node === document.body || node === document.documentElement)
        continue
      if (canScroll(node, "Y", dy) || canScroll(node, "X", dx))
        // No selector reaches into a shadow tree.
        return node.getRootNode() === document ? node : null
    }
    var page = pageBox()
    return canScroll(page, "Y", dy) || canScroll(page, "X", dx) ? page : null
  }

  function onRecordWheel(e) {
    // With ctrl the wheel zooms.
    if (!recording || active || e.ctrlKey) return
    var el = targetAt(e)
    var unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? window.innerHeight : 1
    var dx = (Number(e.deltaX) || 0) * unit
    var dy = (Number(e.deltaY) || 0) * unit
    if (!el || (!dx && !dy)) return
    // A box that started scrolling keeps the wheel until it rests.
    var latched = wheel && wheel.box && e.timeStamp - wheel.time < 500 && wheel.box.contains(el)
    var box = latched ? wheel.box : scrollBoxOf(e, dx, dy)
    wheel = { box: box, time: e.timeStamp, x: e.clientX, y: e.clientY }
    var open = openStep && openStep.last ? openStep : null
    if (
      !open ||
      open.el !== el ||
      (open.box !== box && !open.last.defaultPrevented) ||
      open.dx * dx < 0 ||
      open.dy * dy < 0
    ) {
      settleOpenStep()
      open = openStep = {
        url: String(window.location.href),
        target:
          box === pageBox()
            ? { selector: ":root", role: null, name: null, domPath: null }
            : box && recordTarget(box),
        under: recordTarget(el),
        el: el,
        box: box,
        dx: 0,
        dy: 0,
      }
    }
    if (!box || canScroll(box, "X", dx)) open.dx += dx
    if (!box || canScroll(box, "Y", dy)) open.dy += dy
    open.last = e
  }

  function recordScroll(open) {
    // A page that cancels the wheel (a map, a slider) handles it on its own.
    // Replay then turns the wheel too, and that happens where the pointer is.
    var target = open.last.defaultPrevented ? null : open.target
    if (!target && open.under.selector !== hoveredSelector) {
      hoveredSelector = open.under.selector
      writeStep({ act: "hover", target: open.under }, open.url)
    }
    var turns = [
      [open.dy, open.dy < 0 ? "up" : "down"],
      [open.dx, open.dx < 0 ? "left" : "right"],
    ]
    for (var i = 0; i < turns.length; i++) {
      var amount = Math.round(Math.abs(turns[i][0]))
      if (!amount) continue
      var step = { act: "scroll", direction: turns[i][1], amount: amount }
      if (target) step.target = target
      writeStep(step, open.url)
    }
  }

  /** A field whose typing is worth a step: its value, or the fact that it is secret. */
  function isTypedField(el) {
    if (!el || el.nodeType !== 1) return false
    var tag = el.tagName.toLowerCase()
    // Checkbox and radio state is carried by the click step. A file input is
    // not replayable at all: synthetic events are isTrusted:false so the picker
    // rejects them (ADR-0055 §Phase-1 limits).
    return tag === "textarea" || (tag === "input" && !TEXTLESS_INPUT.test(el.type))
  }

  function onRecordInput(e) {
    latchSecret(e.target)
    if (!recording || !isTypedField(e.target)) return
    if (openStep && openStep.field === e.target) return
    settleOpenStep()
    openStep = {
      url: String(window.location.href),
      target: recordTarget(e.target),
      field: e.target,
    }
  }

  function recordField(el, target, url) {
    var secret = isSecretField(el)
    var value = secret ? "" : String(el.value == null ? "" : el.value)
    settledField = el
    settledValue = value
    var step = { act: "fill", target: target, value: value }
    if (secret) step.secret = true
    writeStep(step, url)
  }

  function onRecordChange(e) {
    if (!recording) return
    var el = e.target
    if (!el || el.nodeType !== 1) return
    if (el.tagName.toLowerCase() === "select") {
      pushStep({
        act: "select",
        target: recordTarget(el),
        value: String(el.value == null ? "" : el.value),
      })
      return
    }
    if (!isTypedField(el)) return
    var typed = openStep && openStep.field === el
    settleOpenStep()
    if (typed) return
    if (el === settledField && (isSecretField(el) || el.value === settledValue)) return
    recordField(el, recordTarget(el), String(window.location.href))
  }

  function onRecordKeyDown(e) {
    if (!recording || active) return
    keyHeld = false
    var key = e.key
    // While an input method composes, Enter and the arrows belong to it.
    if (!key || e.isComposing || e.keyCode === 229) return
    // Printable chords can be AltGr password characters. Shadow DOM can
    // retarget the event to an opaque host, so never record their payload.
    // Text edits are recorded as a fill; named keys remain replayable.
    if (key.length === 1 || RECORDED_BARE_KEYS.indexOf(key) === -1) return
    var el = e.target
    // A <select> reports what the key chose through `change`.
    if (el && el.nodeType === 1 && el.tagName.toLowerCase() === "select" && key !== "Tab") return
    keyHeld = true
    var step = { act: "press_key", key: modifiersOf(e).concat([key]).join("+") }
    if (el && el.nodeType === 1) step.target = recordTarget(el)
    pushStep(step)
  }

  /** A released key or a new press: whatever clicks next, a person clicks. */
  function onRecordGestureEnd() {
    keyHeld = false
    endClickTask()
  }

  /** Begin a fresh take, discarding anything buffered. */
  function startRecord() {
    recording = true
    lastRecordedUrl = String(window.location.href)
    recordBuf = []
    recordCount = 0
    openStep = settledField = settledValue = hoveredSelector = wheel = null
    keyHeld = false
    endClickTask()
    sessionSet(RECORD_FLAG_KEY, "1")
    persistRecord()
  }

  /**
   * Re-arm without discarding the buffer. The renderer calls this on
   * `browser://loaded`, which fires for BOTH kinds of navigation:
   *  - same-origin: `restoreRecord` already re-armed and restored the buffer,
   *    so this is a no-op — using `startRecord` here would wipe the click that
   *    caused the navigation, the most important step in the flow.
   *  - cross-origin: sessionStorage did not carry over, so the fresh document
   *    is disarmed with an empty buffer and this is what re-arms it.
   */
  function resumeRecord() {
    recording = true
    sessionSet(RECORD_FLAG_KEY, "1")
  }

  function stopRecord() {
    settleOpenStep()
    recording = false
    sessionSet(RECORD_FLAG_KEY, "0")
    // Take the mirror down with the take. `FlowRecorder.stop()` drains before
    // calling this, but `poll()` swallows its errors, so a stop against a dead
    // JS context would otherwise leave the steps parked in the VISITED SITE's
    // own sessionStorage for the rest of the tab session. This does not fight
    // `drainRecord`/`persistRecord`: they re-mirror `recordBuf`, which is left
    // intact here, so a drain after a stop still returns its steps.
    sessionRemove(RECORD_STEPS_KEY)
  }

  function drainRecord() {
    settleOpenStep()
    var copy = recordBuf.slice()
    recordBuf.length = 0
    recordCount = 0
    persistRecord()
    return JSON.stringify(copy)
  }

  /** Re-arm after a navigation replaced this document (same-origin only). */
  function restoreRecord() {
    if (sessionGet(RECORD_FLAG_KEY) !== "1") return
    recording = true
    var raw = sessionGet(RECORD_STEPS_KEY)
    if (!raw) return
    try {
      var parsed = JSON.parse(raw)
      if (parsed && parsed.length) recordBuf = parsed
      recordCount = recordBuf.length
    } catch {
      // Corrupt buffer: start clean rather than failing to install.
    }
  }

  if (!isolated) {
    if (!runtimeDiagnostics) {
      installConsoleHook()
      installNetworkHook()
      installXhrHook()
      // ADR-0127: DOM-change watcher behind the `browser://snapshot` push. Per
      // document like the load hook (a real navigation resets `window`).
      installMutationWatch()
      // The nav hooks patch window/document-wide state (window.open, history,
      // a document click listener), so guard them separately: the jsdom test
      // harness re-evaluates this file against the same window. Chromium owns
      // real popups/tabs and navigation events via Playwright, so only the
      // single-view embedded WebView rewrites window.open / target="_blank".
      if (!window.__cogniaNavPlumbingInstalled) {
        window.__cogniaNavPlumbingInstalled = true
        installWindowOpenHook()
        installHistoryHook()
        document.addEventListener("click", onBlankLinkClick, false)
      }
      // Load-complete reporting is per-document (a real navigation resets `window`),
      // so it self-guards separately from the persistent nav-plumbing flag above.
      installLoadHook()
    }
  }

  // Recording listeners are document-wide, so they need the same re-eval guard
  // as the nav plumbing (the jsdom suite evaluates this file against one
  // window). `restoreRecord` runs unguarded: on a real navigation the whole
  // IIFE re-runs against a fresh window and must re-arm from sessionStorage.
  if (!window.__cogniaRecordInstalled) {
    window.__cogniaRecordInstalled = true
    installCredentialMaskStyle()
    document.addEventListener("click", onRecordClick, true)
    document.addEventListener("dblclick", onRecordDoubleClick, true)
    document.addEventListener("mouseover", onRecordHover, true)
    document.addEventListener("wheel", onRecordWheel, { capture: true, passive: true })
    document.addEventListener("change", onRecordChange, true)
    document.addEventListener("keydown", onRecordKeyDown, true)
    document.addEventListener("keyup", onRecordGestureEnd, true)
    document.addEventListener("mousedown", onRecordGestureEnd, true)
    // Latch credential fields EARLY: `change` fires on blur, by which point a
    // reveal toggle has already made the field look like plain text. `input`
    // fires per keystroke while it is still masked, and `focusin` catches a
    // field revealed before the first keystroke.
    document.addEventListener("input", onRecordInput, true)
    document.addEventListener("focusin", onRecordSecretProbe, true)
    // The last chance for typing or scrolling that nothing followed.
    window.addEventListener("pagehide", settleOpenStep, true)
  }
  restoreRecord()
  if (!isolated) restoreSelectionBuffer()

  // -----------------------------------------------------------------------
  // Find-in-page. Highlights matches with the CSS Custom Highlight API when
  // available (zero DOM mutation), falling back to <mark> wrapping on older
  // engines / jsdom. Shared by the embedded webview (browser_embed_evaluate)
  // and the remote Chromium runtime (page.evaluate) — dependency-free, returns
  // a plain `{matches, index}` object (index is 0-based).
  // -----------------------------------------------------------------------
  var FIND_HL = "cognia-find"
  var FIND_HL_CURRENT = "cognia-find-current"
  var findQuery = ""
  var findMatchCase = false
  var findRanges = []
  var findMarks = []
  var findIndex = -1
  var findStyleEl = null

  function findSupportsHighlight() {
    return (
      typeof CSS !== "undefined" && CSS && CSS.highlights && typeof window.Highlight === "function"
    )
  }

  function ensureFindStyle() {
    if (findStyleEl && findStyleEl.parentNode) return
    findStyleEl = document.createElement("style")
    findStyleEl.setAttribute("data-cognia-chrome", "find")
    findStyleEl.textContent =
      "::highlight(" +
      FIND_HL +
      "){background:#fde68a;color:#111}::highlight(" +
      FIND_HL_CURRENT +
      "){background:#f59e0b;color:#111}mark[data-cognia-find]{background:#fde68a;color:#111}" +
      "mark[data-cognia-find-current]{background:#f59e0b;color:#111}"
    ;(document.head || document.documentElement).appendChild(findStyleEl)
  }

  function isFindableTextNode(node) {
    if (!node || node.nodeType !== 3 || !node.nodeValue) return false
    var parent = node.parentNode
    if (!parent || parent.nodeType !== 1) return false
    var tag = parent.tagName ? parent.tagName.toLowerCase() : ""
    if (tag === "script" || tag === "style" || tag === "noscript") return false
    return !isChromeNode(parent)
  }

  function collectFindTextNodes() {
    var nodes = []
    var root = document.body || document.documentElement
    if (!root || typeof document.createTreeWalker !== "function") return nodes
    var walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, null)
    var node
    while ((node = walker.nextNode())) {
      if (isFindableTextNode(node)) nodes.push(node)
    }
    return nodes
  }

  function findOccurrences(haystack, needle, matchCase) {
    var hay = matchCase ? haystack : haystack.toLowerCase()
    var ndl = matchCase ? needle : needle.toLowerCase()
    var out = []
    if (!ndl) return out
    var from = 0
    var at
    while ((at = hay.indexOf(ndl, from)) >= 0) {
      out.push(at)
      from = at + ndl.length
    }
    return out
  }

  function buildFindRanges(query, matchCase) {
    var ranges = []
    var textNodes = collectFindTextNodes()
    for (var i = 0; i < textNodes.length; i++) {
      var node = textNodes[i]
      var positions = findOccurrences(node.nodeValue, query, matchCase)
      for (var p = 0; p < positions.length; p++) {
        try {
          var range = document.createRange()
          range.setStart(node, positions[p])
          range.setEnd(node, positions[p] + query.length)
          ranges.push(range)
        } catch {}
      }
    }
    return ranges
  }

  function buildFindMarks(query, matchCase) {
    var marks = []
    var textNodes = collectFindTextNodes()
    for (var i = 0; i < textNodes.length; i++) {
      var node = textNodes[i]
      var text = node.nodeValue
      var positions = findOccurrences(text, query, matchCase)
      if (!positions.length) continue
      var parent = node.parentNode
      if (!parent) continue
      var fragment = document.createDocumentFragment()
      var cursor = 0
      for (var p = 0; p < positions.length; p++) {
        var start = positions[p]
        if (start > cursor) {
          fragment.appendChild(document.createTextNode(text.slice(cursor, start)))
        }
        var mark = document.createElement("mark")
        mark.setAttribute("data-cognia-find", "1")
        mark.textContent = text.slice(start, start + query.length)
        fragment.appendChild(mark)
        marks.push(mark)
        cursor = start + query.length
      }
      if (cursor < text.length) fragment.appendChild(document.createTextNode(text.slice(cursor)))
      parent.replaceChild(fragment, node)
    }
    return marks
  }

  function unwrapFindMarks() {
    var marks = document.querySelectorAll("mark[data-cognia-find]")
    for (var i = 0; i < marks.length; i++) {
      var mark = marks[i]
      var parent = mark.parentNode
      if (!parent) continue
      parent.replaceChild(document.createTextNode(mark.textContent || ""), mark)
      if (parent.normalize) parent.normalize()
    }
  }

  function scrollFindIntoView(target) {
    try {
      var el =
        target.nodeType === 1
          ? target
          : target.startContainer
            ? target.startContainer.nodeType === 1
              ? target.startContainer
              : target.startContainer.parentElement
            : null
      if (el && el.scrollIntoView) el.scrollIntoView({ block: "center", inline: "nearest" })
    } catch {}
  }

  function findCount() {
    return findSupportsHighlight() ? findRanges.length : findMarks.length
  }

  function applyFindHighlight() {
    ensureFindStyle()
    if (findSupportsHighlight()) {
      var all = new window.Highlight()
      for (var i = 0; i < findRanges.length; i++) all.add(findRanges[i])
      CSS.highlights.set(FIND_HL, all)
      CSS.highlights.delete(FIND_HL_CURRENT)
      if (findIndex >= 0 && findRanges[findIndex]) {
        var current = new window.Highlight()
        current.add(findRanges[findIndex])
        CSS.highlights.set(FIND_HL_CURRENT, current)
        scrollFindIntoView(findRanges[findIndex])
      }
    } else {
      for (var m = 0; m < findMarks.length; m++) {
        findMarks[m].removeAttribute("data-cognia-find-current")
      }
      if (findIndex >= 0 && findMarks[findIndex]) {
        findMarks[findIndex].setAttribute("data-cognia-find-current", "1")
        scrollFindIntoView(findMarks[findIndex])
      }
    }
  }

  function clearFindHighlights() {
    try {
      if (findSupportsHighlight() && CSS.highlights) {
        CSS.highlights.delete(FIND_HL)
        CSS.highlights.delete(FIND_HL_CURRENT)
      }
    } catch {}
    unwrapFindMarks()
  }

  function find(query, options) {
    try {
      query = query == null ? "" : String(query)
      options = options || {}
      var matchCase = !!options.matchCase
      var forward = options.forward !== false
      if (!query) {
        findClear()
        return { matches: 0, index: 0 }
      }
      if (query === findQuery && matchCase === findMatchCase && findCount() > 0) {
        var n = findCount()
        findIndex = (findIndex + (forward ? 1 : -1) + n) % n
        applyFindHighlight()
        return { matches: n, index: findIndex }
      }
      clearFindHighlights()
      findQuery = query
      findMatchCase = matchCase
      if (findSupportsHighlight()) {
        findRanges = buildFindRanges(query, matchCase)
        findMarks = []
      } else {
        findMarks = buildFindMarks(query, matchCase)
        findRanges = []
      }
      var total = findCount()
      findIndex = total ? 0 : -1
      applyFindHighlight()
      return { matches: total, index: total ? findIndex : 0 }
    } catch (error) {
      return { matches: 0, index: 0, error: String(error) }
    }
  }

  function findClear() {
    clearFindHighlights()
    findQuery = ""
    findMatchCase = false
    findRanges = []
    findMarks = []
    findIndex = -1
    return { matches: 0, index: 0 }
  }

  // ---- Browser Adjust -------------------------------------------------------
  // previewId -> { element, styles, text } so every preview can be undone.
  var adjustPreviews = {}
  var ADJUST_STYLES = ["font", "padding", "color"]

  function restoreAdjust(entry) {
    if (!entry.element || !document.contains(entry.element)) return
    for (var i = 0; i < ADJUST_STYLES.length; i++) {
      entry.element.style[ADJUST_STYLES[i]] = entry.styles[ADJUST_STYLES[i]]
    }
    if (entry.text !== null) entry.element.textContent = entry.text
  }

  function adjustString(value) {
    return typeof value === "string" ? value : undefined
  }

  function adjust(action, json) {
    try {
      var input = JSON.parse(json)
      var previewId = input && typeof input.previewId === "string" ? input.previewId : ""
      if (!previewId) throw new Error("missing previewId")
      var previous = Object.prototype.hasOwnProperty.call(adjustPreviews, previewId)
        ? adjustPreviews[previewId]
        : null
      if (action === "revert") {
        if (previous) restoreAdjust(previous)
        delete adjustPreviews[previewId]
        return JSON.stringify({ ok: true, error: null, reverted: !!previous })
      }
      if (action !== "preview") throw new Error("unknown adjust action: " + String(action))
      // A new preview replaces the last one for this id, never stacks on it.
      if (previous) restoreAdjust(previous)
      delete adjustPreviews[previewId]
      var element =
        typeof input.selector === "string" ? document.querySelector(input.selector) : null
      if (!element) throw new Error("selected element is no longer available")
      var draft = input.draft && typeof input.draft === "object" ? input.draft : {}
      var computed = window.getComputedStyle(element)
      var styles = {}
      for (var i = 0; i < ADJUST_STYLES.length; i++) {
        styles[ADJUST_STYLES[i]] = element.style[ADJUST_STYLES[i]]
      }
      var changes = []
      var font = adjustString(draft.font)
      if (font) {
        changes.push({ property: "font", cssProperty: "font", before: computed.font, after: font })
        element.style.font = font
      }
      var spacing = adjustString(draft.spacing)
      if (spacing) {
        changes.push({
          property: "spacing",
          cssProperty: "padding",
          before: computed.padding,
          after: spacing,
        })
        element.style.padding = spacing
      }
      var color = adjustString(draft.color)
      if (color) {
        changes.push({
          property: "color",
          cssProperty: "color",
          before: computed.color,
          after: color,
        })
        element.style.color = color
      }
      var text = adjustString(draft.text)
      var originalText = text !== undefined ? element.textContent : null
      if (text !== undefined) {
        changes.push({ property: "text", before: element.textContent || "", after: text })
        element.textContent = text
      }
      adjustPreviews[previewId] = { element: element, styles: styles, text: originalText }
      return JSON.stringify({ ok: true, error: null, changes: changes })
    } catch (error) {
      return JSON.stringify({ ok: false, error: String((error && error.message) || error) })
    }
  }

  // Rust drives select mode via `webview.eval("window.__cogniaSetSelectMode(true)")`.
  window.__cogniaSetSelectMode = setSelectMode
  // React clears the post-selection panel (comment cancelled / sent) and pushes
  // localized toggle labels through these (see src-tauri/src/browser/embedded.rs).
  window.__cogniaClearSelection = function () {
    clearSelection()
    selectionBuffer = []
    persistSelectionBuffer()
  }
  window.__cogniaSetPanelLabels = function (json) {
    setPanelLabels(json)
  }
  window.__cogniaSnapshot = safeSnapshot
  window.__cogniaAct = safeAct
  // ADR-0201 autofill. Both return JSON strings (eval_with_callback only
  // marshals strings reliably) and never include a field value. They are
  // defined non-writable and non-configurable so a page script cannot swap in
  // its own `__cogniaFillLogin` to receive the password Rust passes (Rust's
  // fill script also checks the page origin itself before calling it). If a
  // page defined the name first, the define fails and the page's value stays:
  // Rust's own origin check still refuses a foreign origin.
  function defineLocked(name, fn) {
    try {
      Object.defineProperty(window, name, {
        value: fn,
        writable: false,
        configurable: false,
        enumerable: false,
      })
    } catch {
      // Already defined non-configurably (an earlier install of this overlay
      // in the same document); keep that one.
    }
  }
  // Recording runs after human typing, when arbitrary evaluate is forbidden.
  // Keep these fixed closures immutable so a visited page cannot replace a
  // drain/ref helper with a function that reads credentials instead.
  defineLocked("__cogniaRecordingControl", function (action) {
    if (action === "start") startRecord()
    else if (action === "resume") resumeRecord()
    else if (action === "stop") stopRecord()
    else if (action === "drain") return drainRecord()
    else throw new Error("Unsupported recording action")
    return "1"
  })
  defineLocked("__cogniaRecordedRefFor", refFor)
  defineLocked("__cogniaDetectLogin", function () {
    try {
      return JSON.stringify(detectLogin())
    } catch (error) {
      return JSON.stringify({ forms: [], error: String(error) })
    }
  })
  defineLocked("__cogniaFillLogin", function (username, password, expectedOrigin) {
    try {
      return JSON.stringify(fillLogin(username, password, expectedOrigin))
    } catch {
      // Never echo the error: a page-thrown message could quote the value.
      return JSON.stringify({ filled: false, username: null, reason: "fill_failed" })
    }
  })
  window.__cogniaHasText = function (text) {
    return hasText(text)
  }
  window.__cogniaHasSelector = function (selector) {
    return hasSelector(selector)
  }
  // In-flight + completed request counters as a JSON string (eval_with_callback
  // can only marshal strings reliably across WKWebView/WebView2).
  window.__cogniaNetworkState = function () {
    return JSON.stringify({ pending: pendingRequests, completed: netCompleted })
  }
  window.__cogniaDrainConsole = function () {
    try {
      return drain(consoleBuf)
    } catch {
      return "[]"
    }
  }
  window.__cogniaDrainNetwork = function () {
    try {
      return drain(networkBuf)
    } catch {
      return "[]"
    }
  }
  // ADR-0127: Rust flips push channels (`{"console":bool,"network":bool,"snapshot":bool}`).
  window.__cogniaSetPushEnabled = setPushEnabled
  // Recording control + drain (ADR-0072). All return strings: eval_with_callback
  // only marshals strings reliably across WKWebView/WebView2.
  window.__cogniaStartRecord = function () {
    try {
      startRecord()
      return "1"
    } catch {
      return "0"
    }
  }
  window.__cogniaResumeRecord = function () {
    try {
      resumeRecord()
      return "1"
    } catch {
      return "0"
    }
  }
  window.__cogniaStopRecord = function () {
    try {
      stopRecord()
      return "1"
    } catch {
      return "0"
    }
  }
  window.__cogniaDrainRecord = function () {
    try {
      return drainRecord()
    } catch {
      return "[]"
    }
  }
  window.__cogniaGetSelection = function () {
    return drainSelection()
  }
  window.__cogniaSelectionForRef = function (ref) {
    try {
      var el = refMap[ref]
      if (!el || !document.contains(el)) {
        return JSON.stringify({
          ok: false,
          error: "Unknown or stale ref: " + String(ref),
          selection: null,
        })
      }
      return JSON.stringify({ ok: true, error: null, selection: buildPayload(el, 1) })
    } catch (error) {
      return JSON.stringify({ ok: false, error: String(error), selection: null })
    }
  }
  window.__cogniaSetFrozen = function (on) {
    try {
      if (on) {
        freezePage()
        return settleFrozenFrame()
      }
      unfreezePage()
      return frozenEnvelope(true, null)
    } catch (error) {
      return frozenEnvelope(false, String(error))
    }
  }
  /** Recorded target → snapshot ref for replay; "" when nothing matches. */
  window.__cogniaRefFor = refFor
  // Find-in-page (returns {matches, index}); shared by embedded + remote paths.
  window.__cogniaFind = function (query, options) {
    return find(query, options)
  }
  window.__cogniaFindClear = function () {
    return findClear()
  }
  // Browser Adjust: preview / revert inline font, padding, color and text on
  // one element. Both engines call this with a JSON argument (the embedded
  // webview through its evaluate bridge, local Chromium through a dedicated
  // runtime op) and get a JSON string back.
  window.__cogniaAdjust = function (action, json) {
    return adjust(action, json)
  }
  window.__cogniaSetOfMark = function (on, labelMap) {
    return setOfMark(on, labelMap)
  }
  window.__cogniaActAt = function (x, y, action, argsJson) {
    return actAt(x, y, action, argsJson)
  }
  // Pure helpers exposed for unit tests (and debugging).
  window.__cogniaOverlay = {
    // Frozen by the Browser Companion's negotiated agent profile.
    abi: 1,
    cssSelector: cssSelector,
    domPath: domPath,
    buildPayload: buildPayload,
    buildAreaPayload: buildAreaPayload,
    applySelectionBudget: applySelectionBudget,
    intersects: intersects,
    marqueeTargets: marqueeTargets,
    buildTextSelection: buildTextSelection,
    drainSelection: drainSelection,
    restoreSelection: restoreSelectionBuffer,
    snapshot: buildSnapshot,
    setOfMark: setOfMark,
    actAt: actAt,
    isAgentSecretField: isAgentSecretField,
    detectLogin: detectLogin,
    fillLogin: fillLogin,
    hasText: hasText,
    hasSelector: hasSelector,
    refFor: refFor,
    find: find,
    findClear: findClear,
    parseKeyChord: parseKeyChord,
    networkState: function () {
      return { pending: pendingRequests, completed: netCompleted }
    },
    resolveRef: function (ref) {
      return refMap[ref] || null
    },
    installNetworkHook: installNetworkHook,
    installXhrHook: installXhrHook,
    // ADR-0127 push channels (exposed for unit tests).
    flushPush: flushPush,
    flushSnapshotDirty: flushSnapshotDirty,
    onDomMutations: onDomMutations,
    setPushEnabled: setPushEnabled,
    pushSentinels: {
      console: CONSOLE_SENTINEL,
      network: NETWORK_SENTINEL,
      snapshot: SNAPSHOT_SENTINEL,
    },
    isActive: function () {
      return active
    },
    // Component-aware enrichment + info panel (exposed for unit tests).
    componentInfo: componentInfo,
    displayNameOf: displayNameOf,
    shallowProps: shallowProps,
    readSourceHint: readSourceHint,
    showSelection: showSelection,
    clearSelection: clearSelection,
    setPanelLabels: setPanelLabels,
    freeze: freezePage,
    unfreeze: unfreezePage,
    isFrozen: function () {
      return frozen
    },
    selectedElement: function () {
      return selectedEls[0] || null
    },
    selectedElements: function () {
      return selectedEls.slice()
    },
    selectedPayloads: function () {
      return selectedPayloads.slice()
    },
    absoluteHttpUrl: absoluteHttpUrl,
    navTo: navTo,
    makeWindowStub: makeWindowStub,
    scheduleNavReport: scheduleNavReport,
    signalLoaded: signalLoaded,
    installLoadHook: installLoadHook,
    // Action recording (exposed for unit tests).
    recordTarget: recordTarget,
    startRecord: startRecord,
    resumeRecord: resumeRecord,
    stopRecord: stopRecord,
    drainRecord: drainRecord,
    restoreRecord: restoreRecord,
    isRecording: function () {
      return recording
    },
    recordedSteps: function () {
      return recordBuf.slice()
    },
  }
})()
