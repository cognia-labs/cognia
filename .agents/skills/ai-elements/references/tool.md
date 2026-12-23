# Tool

A collapsible component for displaying tool invocation details in AI chatbot interfaces.

The `Tool` component displays a collapsible interface for showing/hiding tool details. It is designed to take the `ToolUIPart` type from the AI SDK and display it in a collapsible interface.

See `scripts/tool.tsx` for this example.

## Installation

```bash
npx ai-elements@latest add tool
```

## Usage in Cognia

See `components/chat/message-parts/file-tool-part.tsx` and `mcp-tool-card.tsx` for how Cognia renders tool parts by state.

## Features

- Collapsible interface for showing/hiding tool details
- Visual status indicators with icons and badges
- Support for multiple tool execution states (pending, running, completed, error)
- Formatted parameter display with JSON syntax highlighting
- Result and error handling with appropriate styling
- Composable structure for flexible layouts
- Accessible keyboard navigation and screen reader support
- Consistent styling that matches your design system
- Auto-opens completed tools by default for better UX

## Examples

### Input Streaming (Pending)

Shows a tool in its initial state while parameters are being processed.

See `scripts/tool-input-streaming.tsx` for this example.

### Input Available (Running)

Shows a tool that's actively executing with its parameters.

See `scripts/tool-input-available.tsx` for this example.

### Output Available (Completed)

Shows a completed tool with successful results. Opens by default to show the results. In this instance, the output is a JSON object, so we can use the `CodeBlock` component to display it.

See `scripts/tool-output-available.tsx` for this example.

### Output Error

Shows a tool that encountered an error during execution. Opens by default to display the error.

See `scripts/tool-output-error.tsx` for this example.

## Props

### `<Tool />`

| Prop       | Type                                       | Default | Description                                                   |
| ---------- | ------------------------------------------ | ------- | ------------------------------------------------------------- |
| `...props` | `React.ComponentProps<typeof Collapsible>` | -       | Any other props are spread to the root Collapsible component. |

### `<ToolHeader />`

| Prop        | Type                                              | Default  | Description                                                                                          |
| ----------- | ------------------------------------------------- | -------- | ---------------------------------------------------------------------------------------------------- |
| `title`     | `string`                                          | -        | Custom title to display instead of the derived tool name.                                            |
| `type`      | `ToolUIPart[`                                     | Required | The type/name of the tool.                                                                           |
| `state`     | `ToolUIPart[`                                     | Required | The current state of the tool (input-streaming, input-available, output-available, or output-error). |
| `toolName`  | `string`                                          | -        | Required when type is                                                                                |
| `className` | `string`                                          | -        | Additional CSS classes to apply to the header.                                                       |
| `...props`  | `React.ComponentProps<typeof CollapsibleTrigger>` | -        | Any other props are spread to the CollapsibleTrigger.                                                |

### `<ToolContent />`

| Prop       | Type                                              | Default | Description                                           |
| ---------- | ------------------------------------------------- | ------- | ----------------------------------------------------- |
| `...props` | `React.ComponentProps<typeof CollapsibleContent>` | -       | Any other props are spread to the CollapsibleContent. |

### `<ToolInput />`

| Prop       | Type                    | Default | Description                                                           |
| ---------- | ----------------------- | ------- | --------------------------------------------------------------------- |
| `input`    | `ToolUIPart[`           | -       | The input parameters passed to the tool, displayed as formatted JSON. |
| `...props` | `React.ComponentProps<` | -       | Any other props are spread to the underlying div.                     |

### `<ToolOutput />`

| Prop        | Type                    | Default | Description                                       |
| ----------- | ----------------------- | ------- | ------------------------------------------------- |
| `output`    | `React.ReactNode`       | -       | The output/result of the tool execution.          |
| `errorText` | `ToolUIPart[`           | -       | An error message if the tool execution failed.    |
| `...props`  | `React.ComponentProps<` | -       | Any other props are spread to the underlying div. |

## Type Exports

### `ToolPart`

Union type representing both static and dynamic tool UI parts.

```tsx
type ToolPart = ToolUIPart | DynamicToolUIPart
```

## Utilities

### `getStatusBadge`

Returns a Badge component with icon and label based on tool state.

```tsx
import { getStatusBadge } from "@/components/ai-elements/tool"

// Returns a Badge with appropriate icon and label
const badge = getStatusBadge("output-available")
```

Supported states:

- `input-streaming` - "Pending"
- `input-available` - "Running"
- `approval-requested` - "Awaiting Approval"
- `approval-responded` - "Responded"
- `output-available` - "Completed"
- `output-error` - "Error"
- `output-denied` - "Denied"
