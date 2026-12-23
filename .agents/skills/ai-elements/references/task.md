# Task

A collapsible task list component for displaying AI workflow progress, with status indicators and optional descriptions.

The `Task` component provides a structured way to display task lists or workflow progress with collapsible details, status indicators, and progress tracking. It consists of a main `Task` container with `TaskTrigger` for the clickable header and `TaskContent` for the collapsible content area.

See `scripts/task.tsx` for this example.

## Installation

```bash
npx ai-elements@latest add task
```

## Usage in Cognia

Nothing imports this primitive today. Task progress in chat has its own Tasks dock, so check that before adopting it.

## Features

- Visual icons for pending, in-progress, completed, and error states
- Expandable content for task descriptions and additional information
- Built-in progress counter showing completed vs total tasks
- Optional progressive reveal of tasks with customizable timing
- Support for custom content within task items
- Full type safety with proper TypeScript definitions
- Keyboard navigation and screen reader support

## Props

### `<Task />`

| Prop          | Type                                       | Default | Description                                                   |
| ------------- | ------------------------------------------ | ------- | ------------------------------------------------------------- |
| `defaultOpen` | `boolean`                                  | `true`  | Whether the task is open by default.                          |
| `...props`    | `React.ComponentProps<typeof Collapsible>` | -       | Any other props are spread to the root Collapsible component. |

### `<TaskTrigger />`

| Prop       | Type                                              | Default  | Description                                                     |
| ---------- | ------------------------------------------------- | -------- | --------------------------------------------------------------- |
| `title`    | `string`                                          | Required | The title of the task that will be displayed in the trigger.    |
| `...props` | `React.ComponentProps<typeof CollapsibleTrigger>` | -        | Any other props are spread to the CollapsibleTrigger component. |

### `<TaskContent />`

| Prop       | Type                                              | Default | Description                                                     |
| ---------- | ------------------------------------------------- | ------- | --------------------------------------------------------------- |
| `...props` | `React.ComponentProps<typeof CollapsibleContent>` | -       | Any other props are spread to the CollapsibleContent component. |

### `<TaskItem />`

| Prop       | Type                    | Default | Description                                       |
| ---------- | ----------------------- | ------- | ------------------------------------------------- |
| `...props` | `React.ComponentProps<` | -       | Any other props are spread to the underlying div. |

### `<TaskItemFile />`

| Prop       | Type                    | Default | Description                                       |
| ---------- | ----------------------- | ------- | ------------------------------------------------- |
| `...props` | `React.ComponentProps<` | -       | Any other props are spread to the underlying div. |
