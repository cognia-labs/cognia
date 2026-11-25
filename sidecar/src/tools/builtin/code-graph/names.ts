// Bare tool names for the codeGraph category — the one definition. The
// disabled-category denylist in index.ts reads it (mirrors LSP_TOOL_NAMES), and
// parity tests pin the `codeGraph` entry in lib/settings/builtin-tools-data.json
// and the CLI's /tools catalog (cli/src/tui/commands/builtins.ts) to it.
//
// Finding code is `retrieval_search` (ADR-0115 §12, D12); these tools answer
// the structural questions about a node it found.

export const CODE_GRAPH_TOOL_NAMES = [
  "codegraph_status",
  "codegraph_node",
  "codegraph_callers",
  "codegraph_callees",
  "codegraph_impact",
  "codegraph_files",
]
