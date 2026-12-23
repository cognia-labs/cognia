/**
 * Built-in template B3 — Inbox triage with Twin RAG.
 *
 * Demonstrates the full-stack pattern: inbound connector message →
 * PII-redacted payload → twin lookup (`retrieval.search`, redacted hits) → AI intent classification →
 * 4-way switch into three character replies and one team escalation.
 *
 * Node count: 10. Complexity: advanced. The redaction step masks addresses and
 * phone numbers in the sandboxed `data.code` executor. The model and retrieval
 * nodes still apply their own PII gate.
 */

import {
  DEFAULT_WORKFLOW_SETTINGS,
  type VisualWorkflow,
} from "@cognia/plugin-contract/types/workflow/visual"

// Bump `UPDATED_AT` when the content changes, so existing installs reseed.
const NOW = 1_730_000_000_000
const UPDATED_AT = Date.UTC(2026, 11, 23)

export function inboxTriageTwinTemplate(): VisualWorkflow {
  return {
    id: "wf_builtin_inbox_triage_twin",
    schemaVersion: 2,
    name: "Inbox triage with Twin RAG",
    description:
      "Receives an inbound connector message, redacts PII, retrieves relevant context from the employee Twin, classifies intent, and routes the reply to one of three character personas or escalates to a team.",
    icon: "Inbox",
    tags: ["connector", "twin", "ai", "advanced", "triage"],
    isTemplate: true,
    isBuiltIn: true,
    complexity: "advanced",
    createdAt: NOW,
    updatedAt: UPDATED_AT,
    settings: DEFAULT_WORKFLOW_SETTINGS,
    viewport: { x: 0, y: 0, zoom: 1 },
    nodes: [
      {
        id: "n_inbound",
        type: "trigger.connector.inbound",
        typeVersion: 1,
        position: { x: 80, y: 260 },
        data: {
          label: "Inbound message",
          params: { adapterId: "" },
        },
      },
      {
        id: "n_redact",
        type: "data.code",
        typeVersion: 1,
        position: { x: 340, y: 260 },
        data: {
          label: "Redact PII",
          params: {
            code:
              "const body = String(trigger.payload.plainText ?? '');\n" +
              "const redacted = body\n" +
              "  .replace(/\\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\\.[A-Z]{2,}\\b/gi, '[email]')\n" +
              "  .replace(/\\b\\+?\\d[\\d\\s\\-()]{8,}\\d\\b/g, '[phone]');\n" +
              "return { redacted, originalLength: body.length };",
          },
        },
      },
      {
        id: "n_rag",
        type: "retrieval.search",
        typeVersion: 1,
        position: { x: 600, y: 260 },
        data: {
          label: "Twin lookup",
          params: {
            query: "{{ $node['n_redact'].redacted }}",
            domains: ["twin"],
            twinId: "twin_demo",
            topK: 5,
          },
          notes: "Returns the twin's top-K redacted fragments as a prompt-ready context block.",
        },
      },
      {
        id: "n_classify",
        type: "ai.classify",
        typeVersion: 1,
        position: { x: 860, y: 260 },
        data: {
          label: "Intent",
          params: {
            hint: "Use 'escalation' only when the message asks for a human or expresses anger.",
            labels: ["billing", "technical", "account", "escalation"],
            labelsRaw: "billing, technical, account, escalation",
            input: "{{ $node['n_redact'].redacted }}",
          },
        },
      },
      {
        id: "n_switch",
        type: "flow.switch",
        typeVersion: 2,
        position: { x: 1140, y: 260 },
        data: {
          label: "Route by intent",
          params: {
            cases: [
              {
                id: "billing",
                label: "billing",
                when: {
                  combinator: "all",
                  conditions: [
                    {
                      left: "{{ $node['n_classify'].label }}",
                      operator: "eq",
                      right: "billing",
                    },
                  ],
                },
              },
              {
                id: "technical",
                label: "technical",
                when: {
                  combinator: "all",
                  conditions: [
                    {
                      left: "{{ $node['n_classify'].label }}",
                      operator: "eq",
                      right: "technical",
                    },
                  ],
                },
              },
              {
                id: "account",
                label: "account",
                when: {
                  combinator: "all",
                  conditions: [
                    {
                      left: "{{ $node['n_classify'].label }}",
                      operator: "eq",
                      right: "account",
                    },
                  ],
                },
              },
              {
                id: "escalation",
                label: "escalation",
                when: {
                  combinator: "all",
                  conditions: [
                    {
                      left: "{{ $node['n_classify'].label }}",
                      operator: "eq",
                      right: "escalation",
                    },
                  ],
                },
              },
            ],
          },
        },
      },
      {
        id: "n_reply_billing",
        type: "action.character.send",
        typeVersion: 1,
        position: { x: 1440, y: 80 },
        data: {
          label: "Billing persona",
          params: {
            characterId: "",
            content:
              "Context:\n{{ $node['n_rag'].context }}\n\nUser:\n{{ $node['n_redact'].redacted }}",
          },
        },
      },
      {
        id: "n_reply_technical",
        type: "action.character.send",
        typeVersion: 1,
        position: { x: 1440, y: 220 },
        data: {
          label: "Technical persona",
          params: {
            characterId: "",
            content:
              "Context:\n{{ $node['n_rag'].context }}\n\nUser:\n{{ $node['n_redact'].redacted }}",
          },
        },
      },
      {
        id: "n_reply_account",
        type: "action.character.send",
        typeVersion: 1,
        position: { x: 1440, y: 360 },
        data: {
          label: "Account persona",
          params: {
            characterId: "",
            content:
              "Context:\n{{ $node['n_rag'].context }}\n\nUser:\n{{ $node['n_redact'].redacted }}",
          },
        },
      },
      {
        id: "n_escalate",
        type: "action.team.run",
        typeVersion: 1,
        position: { x: 1440, y: 520 },
        data: {
          label: "Escalate to a team",
          params: {
            teamId: "",
            goal: "Inbound ticket requires human handling.\n\nUser:\n{{ $node['n_redact'].redacted }}\n\nClassification: {{ $node['n_classify'].label }}",
          },
        },
      },
      {
        id: "n_log",
        type: "flow.set",
        typeVersion: 1,
        position: { x: 1740, y: 260 },
        data: {
          label: "Record routing",
          params: {
            variable: "lastIntent",
            value: "{{ $node['n_classify'].label }}",
          },
        },
      },
    ],
    edges: [
      { id: "e1", source: "n_inbound", target: "n_redact" },
      { id: "e2", source: "n_redact", target: "n_rag" },
      { id: "e3", source: "n_rag", target: "n_classify" },
      { id: "e4", source: "n_classify", target: "n_switch" },
      { id: "e5", source: "n_switch", target: "n_reply_billing", sourceHandle: "billing" },
      { id: "e6", source: "n_switch", target: "n_reply_technical", sourceHandle: "technical" },
      { id: "e7", source: "n_switch", target: "n_reply_account", sourceHandle: "account" },
      { id: "e8", source: "n_switch", target: "n_escalate", sourceHandle: "escalation" },
      { id: "e9", source: "n_reply_billing", target: "n_log" },
      { id: "e10", source: "n_reply_technical", target: "n_log" },
      { id: "e11", source: "n_reply_account", target: "n_log" },
      { id: "e12", source: "n_escalate", target: "n_log" },
    ],
  }
}
