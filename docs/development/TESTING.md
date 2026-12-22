# Testing Guide

## Testing Stack

Run Jest from the repository root. Use React Testing Library for components.
See [project routing](../../scripts/test/jest-projects.mjs) for suite selection
and [workflow checks](WORKFLOW.md#gates-stage-8) for Playwright, Rust and sidecar tests.

## Running Tests

### Run all tests

`pnpm test` runs the Jest projects.

### Run tests in watch mode

`pnpm test:watch`

### Run tests with coverage

Run `pnpm test:coverage` only on explicit request. See [Coverage Reports](#coverage-reports).

### Run specific test file

`pnpm test -- lib/utils/index.test.ts`

### Run tests matching a pattern

`pnpm test -- lib/utils/index.test.ts --testNamePattern="cn"`

## Test File Structure

### Test File Organization

Put `*.test.ts` or `*.test.tsx` beside its source, outside `__tests__/` and `tests/`.
Skip new tests in the vendored `components/ui/` and `components/ai-elements/` directories.
Run `pnpm audit:colocated-tests` to check placement.

## Writing Tests

### Component Test Example

In [ShareFilesField](../../components/share/share-files-field.test.tsx), the test
starts with a selection, clicks “Choose files” by role and accessible name,
then checks that the picker opens. Use `userEvent.setup()` and await the click.

### Utility Function Test Example

[The `cn` tests](../../lib/utils/index.test.ts) cover conflicting Tailwind classes
and conditional values next to [the implementation](../../lib/utils/index.ts).

## Coverage Reports

The [coverage runner](../../scripts/test/run-coverage.mjs) merges V8 shards.
The [merger](../../scripts/test/merge-coverage.mjs) writes `coverage/coverage-final.json`,
`coverage/lcov.info` and the HTML report by default. Jest emits JUnit XML
separately when `CI` or `JEST_JUNIT_OUTPUT_NAME` is set.

### Viewing Coverage Report

Open `coverage/lcov-report/index.html` in a browser. Use `open` on macOS,
`xdg-open` on Linux or `start` in Windows Command Prompt.

## Jest Configuration

[jest.config.ts](../../jest.config.ts) owns aliases, environments, coverage and
reporters. If a Node suite needs Dexie, localStorage or a window stub, put
`/** @jest-environment jsdom */` at the top of the test file.

## Mocked Modules

[jest.setup.ts](../../jest.setup.ts) supplies the shared Next.js mocks.

- `next/image` - Mocked to render as standard `<img>` tag
- `next/navigation` - Mocked router hooks (useRouter, usePathname, useSearchParams)

## CI/CD Integration

Routine pull requests run affected suites without full coverage. See
[CI tiers](CI_CD.md#tiers) and the [coverage policy](CI_CD.md#coverage).

### GitHub Actions Workflow

[CI](../../.github/workflows/ci.yml) and [tagged releases](../../.github/workflows/release.yml)
call [test.yml](../../.github/workflows/test.yml). Use its `workflow_dispatch`
to debug the suite separately.

### Setting up Codecov (Optional)

The [Codecov step](CI_CD.md#codecov) is commented out. Setting `CODECOV_TOKEN`
alone does not enable uploads.

## Best Practices

### 1. Test Behavior, Not Implementation

❌ Bad:

```typescript
expect(component.state.count).toBe(1)
```

✅ Good:

```typescript
expect(screen.getByText("Count: 1")).toBeInTheDocument()
```

### 2. Use Accessible Queries

Prefer queries that reflect how users interact with your app:

1. `getByRole` - Best for most elements
2. `getByLabelText` - Good for form fields
3. `getByPlaceholderText` - For inputs without labels
4. `getByText` - For non-interactive elements
5. `getByTestId` - Last resort

### 3. Use User Events

Use `@testing-library/user-event` instead of `fireEvent`:

❌ Bad:

```typescript
fireEvent.click(button)
```

✅ Good:

```typescript
const user = userEvent.setup()
await user.click(button)
```

### 4. Clean Up After Tests

Jest clears mock calls before each test (`clearMocks`). Restore spies, real
timers and other global state you replace during a test.

### 5. Test Accessibility

Query by role and accessible name. Check the state exposed to assistive
technology, such as `aria-expanded` on the picker in the [component example](#component-test-example).

## Troubleshooting

### Tests are slow

- [Run a single file](#run-specific-test-file) and narrow it by [test name](#run-tests-matching-a-pattern).
- Use `pnpm test:changed` for tests affected by the diff against `origin/dev`.

### Module not found errors

- Check that path aliases in `jest.config.ts` match `tsconfig.json`
- Ensure the module is properly mocked if it's a Next.js-specific module

### Coverage not collected

- Verify the file is in the `collectCoverageFrom` patterns in `jest.config.ts`
- Check that the file isn't in `coveragePathIgnorePatterns`

## Resources

- [Jest Documentation](https://jestjs.io/)
- [Testing Library Documentation](https://testing-library.com/docs/react-testing-library/intro/)
- [Testing Library Cheatsheet](https://testing-library.com/docs/react-testing-library/cheatsheet)
- [Common Testing Mistakes](https://kentcdodds.com/blog/common-mistakes-with-react-testing-library)
