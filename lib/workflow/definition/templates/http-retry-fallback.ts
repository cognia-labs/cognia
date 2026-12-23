/**
 * Built-in template B1 — HTTP request with manual retry + fallback.
 *
 * Demonstrates the "try once, wait + retry once when the call fails, fall
 * through to an AI-summarized alert when both attempts fail" pattern. A failed
 * response (a network error or any non-2xx status) fails the `io.http` step, so
 * both attempts route it through their error branch. The graph is
 * intentionally LINEAR (no cycles) so it composes with the existing
 * topological scheduler and renders cleanly in the editor; the "retry" is a
 * second `io.http` node, and each attempt turns off the step's own retries.
 *
 * Node count: 8. Complexity: advanced.
 */

import {
  DEFAULT_WORKFLOW_SETTINGS,
  type VisualWorkflow,
  type WorkflowNodeErrorHandling,
} from "@cognia/plugin-contract/types/workflow/visual"

// Bump `UPDATED_AT` when the content changes, so existing installs reseed.
const NOW = 1_730_000_000_000
const UPDATED_AT = Date.UTC(2026, 11, 23)

const SINGLE_ATTEMPT: WorkflowNodeErrorHandling = {
  retry: { maxRetries: 0, retryIntervalMs: 0, backoff: "fixed" },
  onError: "errorBranch",
}

export function httpRetryFallbackTemplate(): VisualWorkflow {
  return {
    id: "wf_builtin_http_retry_fallback",
    schemaVersion: 2,
    name: "HTTP retry with fallback",
    description:
      "Calls an HTTP endpoint, waits and retries once if the call fails, and falls through to an AI-summarized alert when both attempts fail. Reusable scaffold for any external-API integration that needs graceful degradation.",
    icon: "AlertTriangle",
    tags: ["http", "resilience", "ai", "advanced"],
    isTemplate: true,
    isBuiltIn: true,
    complexity: "advanced",
    createdAt: NOW,
    updatedAt: UPDATED_AT,
    settings: DEFAULT_WORKFLOW_SETTINGS,
    viewport: { x: 0, y: 0, zoom: 1 },
    nodes: [
      {
        id: "n_start",
        type: "trigger.manual",
        typeVersion: 1,
        position: { x: 80, y: 200 },
        data: { label: "Run", params: {} },
      },
      {
        id: "n_http_1",
        type: "io.http",
        typeVersion: 1,
        position: { x: 320, y: 200 },
        data: {
          label: "Try API call",
          params: { method: "GET", url: "https://api.example.com/v1/widgets" },
          errorHandling: SINGLE_ATTEMPT,
          notes: "Success → use the response. Error → wait, then retry.",
        },
      },
      {
        id: "n_use_1",
        type: "flow.set",
        typeVersion: 1,
        position: { x: 600, y: 340 },
        data: {
          label: "Use response",
          params: { variable: "widgets", value: "{{ $node['n_http_1'].body }}" },
        },
      },
      {
        id: "n_wait",
        type: "flow.wait",
        typeVersion: 1,
        position: { x: 600, y: 100 },
        data: {
          label: "Back off 2s",
          params: { durationMs: 2000 },
          notes: "Use a longer wait for each attempt if you extend the chain.",
        },
      },
      {
        id: "n_http_2",
        type: "io.http",
        typeVersion: 1,
        position: { x: 860, y: 100 },
        data: {
          label: "Retry API call",
          params: { method: "GET", url: "https://api.example.com/v1/widgets" },
          errorHandling: SINGLE_ATTEMPT,
        },
      },
      {
        id: "n_use_2",
        type: "flow.set",
        typeVersion: 1,
        position: { x: 1140, y: 240 },
        data: {
          label: "Use retried response",
          params: { variable: "widgets", value: "{{ $node['n_http_2'].body }}" },
        },
      },
      {
        id: "n_fallback",
        type: "ai.prompt",
        typeVersion: 2,
        position: { x: 1140, y: 60 },
        data: {
          label: "Summarize failure",
          params: {
            systemPrompt:
              "You are an SRE assistant. Produce a one-paragraph incident summary suitable for posting to an oncall channel.",
            userPrompt:
              "Endpoint: https://api.example.com/v1/widgets\nAttempt 1: {{ $node['n_http_1'].error }}\nAttempt 2: {{ $node['n_http_2'].error }}",
            temperature: 0.2,
          },
        },
      },
      {
        id: "n_alert",
        type: "action.connector.send",
        typeVersion: 1,
        position: { x: 1420, y: 60 },
        data: {
          label: "Send alert",
          params: {
            adapterId: "",
            conversationKey: "",
            content: "{{ $node['n_fallback'].completion }}",
          },
          notes: "Pick the connector and conversation to alert before running.",
        },
      },
    ],
    edges: [
      { id: "e1", source: "n_start", target: "n_http_1" },
      { id: "e2", source: "n_http_1", target: "n_use_1" },
      { id: "e3", source: "n_http_1", target: "n_wait", sourceHandle: "error" },
      { id: "e4", source: "n_wait", target: "n_http_2" },
      { id: "e5", source: "n_http_2", target: "n_use_2" },
      { id: "e6", source: "n_http_2", target: "n_fallback", sourceHandle: "error" },
      { id: "e7", source: "n_fallback", target: "n_alert" },
    ],
  }
}
