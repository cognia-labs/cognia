# Web Preview

A composable component for previewing the result of a generated UI, with support for live examples and code display.

The `WebPreview` component provides a flexible way to showcase the result of a generated UI component, along with its source code. It is designed for documentation and demo purposes, allowing users to interact with live examples and view the underlying implementation.

See `scripts/web-preview.tsx` for this example.

## Installation

```bash
npx ai-elements@latest add web-preview
```

## Usage in Cognia

See `components/browser/browser-web-fallback.tsx`.

## Features

- Live preview of UI components
- Composable architecture with dedicated sub-components
- Responsive design modes (Desktop, Tablet, Mobile)
- Navigation controls with back/forward functionality
- URL input and example selector
- Full screen mode support
- Console logging with timestamps
- Context-based state management
- Consistent styling with the design system
- Easy integration into documentation pages

## Props

### `<WebPreview />`

| Prop          | Type                                   | Default | Description                                 |
| ------------- | -------------------------------------- | ------- | ------------------------------------------- |
| `defaultUrl`  | `string`                               | -       | The initial URL to load in the preview.     |
| `onUrlChange` | `(url: string) => void`                | -       | Callback fired when the URL changes.        |
| `...props`    | `React.HTMLAttributes<HTMLDivElement>` | -       | Any other props are spread to the root div. |

### `<WebPreviewNavigation />`

| Prop       | Type                                   | Default | Description                                             |
| ---------- | -------------------------------------- | ------- | ------------------------------------------------------- |
| `...props` | `React.HTMLAttributes<HTMLDivElement>` | -       | Any other props are spread to the navigation container. |

### `<WebPreviewNavigationButton />`

| Prop       | Type                                  | Default | Description                                                              |
| ---------- | ------------------------------------- | ------- | ------------------------------------------------------------------------ |
| `tooltip`  | `string`                              | -       | Tooltip text to display on hover.                                        |
| `...props` | `React.ComponentProps<typeof Button>` | -       | Any other props are spread to the underlying shadcn/ui Button component. |

### `<WebPreviewUrl />`

| Prop       | Type                                 | Default | Description                                                             |
| ---------- | ------------------------------------ | ------- | ----------------------------------------------------------------------- |
| `...props` | `React.ComponentProps<typeof Input>` | -       | Any other props are spread to the underlying shadcn/ui Input component. |

### `<WebPreviewBody />`

| Prop       | Type                                            | Default | Description                                             |
| ---------- | ----------------------------------------------- | ------- | ------------------------------------------------------- |
| `loading`  | `React.ReactNode`                               | -       | Optional loading indicator to display over the preview. |
| `...props` | `React.IframeHTMLAttributes<HTMLIFrameElement>` | -       | Any other props are spread to the underlying iframe.    |

### `<WebPreviewConsole />`

| Prop       | Type                                   | Default | Description                                          |
| ---------- | -------------------------------------- | ------- | ---------------------------------------------------- |
| `logs`     | `Array<{ level: `                      | -       | Console log entries to display in the console panel. |
| `...props` | `React.HTMLAttributes<HTMLDivElement>` | -       | Any other props are spread to the root div.          |
