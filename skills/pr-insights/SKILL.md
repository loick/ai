---
name: pr-insights
description: Analyze PR Flow logs, recurring failures, recovery rates and regressions after fixes. Compare review models, costs, coverage and human misses.
---

# Evidence before tuning

Run `pr-flow insights` globally or pass `--company NAME`, `--org OWNER`, `--repo OWNER/REPO` and `--since 30d`. Include sample sizes, model identifiers and reviewer versions. Separate reported USD from actual billing and unknown costs. Flag tiny samples and missing usage.

## Diagnose failures and check fixes

Start with `diagnostics`. Separate distinct reports from occurrences. Rank `byCause` by unrecovered occurrences and show recovered / occurrences for each leading cause. Treat zero occurrences as no sample. Recovery describes the outcome recorded for the operation. For eventual recovery, require separate timestamps and equal follow-up time or flag the comparison as inconclusive. Flag inferred causes and `unreadableReports` (counted before repository filtering). Scoped results can omit unlinked incidents.

For each relevant fix, verify when it became active. Compare equal, non-overlapping windows on either side with the same scope. Use dated records or saved snapshots. Two rolling `--since` queries overlap, and daily summaries use the last occurrence. Exclude summaries crossing any window boundary and disclose gaps. If a baseline is unavailable, report the current state and what to collect next.

Show counts and rate changes with comparable denominators (e.g. failures per 100 attempts when attempts are recorded). Check changes in traffic, `reviewModes`, reviewer versions and logging coverage before attributing a regression to a fix.

## Assess reviewer quality and coverage

Report quality counts and denominators when available. Acceptance and rejection rates use decided published findings. Documented reproductions are a lower bound among accepted findings. Missing evidence is unknown.

Compare unique useful findings and repeated human misses where labels exist. Exact overlap undercounts paraphrases. Never infer that a quiet specialist is dispensable or that an accepted suggestion proves a prevented defect.

Check unknownModelRuns, incompleteUsageRuns and exclusiveRuns before comparing reviewers. A configured alias or default does not establish the model used. Report tokens per accepted and exclusively accepted finding when available. Group rejectionReasons and missesBySource, distinguish explicit external miss labels from inferred overlap, and never treat missing labels as zero defects.

## Compare reviews on the same diff

Use `evaluation` to report sampling exclusions and failures. From `comparisons`, count usable pairs and set aside skipped, modelMismatch and unidentified pairs, including legacy aliases. Group by reported model pair. Compare tokens, reported USD and latency only where both sides have data for that metric. Give the pair count per metric. Compare overlap and severe findings, then verify unique findings against decisions or reproductions before claiming a quality gain.

## Prioritize action

Rank recurring failures, regressions and missed defects by severity, frequency and affected PRs where known. For each proposed fix, reviewer trigger or routing change, give the evidence, uncertainty and a test with a measurable success criterion. Do not change settings or prompts.
