import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"

// F23 sensitive-screen protection: the JS side (lib/capacitor/privacy-screen.ts) calls the
// app-local `CogniaPrivacy.setSensitive({ on })`. Both shells must register it under that name
// and do what the settings row promises: Android refuses screenshots, recordings and the
// recents thumbnail; iOS covers the window for the app switcher snapshot.
const android = (path) => readFileSync(new URL(`../android/app/src/main/java/com/cognia/mobile/${path}`, import.meta.url), "utf8")
const ios = (path) => readFileSync(new URL(`../ios/App/${path}`, import.meta.url), "utf8")

test("Android registers CogniaPrivacy and toggles FLAG_SECURE on the activity window", () => {
  const plugin = android("CogniaPrivacyPlugin.java")
  assert.match(android("MainActivity.java"), /registerPlugin\(CogniaPrivacyPlugin\.class\)/)
  assert.match(plugin, /@CapacitorPlugin\(name = "CogniaPrivacy"\)/)
  assert.match(plugin, /@PluginMethod\s+public void setSensitive\(PluginCall call\)/)
  assert.match(plugin, /Boolean on = call\.getBoolean\("on"\);\s+if \(on == null\) \{\s+call\.reject/)
  assert.match(plugin, /activity\.runOnUiThread\(/)
  assert.match(plugin, /window\.addFlags\(WindowManager\.LayoutParams\.FLAG_SECURE\)/)
  assert.match(plugin, /window\.clearFlags\(WindowManager\.LayoutParams\.FLAG_SECURE\)/)
  // Decision Q3: screenshots are refused too, not only the recents thumbnail.
  assert.doesNotMatch(plugin, /setRecentsScreenshotEnabled\(/)
})

test("iOS registers CogniaPrivacy, compiles it, and covers the window around resign-active", () => {
  const plugin = ios("App/CogniaPrivacy.swift")
  const delegate = ios("App/AppDelegate.swift")
  assert.match(plugin, /public let jsName = "CogniaPrivacy"/)
  assert.match(plugin, /CAPPluginMethod\(name: "setSensitive", returnType: CAPPluginReturnPromise\)/)
  assert.match(plugin, /guard let on = call\.getBool\("on"\) else \{\s+call\.reject/)
  assert.match(ios("App/CogniaCrashDiagnostics.swift"), /bridge\?\.registerPluginInstance\(CogniaPrivacyPlugin\(\)\)/)

  // Cover only while sensitive, once, and always remove it when active again.
  assert.match(plugin, /guard sensitive, cover == nil, let window else \{ return \}/)
  assert.match(plugin, /cover\?\.removeFromSuperview\(\)\s+cover = nil/)
  assert.match(
    delegate,
    /func applicationWillResignActive\(_ application: UIApplication\) \{[^}]*CogniaPrivacyShield\.shared\.willResignActive\(window: window\)/
  )
  assert.match(
    delegate,
    /func applicationDidBecomeActive\(_ application: UIApplication\) \{[^}]*CogniaPrivacyShield\.shared\.didBecomeActive\(\)/
  )

  // In the App target's sources: a file the project does not list is never compiled.
  const project = ios("App.xcodeproj/project.pbxproj")
  const ref = project.match(/(\w{24}) \/\* CogniaPrivacy\.swift \*\/ = \{isa = PBXFileReference/)?.[1]
  const build = project.match(/(\w{24}) \/\* CogniaPrivacy\.swift in Sources \*\/ = \{isa = PBXBuildFile; fileRef = (\w{24})/)
  assert.ok(ref && build, "CogniaPrivacy.swift is referenced and built")
  assert.equal(build[2], ref)
  const sources = project.match(/\/\* Sources \*\/ = \{\s+isa = PBXSourcesBuildPhase;[\s\S]*?files = \(([\s\S]*?)\);/)?.[1] ?? ""
  assert.match(sources, new RegExp(`${build[1]} /\\* CogniaPrivacy\\.swift in Sources \\*/`))
})
