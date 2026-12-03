import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"

// Static contracts of the Android shell that no JVM test reaches: Gradle
// repository wiring, the share-intent rewrite and the declared permissions.
const read = (path) => readFileSync(new URL(`../android/${path}`, import.meta.url), "utf8")

test("plugin buildscripts that still declare JCenter resolve through Maven Central", () => {
  const root = read("build.gradle")
  assert.match(
    root,
    /subprojects \{\s+buildscript\.repositories\.withType\(MavenArtifactRepository\)\.configureEach \{ repo ->\s+if \(repo\.url\?\.host == 'jcenter\.bintray\.com'\) \{\s+repo\.url = 'https:\/\/repo\.maven\.apache\.org\/maven2\/'/
  )
  const code = root
    .split("\n")
    .filter((line) => !line.trim().startsWith("//"))
    .join("\n")
  assert.doesNotMatch(code, /jcenter\(\)/)
})

test("every system share is stamped with its own id before the bridge captures it", () => {
  const activity = read("app/src/main/java/com/cognia/mobile/MainActivity.java")
  assert.match(activity, /appendQueryParameter\("shareId", UUID\.randomUUID\(\)\.toString\(\)\)/)
  // Rewritten on cold start before super.onCreate and on warm start before
  // super.onNewIntent; a recreated Activity sees ACTION_VIEW and keeps the id.
  assert.match(activity, /rewriteShareIntent\(getIntent\(\)\);\s+super\.onCreate/)
  assert.match(activity, /rewriteShareIntent\(intent\);\s+super\.onNewIntent/)
  assert.match(activity, /!Intent\.ACTION_SEND\.equals\(intent\.getAction\(\)\)/)
})

test("photo picking needs no broad media read permission", () => {
  const manifest = read("app/src/main/AndroidManifest.xml")
  assert.doesNotMatch(manifest, /<uses-permission[^>]*READ_MEDIA_(IMAGES|VIDEO)/)
})
