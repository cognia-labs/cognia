// Pure SVG art generators for the built-in Glacier Winter ("Antigravity Ice &
// Snow") composer decoration: dendritic crystalline corner frost (top-right &
// bottom-left) and the undulating cubic-Bezier top-rim snowdrift cap, in paired
// dark (Glacier Onyx) and light (Alabaster Frost) variants.
//
// Zero `<script>` or event handlers — safe `data:image/svg+xml` strings with
// explicit `width` and `height` attributes so every engine (Chromium, WKWebView,
// Android WebView) decodes them cleanly with no network fetches.

function encodeSvgDataUrl(svg: string): string {
  const compact = svg.replace(/\s+/g, " ").trim()
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(compact)}`
}

export function buildGlacierCornerTopRightSvg(variant: "light" | "dark"): string {
  const isDark = variant === "dark"
  const ice = isDark ? "#8be0ff" : "#0284c7"
  const mistStart = isDark ? "0.22" : "0.18"
  const mistMid = isDark ? "0.06" : "0.05"
  const stroke1 = isDark ? "rgba(214,241,255,0.44)" : "rgba(36,116,178,0.38)"
  const stroke2 = isDark ? "rgba(136,212,252,0.26)" : "rgba(94,168,224,0.28)"
  const fill = isDark ? "rgba(178,230,255,0.09)" : "rgba(125,198,245,0.12)"
  const glint = isDark ? "#ffffff" : "#e0f2fe"

  return encodeSvgDataUrl(`
    <svg xmlns="http://www.w3.org/2000/svg" width="184" height="140" viewBox="0 0 184 140" fill="none">
      <defs>
        <radialGradient id="g" cx="100%" cy="0%" r="92%">
          <stop offset="0%" stop-color="${ice}" stop-opacity="${mistStart}" />
          <stop offset="45%" stop-color="${ice}" stop-opacity="${mistMid}" />
          <stop offset="100%" stop-color="${ice}" stop-opacity="0" />
        </radialGradient>
      </defs>
      <rect x="0" y="0" width="184" height="140" fill="url(#g)" />
      <polygon points="184,0 148,0 166,22 184,32" fill="${fill}" stroke="${stroke2}" stroke-width="0.7" />
      <polygon points="148,0 120,0 138,16 166,22" fill="${fill}" stroke="${stroke2}" stroke-width="0.6" />
      <polygon points="184,32 166,22 158,48 184,64" fill="${fill}" stroke="${stroke2}" stroke-width="0.6" />
      <g stroke="${stroke1}" stroke-linecap="round">
        <path d="M184 0 L122 62" stroke-width="1.15" />
        <path d="M164 20 L145 14 M164 20 L170 39" stroke-width="0.85" />
        <path d="M148 36 L128 32 M148 36 L152 55" stroke-width="0.8" />
        <path d="M134 50 L118 48 M134 50 L136 66" stroke-width="0.7" />
        <path d="M156 28 L146 25 M156 28 L159 38" stroke-width="0.6" opacity="0.75" />
        <path d="M184 0 L92 14" stroke-width="0.95" opacity="0.85" />
        <path d="M150 5 L134 19 M150 5 L138 1" stroke-width="0.72" opacity="0.8" />
        <path d="M124 9 L110 21 M124 9 L112 4" stroke-width="0.65" opacity="0.72" />
        <path d="M104 12 L94 20" stroke-width="0.55" opacity="0.6" />
        <path d="M184 0 L169 102" stroke-width="0.95" opacity="0.85" />
        <path d="M178 38 L162 49 M178 38 L183 54" stroke-width="0.75" opacity="0.8" />
        <path d="M174 66 L159 76 M174 66 L181 80" stroke-width="0.65" opacity="0.72" />
        <path d="M171 88 L161 95" stroke-width="0.55" opacity="0.58" />
        <g transform="translate(154 18) scale(0.85)" stroke-width="0.8" opacity="0.9">
          <path d="M-8 0 L8 0 M-4 -6.9 L4 6.9 M-4 6.9 L4 -6.9" />
          <circle cx="0" cy="0" r="2.2" fill="${fill}" />
        </g>
        <g transform="translate(130 34) scale(0.58)" stroke-width="0.8" opacity="0.7">
          <path d="M-8 0 L8 0 M-4 -6.9 L4 6.9 M-4 6.9 L4 -6.9" />
        </g>
        <g transform="translate(164 60) scale(0.5)" stroke-width="0.8" opacity="0.65">
          <path d="M-8 0 L8 0 M-4 -6.9 L4 6.9 M-4 6.9 L4 -6.9" />
        </g>
      </g>
      <circle cx="171" cy="11" r="1.3" fill="${glint}" opacity="0.65" />
      <circle cx="141" cy="24" r="0.9" fill="${glint}" opacity="0.5" />
      <circle cx="112" cy="15" r="0.8" fill="${glint}" opacity="0.4" />
      <circle cx="169" cy="48" r="1.0" fill="${glint}" opacity="0.48" />
    </svg>
  `)
}

export function buildGlacierCornerBottomLeftSvg(variant: "light" | "dark"): string {
  const isDark = variant === "dark"
  const ice = isDark ? "#8be0ff" : "#0284c7"
  const stroke1 = isDark ? "rgba(214,241,255,0.4)" : "rgba(36,116,178,0.34)"
  const glint = isDark ? "#ffffff" : "#e0f2fe"

  return encodeSvgDataUrl(`
    <svg xmlns="http://www.w3.org/2000/svg" width="82" height="70" viewBox="0 0 82 70" fill="none">
      <defs>
        <radialGradient id="g" cx="0%" cy="100%" r="92%">
          <stop offset="0%" stop-color="${ice}" stop-opacity="0.18" />
          <stop offset="55%" stop-color="${ice}" stop-opacity="0.04" />
          <stop offset="100%" stop-color="${ice}" stop-opacity="0" />
        </radialGradient>
      </defs>
      <rect x="0" y="0" width="82" height="70" fill="url(#g)" />
      <g stroke="${stroke1}" stroke-linecap="round" opacity="0.85">
        <path d="M0 70 L46 32" stroke-width="0.95" />
        <path d="M16 57 L12 43 M16 57 L30 60" stroke-width="0.72" />
        <path d="M31 45 L28 33 M31 45 L43 47" stroke-width="0.62" />
        <path d="M0 70 L58 63" stroke-width="0.75" opacity="0.72" />
        <path d="M24 67 L33 59 M42 65 L50 58" stroke-width="0.58" opacity="0.65" />
        <path d="M0 70 L9 24" stroke-width="0.75" opacity="0.72" />
        <path d="M4 49 L13 42 M7 36 L14 31" stroke-width="0.58" opacity="0.62" />
      </g>
      <circle cx="11" cy="60" r="1.0" fill="${glint}" opacity="0.55" />
    </svg>
  `)
}

export function buildGlacierSnowdriftCapSvg(variant: "light" | "dark"): string {
  const isDark = variant === "dark"
  const top = isDark ? "#f3f9ff" : "#ffffff"
  const mid = isDark ? "#cfe6f7" : "#e8f3fc"
  const bot = isDark ? "#91bbd8" : "#bfd8ee"
  const rim = isDark ? "#ffffff" : "#e0f2fe"

  return encodeSvgDataUrl(`
    <svg xmlns="http://www.w3.org/2000/svg" width="740" height="18" viewBox="0 0 740 18" preserveAspectRatio="none">
      <defs>
        <linearGradient id="d" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="${top}" stop-opacity="0.98" />
          <stop offset="58%" stop-color="${mid}" stop-opacity="0.94" />
          <stop offset="100%" stop-color="${bot}" stop-opacity="0.88" />
        </linearGradient>
        <linearGradient id="r" x1="0" y1="0" x2="1" y2="0">
          <stop offset="0%" stop-color="${rim}" stop-opacity="0.15" />
          <stop offset="28%" stop-color="${rim}" stop-opacity="0.92" />
          <stop offset="54%" stop-color="#e0f4ff" stop-opacity="0.7" />
          <stop offset="80%" stop-color="${rim}" stop-opacity="0.9" />
          <stop offset="100%" stop-color="${rim}" stop-opacity="0.15" />
        </linearGradient>
      </defs>
      <path d="M 0,17 C 18,16 32,9.5 64,9 C 98,8.5 118,13.5 156,12.5 C 198,11.5 224,4.8 272,5.2 C 316,5.6 342,12.8 390,12.2 C 438,11.6 468,6.2 518,6.8 C 562,7.3 590,13 630,11.2 C 666,9.5 696,10.5 724,14.2 C 732,15.3 737,16.4 740,17 L 740,18 L 0,18 Z" fill="url(#d)" />
      <path d="M 8,15.8 C 25,13.2 40,9.4 64,9.1 C 98,8.6 118,13.5 156,12.5 C 198,11.5 224,5.0 272,5.3 C 316,5.7 342,12.8 390,12.2 C 438,11.6 468,6.3 518,6.9 C 562,7.4 590,13 630,11.2 C 666,9.6 696,10.6 726,14.6" fill="none" stroke="url(#r)" stroke-width="1.35" stroke-linecap="round" />
      <circle cx="256" cy="7.4" r="1.1" fill="#ffffff" opacity="0.88" />
      <circle cx="508" cy="8.5" r="0.95" fill="#ffffff" opacity="0.82" />
      <circle cx="72" cy="11.0" r="0.85" fill="#ffffff" opacity="0.75" />
      <circle cx="622" cy="12.6" r="0.9" fill="#ffffff" opacity="0.72" />
    </svg>
  `)
}

export const GLACIER_CORNER_TOP_RIGHT = {
  light: buildGlacierCornerTopRightSvg("light"),
  dark: buildGlacierCornerTopRightSvg("dark"),
  width: 184,
  height: 140,
} as const

export const GLACIER_CORNER_BOTTOM_LEFT = {
  light: buildGlacierCornerBottomLeftSvg("light"),
  dark: buildGlacierCornerBottomLeftSvg("dark"),
  width: 82,
  height: 70,
} as const

export const GLACIER_SNOWDRIFT_CAP = {
  light: buildGlacierSnowdriftCapSvg("light"),
  dark: buildGlacierSnowdriftCapSvg("dark"),
  heightPx: 17,
  insetPx: 11,
  scaleWithContext: true,
} as const
