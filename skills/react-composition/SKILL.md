---
name: react-composition
description: Apply before editing or reviewing any JSX, including a single prop or callback, and verify the resulting diff. Also use when splitting components, extracting React hooks or utilities, designing compound components, or sharing state between parts.
---

# React composition

## JSX readability

- Before `return`, compute comparisons, type checks, predicate calls and combinations of flags into booleans named for the UI decision. Use those names in JSX branches and boolean props. Use an existing boolean directly when it already expresses the condition.
- Define event handlers and other non-rendering callbacks before `return` and pass them by reference. Pass an existing callback through when its signature and behavior already fit.
- Extract a local helper that builds JSX into a named child component in its own file. When a library accepts JSX children and exposes the needed value through a hook, render the children directly and read the value where it is used. For example, a query error boundary can render the page directly and its retry UI can read the reset function from context.
- When a list or library requires a rendering callback, have it return a single named child. Keep the adapter at module scope when it only uses its arguments. Keep it local only when it forwards values from the parent to that child.

```tsx
const isBulkOrder = typeof quantity === "number" && quantity > 12

function handleReview() {
  onReview(order.id)
}

return isBulkOrder ? (
  <Button onClick={handleReview}>Review bulk order</Button>
) : null
```

## Verify the diff

Check the first use before repeating a JSX pattern across files. Before committing or finishing a review, inspect every added or changed callback, including those in new files, named render helpers and functions passed as children. Fix each event prop that defines its handler inline. For each local callback returning JSX, identify the parent value it forwards and the single child it renders. If either is missing, apply the extraction rule above. Flag the same cases in a code review.

## Component boundaries

Read the component and its callers. Identify a change that currently requires editing several branches, or a behavior the render function obscures. Use file length as a prompt to investigate.

- Extract domain calculations and eligibility rules into pure functions when they obscure rendering. Isolate timers or subscriptions in a private hook when their lifecycle has a clear purpose.
- Name a hook file after its export in `useCamelCase`, for example `useRangeSelection.ts` and its colocated `useRangeSelection.test.tsx`. Reserve `hooks/` for hooks and their tests. Keep pure utilities and their tests together in the feature’s utility directory.
- Define at most one React component per file, including private children and compound component parts. Put each extracted component in its own file beside its parent. Direct props and `children` suit a fixed layout.
- Compose explicit variants when the same mode determines several parts of the UI, or callers need different arrangements of the same parts. Keep ordinary independent flags such as `disabled`.

## Public API

Export the renderable component as the root. Attach public parts as static properties and accept them through `children`. Omit the public `.Root` alias.

```tsx
<MyComponent>
  <MyComponent.Icon />

  <MyComponent.Label>Orders</MyComponent.Label>
</MyComponent>
```

For example, `export const MyComponent = Object.assign(MyComponentView, { Icon, Label })` preserves TypeScript inference for the root and its parts. Expose a part when a caller needs to choose, order, or replace it. A feature such as `SelectionIsland` can compose private parts behind its existing public component.

## Shared state

An icon and a label can render with their own props. Introduce a **private context** when freely arranged parts need to coordinate on the same state or actions, such as a trigger and a panel that both need the open state. The root wraps its children in the provider, scoped to that instance. Keep state local to the part that owns it when it has a single consumer.

Verify the assembly through its public behavior, including keyboard interaction when relevant. Exercise the private context by using the component. Add a separate test for a part when it has an independent contract.

For examples of explicit variants, see [Vercel’s composition patterns](https://github.com/vercel-labs/agent-skills/blob/a5343bd997c4cc4d8bf2ca61021bdc74b4d6c9d5/skills/composition-patterns/SKILL.md). The [Stockline spec](https://linear.app/stockline/document/proposition-decomposer-les-composants-react-et-tester-leur-contrat-094f0093d5da) illustrates the selection bar and the message composer.
