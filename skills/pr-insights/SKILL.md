---
name: pr-insights
description: Analyze archived PR review usage, model comparisons, cost, recurring human misses and opportunities to improve reviewer prompts.
---

# Evidence before tuning

Run `pr-flow insights` globally or pass `--company NAME`, `--org OWNER`, `--repo OWNER/REPO` and `--since 30d`. Include sample sizes, model identifiers and reviewer versions. Separate reported USD from actual billing and unknown costs. Flag tiny samples and missing usage.

Report quality counts and denominators when available. Acceptance and rejection rates use decided published findings. Documented reproductions are a lower bound among accepted findings. Missing evidence is unknown.

Compare unique useful findings and repeated human misses where labels exist. Exact overlap undercounts paraphrases. Never infer that a quiet specialist is dispensable or that an accepted suggestion proves a prevented defect. Show the evidence for each proposed trigger, reviewer or routing change, an uncertainty assessment and a way to test it. Do not change settings or prompts.

Check unknownModelRuns, incompleteUsageRuns and exclusiveRuns before comparing reviewers. A configured alias or default does not establish the model used. Report tokens per accepted and exclusively accepted finding when available. Group rejectionReasons and missesBySource, distinguish explicit external miss labels from inferred overlap, and never treat missing labels as zero defects.
