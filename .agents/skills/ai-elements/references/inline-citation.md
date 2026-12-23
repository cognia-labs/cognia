# Inline Citation

A hoverable citation component that displays source information and quotes inline with text, perfect for AI-generated content with references.

The `InlineCitation` component provides a way to display citations inline with text content, similar to academic papers or research documents. It consists of a citation pill that shows detailed source information on hover, making it perfect for AI-generated content that needs to reference sources.

See `scripts/inline-citation.tsx` for this example.

## Installation

```bash
npx ai-elements@latest add inline-citation
```

## Usage in Cognia

See `components/chat/message-parts/sources-part.tsx` for how Cognia renders citations from a message's sources.

## Features

- Hover interaction to reveal detailed citation information
- **Carousel navigation** for multiple citations with prev/next controls
- **Live index tracking** showing current slide position (e.g., "1/5")
- Support for source titles, URLs, and descriptions
- Optional quote blocks for relevant excerpts
- Composable architecture for flexible citation formats
- Accessible design with proper keyboard navigation
- Seamless integration with AI-generated content
- Clean visual design that doesn't disrupt reading flow
- Smart badge display showing source hostname and count

## Props

### `<InlineCitation />`

| Prop       | Type                    | Default | Description                                          |
| ---------- | ----------------------- | ------- | ---------------------------------------------------- |
| `...props` | `React.ComponentProps<` | -       | Any other props are spread to the root span element. |

### `<InlineCitationText />`

| Prop       | Type                    | Default | Description                                                |
| ---------- | ----------------------- | ------- | ---------------------------------------------------------- |
| `...props` | `React.ComponentProps<` | -       | Any other props are spread to the underlying span element. |

### `<InlineCitationCard />`

| Prop       | Type                    | Default | Description                                            |
| ---------- | ----------------------- | ------- | ------------------------------------------------------ |
| `...props` | `React.ComponentProps<` | -       | Any other props are spread to the HoverCard component. |

### `<InlineCitationCardTrigger />`

| Prop       | Type                    | Default | Description                                                                    |
| ---------- | ----------------------- | ------- | ------------------------------------------------------------------------------ |
| `sources`  | `string[]`              | -       | Array of source URLs. The length determines the number displayed in the badge. |
| `...props` | `React.ComponentProps<` | -       | Any other props are spread to the underlying button element.                   |

### `<InlineCitationCardBody />`

| Prop       | Type                    | Default | Description                                       |
| ---------- | ----------------------- | ------- | ------------------------------------------------- |
| `...props` | `React.ComponentProps<` | -       | Any other props are spread to the underlying div. |

### `<InlineCitationCarousel />`

| Prop       | Type                                    | Default | Description                                                      |
| ---------- | --------------------------------------- | ------- | ---------------------------------------------------------------- |
| `...props` | `React.ComponentProps<typeof Carousel>` | -       | Any other props are spread to the underlying Carousel component. |

### `<InlineCitationCarouselContent />`

| Prop       | Type                    | Default | Description                                                             |
| ---------- | ----------------------- | ------- | ----------------------------------------------------------------------- |
| `...props` | `React.ComponentProps<` | -       | Any other props are spread to the underlying CarouselContent component. |

### `<InlineCitationCarouselItem />`

| Prop       | Type                    | Default | Description                                       |
| ---------- | ----------------------- | ------- | ------------------------------------------------- |
| `...props` | `React.ComponentProps<` | -       | Any other props are spread to the underlying div. |

### `<InlineCitationCarouselHeader />`

| Prop       | Type                    | Default | Description                                       |
| ---------- | ----------------------- | ------- | ------------------------------------------------- |
| `...props` | `React.ComponentProps<` | -       | Any other props are spread to the underlying div. |

### `<InlineCitationCarouselIndex />`

| Prop       | Type                    | Default | Description                                                                                         |
| ---------- | ----------------------- | ------- | --------------------------------------------------------------------------------------------------- |
| `...props` | `React.ComponentProps<` | -       | Any other props are spread to the underlying div. Children will override the default index display. |

### `<InlineCitationCarouselPrev />`

| Prop       | Type                                            | Default | Description                                                              |
| ---------- | ----------------------------------------------- | ------- | ------------------------------------------------------------------------ |
| `...props` | `React.ComponentProps<typeof CarouselPrevious>` | -       | Any other props are spread to the underlying CarouselPrevious component. |

### `<InlineCitationCarouselNext />`

| Prop       | Type                                        | Default | Description                                                          |
| ---------- | ------------------------------------------- | ------- | -------------------------------------------------------------------- |
| `...props` | `React.ComponentProps<typeof CarouselNext>` | -       | Any other props are spread to the underlying CarouselNext component. |

### `<InlineCitationSource />`

| Prop          | Type                    | Default | Description                                       |
| ------------- | ----------------------- | ------- | ------------------------------------------------- |
| `title`       | `string`                | -       | The title of the source.                          |
| `url`         | `string`                | -       | The URL of the source.                            |
| `description` | `string`                | -       | A brief description of the source.                |
| `...props`    | `React.ComponentProps<` | -       | Any other props are spread to the underlying div. |

### `<InlineCitationQuote />`

| Prop       | Type                    | Default | Description                                                      |
| ---------- | ----------------------- | ------- | ---------------------------------------------------------------- |
| `...props` | `React.ComponentProps<` | -       | Any other props are spread to the underlying blockquote element. |
