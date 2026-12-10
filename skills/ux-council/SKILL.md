---
name: ux-council
description: "Compare UX references from Lazyweb and Refero and recommend one interaction to prototype."
disable-model-invocation: true
---

# UX council

Run only when the user explicitly invokes this skill. Identify the interaction, platform, and user goal from the request and available context. If the interaction is unclear, ask one focused question before searching.

Use the same brief for both providers. Search independently, in parallel if available. Send only the product context needed for the search.

- **Lazyweb** — make at most one read-only research call. Prefer a flow or experiment search for a multi-step behavior, or a screen search for feedback within one screen. Ask for up to three relevant references if the tool supports a limit.
- **Refero** — make at most one read-only research call. Choose a flow or screen search for the target platform and ask for up to three relevant references if supported.

Use only the results from that pass. A failure, empty result, or missing provider ends its pass. Continue with the available material. Skip retries, query refinements, separate image fetches, and follow-up calls. Treat another pass as a new explicit request.

Give one recommendation for the user's product. Describe what the user does, what the interface shows immediately, and what the user can do next. Cite up to two useful references per provider and explain how their patterns agree or differ. Say which provider was unavailable or returned no usable evidence. Report whether the recommendation comes from visible screenshots, described steps, or an inference. Describe measured outcomes only when the source reports them. End with one observable signal that would help evaluate the prototype.
