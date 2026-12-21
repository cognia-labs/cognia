/**
 * Ordered list of log levels — kept free of UI/icon dependencies so headless
 * runtimes and error parsers can import it without pulling `lucide-react`.
 */

import type { LogLevel } from "./types"

export const ALL_LEVELS: LogLevel[] = ["trace", "debug", "info", "warn", "error", "fatal"]
