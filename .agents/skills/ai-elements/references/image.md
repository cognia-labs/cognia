# Image

Displays AI-generated images from the AI SDK.

The `Image` component displays AI-generated images from the AI SDK. It accepts a [`Experimental_GeneratedImage`](/docs/reference/ai-sdk-core/generate-image) object from the AI SDK's `generateImage` function and automatically renders it as an image.

See `scripts/image.tsx` for this example.

## Installation

```bash
npx ai-elements@latest add image
```

## Usage in Cognia

See `components/chat/renderers/image-block.tsx` for how Cognia renders an image part.

## Features

- Accepts `Experimental_GeneratedImage` objects directly from the AI SDK
- Automatically creates proper data URLs from base64-encoded image data
- Supports all standard HTML image attributes
- Responsive by default with `max-w-full h-auto` styling
- Customizable with additional CSS classes
- Includes proper TypeScript types for AI SDK compatibility

## Props

### `<Image />`

| Prop        | Type                          | Default | Description                                           |
| ----------- | ----------------------------- | ------- | ----------------------------------------------------- |
| `alt`       | `string`                      | -       | Alternative text for the image.                       |
| `className` | `string`                      | -       | Additional CSS classes to apply to the image.         |
| `...props`  | `Experimental_GeneratedImage` | -       | The image data to display, as returned by the AI SDK. |
