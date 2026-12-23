# Workflow node taxonomy & validation

Reference for building valid graphs with the `wf_*` tools. Read the live graph
with `wf_read_graph` first; this just explains the kinds and the common failures.
Draft changes with `wf_propose_batch`. The host owns review and apply after user
approval; do not call legacy direct-mutation tools to skip that proposal gate.

## Node kinds

`wf_list_node_kinds` lists what is installed, plugins included, and
`wf_describe_node_kind` gives the exact parameters. The families:

| Family | Role | Connection rule |
| --- | --- | --- |
| `trigger.*` | Starts a run (manual, cron, webhook, inbound message, another workflow finishing) | Outputs only; a workflow may have several |
| `action.*`, `ai.*` and plugin kinds | Do the work (model call, tool, HTTP, message) | Connected from upstream; outputs feed downstream |
| `flow.branch`, `flow.switch` | Choose a path on a condition | One named output handle per outcome |
| `flow.split`, `flow.join` | Run paths in parallel, then wait for them | A join's policy decides which branches it waits for |
| `flow.loop` | Repeats its body | A container: the repeated nodes live inside it, and so must `flow.break` and `flow.continue` |
| `flow.wait`, `flow.set`, `flow.catch`, `flow.subworkflow` | Pause, set values, handle an error, call another workflow | Wired like an action |
| `annotation.*` | Notes and visual groups | No effect on the run |

## Wiring rules
- Every node that should run traces back to a trigger.
- A graph without a trigger is valid but can only be started manually.
- No connection crosses a loop container's boundary. Connect to the loop node itself.
- An expression can read only from nodes upstream of it.

## Common validation messages → fix
| Message | Fix |
| --- | --- |
| "Not reachable from any trigger; it will never run." | Connect it into a path from a trigger, or remove it |
| "Part of a cycle" / "Cycle detected through nodes" | Remove the back-connection; put the repeated nodes in a `flow.loop` |
| "must live inside a loop body" | Move the break or continue node into the loop container |
| "crosses a loop container boundary" | Connect to the loop node, not to a node inside it |
| "isn't upstream of this node" | Reference an upstream node, or connect the one you need |
| "References a credential that isn't configured" | Ask the user to add the credential; don't invent an id |
| "must explicitly choose Block or Redact" | Ask the user which they want for text leaving the machine, then set it |
| "was removed in … and can no longer run" | Rebuild the step with the replacement the message names |
| A parameter error on a field | Read the shape with `wf_describe_node_kind`, then fill that field |

Validation checks the canvas, not a staged proposal. After you propose a fix,
wait for the user to apply it before validating again.
