/**
 * Which Jest project collects which test file.
 *
 * `jest.config.ts` builds its five projects from the globs and patterns
 * here, and `scripts/test/jest.mjs` asks `jestProjectsForTestFile` which of
 * them own the test files a run names. Every project crawls the whole
 * repository into its own Haste map before it can run a single test (about
 * 0.6 s each here, five per run), so a run that names its files selects only
 * the projects that own them.
 *
 * Jest matches `testMatch` globs; the routing below is their regex twin, kept
 * beside them. `scripts/test/jest-config.test.mjs` holds the two together: for
 * every file Jest lists in a project, the routing must name exactly the
 * projects that list it.
 */

import path from "node:path"

/** Top-level directories whose plain `.ts` tests run in the `node` project. */
export const NODE_ENV_DIR_NAMES = ["lib", "stores", "cli", "packages", "types", "plugins", "i18n"]
const NODE_ENV_DIRS = `{${NODE_ENV_DIR_NAMES.join(",")}}`
const NODE_ENV_DIRS_REGEX = `(?:${NODE_ENV_DIR_NAMES.join("|")})`

/** Process, build and disk checks: the `heavy` project, and out of the unit lanes. */
export const HEAVY_TEST_PATH_PATTERN = "\\.heavy\\.test\\.[mc]?[jt]sx?$"
/** CLI bundle checks and the Markdown build probe: the `build` project. */
export const BUILD_TEST_PATH_PATTERN =
  "/(?:cli/src/cli/[^/]+\\.bundle\\.test\\.ts|components/chat/markdown-renderer\\.heavy\\.test\\.ts)$"
/** Real terminal conversations and the node-pty harness: the `pty` project. */
export const PTY_TEST_PATH_PATTERN =
  "/cli/src/tui/pty/(?:conversation-[^/]+|node-pty-harness)\\.test\\.ts$"
export const NON_UNIT_TEST_PATTERNS = [
  HEAVY_TEST_PATH_PATTERN,
  BUILD_TEST_PATH_PATTERN,
  PTY_TEST_PATH_PATTERN,
]

/**
 * Regex twin of the node project's `testMatch`, used to EXCLUDE those files
 * from the jsdom project so no suite runs twice (`testPathIgnorePatterns`,
 * where `<rootDir>` is substituted).
 */
export const NODE_ENV_TEST_REGEXES = [
  "<rootDir>/tests/e2e/helpers/.*\\.test\\.ts$",
  `<rootDir>/${NODE_ENV_DIRS_REGEX}/.*__tests__/.*\\.[mc]?ts$`,
  `<rootDir>/${NODE_ENV_DIRS_REGEX}/.*(?:/|\\.)(?:spec|test)\\.[mc]?ts$`,
]

/**
 * Each project's `testMatch`, anchored on a POSIX-slashed absolute root.
 * Not `<rootDir>`: jest 30.4's raw substitution leaves Windows backslashes in
 * the glob, which micromatch treats as escapes, and the project then matches
 * nothing.
 */
export function jestProjectTestMatch(posixRootDir) {
  return {
    node: [
      `${posixRootDir}/tests/e2e/helpers/**/*.test.ts`,
      `${posixRootDir}/${NODE_ENV_DIRS}/**/__tests__/**/*.?([mc])ts`,
      `${posixRootDir}/${NODE_ENV_DIRS}/**/?(*.)+(spec|test).?([mc])ts`,
    ],
    jsdom: ["**/__tests__/**/*.?([mc])[jt]s?(x)", "**/?(*.)+(spec|test).?([mc])[jt]s?(x)"],
    heavy: [`${posixRootDir}/**/*.heavy.test.?([mc])[jt]s?(x)`],
    build: [
      `${posixRootDir}/cli/src/cli/*.bundle.test.ts`,
      `${posixRootDir}/components/chat/markdown-renderer.heavy.test.ts`,
    ],
    pty: [
      `${posixRootDir}/cli/src/tui/pty/conversation-*.test.ts`,
      `${posixRootDir}/cli/src/tui/pty/node-pty-harness.test.ts`,
    ],
  }
}

// Regex twins of `jestProjectTestMatch`, over the path relative to the root.
const ANY_DIRS = "(?:[^/]+/)*"
const TEST_BASENAME = "(?:[^/]*\\.)?(?:spec|test)+"
const TEST_MATCH_TWINS = {
  node: [
    new RegExp(`^tests/e2e/helpers/${ANY_DIRS}[^/]*\\.test\\.ts$`),
    new RegExp(`^${NODE_ENV_DIRS_REGEX}/${ANY_DIRS}__tests__/${ANY_DIRS}[^/]*\\.[mc]?ts$`),
    new RegExp(`^${NODE_ENV_DIRS_REGEX}/${ANY_DIRS}${TEST_BASENAME}\\.[mc]?ts$`),
  ],
  jsdom: [
    new RegExp(`^${ANY_DIRS}__tests__/${ANY_DIRS}[^/]*\\.[mc]?[jt]sx?$`),
    new RegExp(`^${ANY_DIRS}${TEST_BASENAME}\\.[mc]?[jt]sx?$`),
  ],
  heavy: [new RegExp(`^${ANY_DIRS}[^/]*\\.heavy\\.test\\.[mc]?[jt]sx?$`)],
  build: [
    /^cli\/src\/cli\/[^/]*\.bundle\.test\.ts$/,
    /^components\/chat\/markdown-renderer\.heavy\.test\.ts$/,
  ],
  pty: [
    /^cli\/src\/tui\/pty\/conversation-[^/]*\.test\.ts$/,
    /^cli\/src\/tui\/pty\/node-pty-harness\.test\.ts$/,
  ],
}

/** Ignore patterns one project adds to the list every project shares. */
function projectIgnorePatterns(posixRootDir) {
  const nodeEnv = NODE_ENV_TEST_REGEXES.map((pattern) =>
    pattern.replaceAll("<rootDir>", posixRootDir)
  )
  return {
    node: NON_UNIT_TEST_PATTERNS,
    jsdom: [...nodeEnv, ...NON_UNIT_TEST_PATTERNS],
    heavy: [BUILD_TEST_PATH_PATTERN],
    build: [],
    pty: [],
  }
}

/** Project names, in the order `jest.config.ts` lists them. */
export const JEST_PROJECT_NAMES = ["node", "jsdom", "heavy", "build", "pty"]

/**
 * The projects that collect `file` (absolute, or relative to `rootDir`),
 * leaving out the ignore patterns every project shares: a file those hide is
 * found by no project either way. An empty list means no project collects it.
 */
export function jestProjectsForTestFile(file, rootDir) {
  const posixRootDir = rootDir.replaceAll("\\", "/").replace(/\/+$/, "")
  const absolute = path.resolve(rootDir, file).replaceAll("\\", "/")
  if (!absolute.startsWith(`${posixRootDir}/`)) return []
  const relative = absolute.slice(posixRootDir.length + 1)
  const ignores = projectIgnorePatterns(posixRootDir)
  return JEST_PROJECT_NAMES.filter(
    (name) =>
      TEST_MATCH_TWINS[name].some((regex) => regex.test(relative)) &&
      !ignores[name].some((pattern) => new RegExp(pattern).test(absolute))
  )
}
