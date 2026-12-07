---
name: typescript-unit-tests
description: Write or review TypeScript unit tests, with readable scenario names, deliberate test doubles, and isolation of network, time, and mutable state.
---

# Structure TypeScript unit tests

Identify a promise a caller relies on and a plausible change that would break it. Exercise the public entry point with the project's configured test runner. For React interactions, follow [frontend-testing-library](../frontend-testing-library/SKILL.md).

## Make each failure readable

- Group related cases under the contract they exercise. Use a single case when its title carries enough context. Add a subgroup when its shared condition helps explain each failure.
- Name the behavior and the condition. “Preserves input order when scores tie” identifies the promise. Keep the decisive inputs, action, and expected result visible together.
- Use parameterized cases when the action is the same and only inputs and expected results vary. Give each case a name that identifies the failing input or condition.

## Choose test doubles at the boundary

| What the scenario needs | How to exercise it |
| --- | --- |
| An internal parser, scorer, provider, or application module | Use the real code with a small fixture and assert the result. |
| HTTP success, rejection, or retry | Keep the real client where practical. Intercept requests at the HTTP boundary and return a response for each expected call. Surface unexpected requests through the test harness. |
| A public callback or outbound SDK effect | Record the payload or delivery when it is the promised result. Scope the double to the case or suite, and restore it afterward. |
| A deadline or asynchronous completion | Advance a controlled clock for deadlines and await an observable result for completion. Restore the clock afterward. |

## Keep tests independent

Give each case fresh mutable state. Reset per-test handlers, spies, and timers. Keep cases that override shared state sequential unless the runner isolates them. A case should produce the same result alone or in the full suite.

Keep unit tests offline, including requests to localhost. A test that needs a listening service or database belongs in integration with a provisioned test dependency.
