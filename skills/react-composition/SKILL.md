---
name: react-composition
description: Write JSX conditions and callbacks, design React compound component APIs, or refactor components with repeated mode branches, dense rendering logic, or shared interactions.
---

# React composition

## JSX readability

- Before `return`, compute comparisons, type checks, predicate calls and combinations of flags into booleans named for the UI decision. Use those names in JSX branches and boolean props. Use an existing boolean directly when it already expresses the condition.
- Define handlers and other callbacks used by JSX as named functions in the component body before `return`. Pass the function by reference. If a callback prop already has the right signature and behavior, pass it through directly.

```tsx
const isBulkOrder = typeof quantity === "number" && quantity > 12

function handleReview() {
  onReview(order.id)
}

return isBulkOrder ? (
  <Button onClick={handleReview}>Review bulk order</Button>
) : null
```

This keeps the UI structure visible in the return. Memoization across renders is a separate performance decision.

## Component boundaries

Read the component and its callers. Name the behavior that is hard to change, then choose the smallest split that makes it clear.

| What makes the change hard? | Where the responsibility belongs |
| --- | --- |
| Rendering interleaves business rules or derived values. | Extract a pure function close to the feature. |
| Timers, subscriptions, or cleanup obscure the interaction. | Keep that lifecycle in a private hook with a clear purpose. |
| A section of a fixed layout has its own responsibility. | Extract a private component with direct props or `children`. |
| One mode drives several regions of the UI. | Compose explicit variants from shared parts. Keep independent props such as `disabled`. |
| Callers need to choose, reorder, or replace parts. | Expose those parts through a compound API. |

## Design the public API

Use the exported component as the renderable root, with parts exposed as static properties and passed as children. For example, render `<Disclosure>` with `<Disclosure.Trigger>` and `<Disclosure.Panel>`. In TypeScript, `Object.assign(DisclosureView, { Trigger, Panel })` preserves the types of the root and its parts.

Expose only the parts callers need to compose. Keep feature-specific assemblies behind their existing public API when callers use a single layout.

## Place shared state

Keep state in the part that owns it when it has a single consumer. Pass it through props when the composition has a fixed shape and the relationship is clear. If independently arranged parts need the same state or actions, let the root provide a private context scoped to each instance.

Verify the assembled behavior through the public component, including keyboard interaction when relevant. Give a part its own test when consumers rely on a separate contract. For React test authoring, follow [frontend-testing-library](../frontend-testing-library/SKILL.md).
