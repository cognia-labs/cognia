// The entry of the index's thread in a bundled host. Bundled code cannot start the
// package's own worker file, so each build compiles this one and puts it where
// `hostResources` says (`resources.ts`). Run from source, nothing loads it.

import "@cognia/code-index/worker"
