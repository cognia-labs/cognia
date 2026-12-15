/**
 * Forwarder to the foundation sensitive-path matcher (`lib/files/sensitive-paths.ts`)
 * so FileSpace and kernel execution layers share one single implementation.
 */
export {
  isSensitiveDirectory,
  isSensitiveFileName,
  isSensitivePath,
} from "@/lib/files/sensitive-paths"
