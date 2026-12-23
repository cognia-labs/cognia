# Confirmation

An alert-based component for managing tool execution approval workflows with request, accept, and reject states.

The `Confirmation` component provides a flexible system for displaying tool approval requests and their outcomes. Perfect for showing users when AI tools require approval before execution, and displaying the approval status afterward.

See `scripts/confirmation.tsx` for this example.

## Installation

```bash
npx ai-elements@latest add confirmation
```

## Usage in Cognia

Cognia asks for approval through its own permission cards, and nothing imports this primitive today. Read the examples below before adopting it.

## Features

- Context-based state management for approval workflow
- Conditional rendering based on approval state
- Support for approval-requested, approval-responded, output-denied, and output-available states
- Built on shadcn/ui Alert and Button components
- TypeScript support with comprehensive type definitions
- Customizable styling with Tailwind CSS
- Keyboard navigation and accessibility support
- Theme-aware with automatic dark mode support

## Examples

### Approval Request State

Shows the approval request with action buttons when state is `approval-requested`.

See `scripts/confirmation-request.tsx` for this example.

### Approved State

Shows the accepted status when user approves and state is `approval-responded` or `output-available`.

See `scripts/confirmation-accepted.tsx` for this example.

### Rejected State

Shows the rejected status when user rejects and state is `output-denied`.

See `scripts/confirmation-rejected.tsx` for this example.

## Props

### `<Confirmation />`

| Prop        | Type                                 | Default | Description                                                                                                                                                                                                  |
| ----------- | ------------------------------------ | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `approval`  | `ToolUIPart[`                        | -       | The approval object containing the approval ID and status. If not provided or undefined, the component will not render.                                                                                      |
| `state`     | `ToolUIPart[`                        | -       | The current state of the tool (input-streaming, input-available, approval-requested, approval-responded, output-denied, or output-available). Will not render for input-streaming or input-available states. |
| `className` | `string`                             | -       | Additional CSS classes to apply to the Alert component.                                                                                                                                                      |
| `...props`  | `React.ComponentProps<typeof Alert>` | -       | Any other props are spread to the Alert component.                                                                                                                                                           |

### `<ConfirmationTitle />`

A styled description element for displaying a title or label within the confirmation alert.

| Prop       | Type                                            | Default | Description                                                              |
| ---------- | ----------------------------------------------- | ------- | ------------------------------------------------------------------------ |
| `...props` | `React.ComponentProps<typeof AlertDescription>` | -       | Any other props are spread to the underlying AlertDescription component. |

### `<ConfirmationRequest />`

| Prop       | Type              | Default | Description                                                                   |
| ---------- | ----------------- | ------- | ----------------------------------------------------------------------------- |
| `children` | `React.ReactNode` | -       | The content to display when approval is requested. Only renders when state is |

### `<ConfirmationAccepted />`

| Prop       | Type              | Default | Description                                                                                                |
| ---------- | ----------------- | ------- | ---------------------------------------------------------------------------------------------------------- |
| `children` | `React.ReactNode` | -       | The content to display when approval is accepted. Only renders when approval.approved is true and state is |

### `<ConfirmationRejected />`

| Prop       | Type              | Default | Description                                                                                                 |
| ---------- | ----------------- | ------- | ----------------------------------------------------------------------------------------------------------- |
| `children` | `React.ReactNode` | -       | The content to display when approval is rejected. Only renders when approval.approved is false and state is |

### `<ConfirmationActions />`

| Prop        | Type                    | Default | Description                                                               |
| ----------- | ----------------------- | ------- | ------------------------------------------------------------------------- |
| `className` | `string`                | -       | Additional CSS classes to apply to the actions container.                 |
| `...props`  | `React.ComponentProps<` | -       | Any other props are spread to the div element. Only renders when state is |

### `<ConfirmationAction />`

| Prop       | Type                                  | Default | Description                                                                                          |
| ---------- | ------------------------------------- | ------- | ---------------------------------------------------------------------------------------------------- |
| `...props` | `React.ComponentProps<typeof Button>` | -       | Any other props are spread to the Button component. Styled with h-8 px-3 text-sm classes by default. |
