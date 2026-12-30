import { sep } from "node:path"

/** `path`, written with slashes, as a path of this system. */
export const native = (path: string) => path.replaceAll("/", sep)
