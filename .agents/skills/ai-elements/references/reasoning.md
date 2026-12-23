# Reasoning

A collapsible component that displays AI reasoning content, automatically opening during streaming and closing when finished.

The `Reasoning` component displays AI reasoning content, automatically opening during streaming and closing when finished.

See `scripts/reasoning.tsx` for this example.

## Installation

```bash
npx ai-elements@latest add reasoning
```

## Usage in Cognia

See `components/chat/message-parts/reasoning-part.tsx`. Some models return several reasoning parts for one answer: render them in one component so the reader does not see several "Thinking…" indicators.

## Reasoning vs Chain of Thought

Use the `Reasoning` component when your model outputs thinking content as a single block or continuous stream (Deepseek R1, Claude with extended thinking, etc.).

If your model outputs discrete, labeled steps (search queries, tool calls, distinct thought stages), consider using the [Chain of Thought](/components/chain-of-thought) component instead for a more structured visual representation.

## Features

- Automatically opens when streaming content and closes when finished
- Manual toggle control for user interaction
- Smooth animations and transitions powered by Radix UI
- Visual streaming indicator with pulsing animation
- Composable architecture with separate trigger and content components
- Built with accessibility in mind including keyboard navigation
- Responsive design that works across different screen sizes
- Seamlessly integrates with both light and dark themes
- Built on top of shadcn/ui Collapsible primitives
- TypeScript support with proper type definitions

## Props

### `<Reasoning />`

| Prop           | Type                                       | Default | Description                                                                     |
| -------------- | ------------------------------------------ | ------- | ------------------------------------------------------------------------------- |
| `isStreaming`  | `boolean`                                  | `false` | Whether the reasoning is currently streaming (auto-opens and closes the panel). |
| `open`         | `boolean`                                  | -       | Controlled open state.                                                          |
| `defaultOpen`  | `boolean`                                  | `true`  | Default open state when uncontrolled.                                           |
| `onOpenChange` | `(open: boolean) => void`                  | -       | Callback when open state changes.                                               |
| `duration`     | `number`                                   | -       | Duration in seconds to display (can be controlled externally).                  |
| `...props`     | `React.ComponentProps<typeof Collapsible>` | -       | Any other props are spread to the underlying Collapsible component.             |

### `<ReasoningTrigger />`

| Prop                 | Type                                                     | Default | Description                                                                                        |
| -------------------- | -------------------------------------------------------- | ------- | -------------------------------------------------------------------------------------------------- |
| `getThinkingMessage` | `(isStreaming: boolean, duration?: number) => ReactNode` | -       | Optional function to customize the thinking message. Receives isStreaming and duration parameters. |
| `...props`           | `React.ComponentProps<typeof CollapsibleTrigger>`        | -       | Any other props are spread to the underlying CollapsibleTrigger component.                         |

### `<ReasoningContent />`

| Prop       | Type                                              | Default  | Description                                                                |
| ---------- | ------------------------------------------------- | -------- | -------------------------------------------------------------------------- |
| `children` | `string`                                          | Required | The reasoning text to display (rendered via Streamdown).                   |
| `...props` | `React.ComponentProps<typeof CollapsibleContent>` | -        | Any other props are spread to the underlying CollapsibleContent component. |

## Hooks

### `useReasoning`

Access the reasoning context from child components.

```tsx
const { isStreaming, isOpen, setIsOpen, duration } = useReasoning()
```

Returns:

| Prop          | Type                      | Default    | Description                               |
| ------------- | ------------------------- | ---------- | ----------------------------------------- | ------------------------------------------------ |
| `isStreaming` | `boolean`                 | -          | Whether reasoning is currently streaming. |
| `isOpen`      | `boolean`                 | -          | Whether the reasoning panel is open.      |
| `setIsOpen`   | `(open: boolean) => void` | -          | Function to set the open state.           |
| `duration`    | `number                   | undefined` | -                                         | Duration in seconds (undefined while streaming). |
