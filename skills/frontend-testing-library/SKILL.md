---
name: frontend-testing-library
description: Write or review frontend logic, React component, and hook tests. Choose which regressions need a component test, API integration, or a browser journey.
---

# Test frontend behavior

Start with a plausible regression. Describe the starting state, what the person does, and what they should observe. Read nearby tests to find the coverage gap and follow the project's test runner and file conventions.

Do not use snapshots in frontend unit or component tests, including inline snapshots and inventories of JSX or rendered markup. Assert the specific visible outcome, returned value or public callback that a regression would change.

## Choose the lowest layer that can observe the failure

| Regression | Test |
| --- | --- |
| A quantity rule accepts an invalid value. | Exercise the pure function's inputs and outputs in a unit test without a DOM. |
| Clearing a selection leaves bulk actions available. | Render the public UI, clear the selection, and check that the actions disappear. Let private parts, hooks, and context run together. |
| A failed save leaves the screen stuck. | Keep the real client and intercept HTTP. Return an error, retry through the UI, and verify that the saved result appears. |
| The API reports success without persisting the change. | Exercise the API with real test persistence. |
| An offline edit disappears after reconnecting and reloading. | Exercise the journey in a real browser with the relevant storage and sync behavior. |

Cover a part directly when consumers rely on its independent behavior. Use a hook test when a reusable hook has a public lifecycle or return contract that callers depend on. Cover private extractions through the public component that uses them.

## Drive the rendered UI

- Render with the providers the scenario needs. Use real translations when accessible names depend on them, and give each test fresh provider state. Seed a cache when the scenario starts with cached data.
- Use the project's interaction helpers and await asynchronous gestures. Find controls by role and accessible name, fields by label, and messages by visible text. Scope repeated controls to a recognizable row, dialog, or region.
- Check current state directly and wait for asynchronous changes, including disappearance. Assert focus, keyboard behavior, or a public callback payload when that is part of the contract.
- With Testing Library, `within` scopes queries. Use `getBy…` for current presence, `findBy…` for asynchronous appearance, and `queryBy…` for current absence. Await asynchronous disappearance with `waitForElementToBeRemoved` when the element is initially present.
- If the project uses a version of `@testing-library/user-event` that supports `setup()`, create a user instance for the test. When using fake timers, pass the runner's timer-advance function to `userEvent.setup({ advanceTimers })` so gestures can finish.
- Check what the user sees at each meaningful step. A retry test should show the error, let the user trigger the retry, and show the result after success.

For scenario names, test doubles, and network isolation, follow [typescript-unit-tests](../typescript-unit-tests/SKILL.md). Run the affected suite through the project's CI test entry point to confirm discovery and execution. For a regression test, verify that the assertion catches the broken behavior whenever it can be reproduced locally.
