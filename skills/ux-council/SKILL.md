---
name: ux-council
description: "Use Lazyweb and Duo Gallery to research an interaction, analyze an existing screen, and recommend what to prototype."
disable-model-invocation: true
---

# UX council

Run only on explicit invocation. Identify the interaction, platform, user goal, and any visual direction from the request and product context. Ask one focused question only if the interaction remains unclear. Treat visual quality and the paid offer as distinct parts of the brief.

## References

- Use Lazyweb for one read-only reference search. Use flows or experiments for multi-step behavior and screens for a single screen. Request up to three results.
- For an iOS brief that benefits from visual references, use Duo Gallery to search by app, category, or interface pattern. Translate themes into concrete targets such as a game home screen or an upgrade CTA, and prefer closed-device screenshots for a phone layout.

Inspect available screenshots and retain only references that inform the interaction or visual direction. If none qualify, continue with the report or the evidence available.

## Existing screen

For a design critique or improvement of an existing screen, ground a Lazyweb report in a capture of the actual feature. For a new screen or a references-only request, go straight to the recommendation. If the report tools are unavailable, say so and base the recommendation on the references.

1. Reuse an attached or local capture if it shows the right screen and state. Otherwise, use the project's preview or dev entry point and the available browser, simulator, or emulator. Navigate to the target state and capture it. On iOS, use `xcrun simctl io booted screenshot <path>` when the target is visible on the booted simulator. Inspect the capture and verify the feature and state before sending it. Use a demo account or redact private data when needed.
2. If the screen cannot be reached or captured, ask for a screenshot of the specific screen and state. Continue with the reference comparison while waiting. When the user supplies the capture, resume from the report step and reuse the references already collected.
3. Use `lazyweb_generate_report` with the capture, platform, closest screen type, and brief. Use `improve` for design quality, `optimize` for a stated metric, or `add` for a specific addition. Include the requested visual direction in `intent` and the free/paid boundary in `product_brief` when relevant. Consult the tool schema for image transport.
4. Poll `lazyweb_get_report` with the returned job ID until the report is ready or fails. Inspect the report when accessible. Include the shareable `result.url` in the final answer whenever generation succeeds. Keep the private browser handoff out of the answer. If Lazyweb is unavailable or the report fails, state the limitation and synthesize the available evidence.

## Recommendation

End with one concrete recommendation for what to change or prototype. Describe the user's action, the immediate feedback, and what they can do next. Cite up to two useful references and identify what to borrow from each. Attribute findings to the screenshot, described steps, the report, or your inference. Report measured outcomes only when a source supplies them. Give one observable signal to evaluate the recommendation.
