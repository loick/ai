---
name: ci-optimization
description: Investigate and benchmark slow or costly CI, pre-commit or pre-push hooks, CPU or memory contention across builds and coding agents, and repeated agent fixes or corrective pushes. Decide what to test when writing or reviewing a CI workflow or script.
---

# Optimize CI and local Git hooks

For a workflow test review, go directly to [Choose what to test](#choose-what-to-test). For a slow commit or push, start with [local hooks](#measure-local-hooks). For repeated pushes or fix loops, [measure agent iteration costs](#measure-agent-iteration-costs). For CI performance, start with real runs.

External links are optional background. Consult them only when a specific question calls for the source.

## Measure local hooks

1. Reproduce the actual hook in a disposable checkout with the same configuration, staged changes and unstaged edits. For pre-push, seed a disposable remote with the original destination refs and replay the same updates, including ref creations and deletions. If the hook uses the remote name or URL, replay its arguments and ref input in a network-isolated sandbox with credentials redacted. Route all remote queries and pushes to the seeded disposable remote. If remote behavior cannot be reproduced, identify the affected paths and exclude them from benchmark conclusions. Keep the original index, working tree and remote untouched.
2. Time the entire hook and each child command. Record machine limits, CPU saturation, peak memory across the process tree, swap activity and any crashes. Count concurrent hooks, tasks per hook and workers per tool. Check for overlapping writes by formatters and fixers before running tasks together.
3. For independent tasks such as lint and type checking, compare the current schedule with serial execution, then try a worker cap separately. Repeat paired trials from the same state, first in isolation and then under typical concurrent agent load. Match cache warmth and inputs. Stop if memory pressure or instability puts the machine at risk.
4. Choose the fastest stable schedule that keeps the workstation responsive. Report whole-hook and individual timings separately. Compare executed checks and their inputs against the baseline. Verify a clean change passes. Exercise each mandatory check in isolation within the hook. Verify each rejecting check independently blocks a bad change. After both successful and rejected runs, compare exit status, any repairs, staged content and preservation of unstaged edits against baseline, including partially staged files. Keep the checks enabled.

Nested parallelism can exhaust a shared machine. For example, [TypeScript 7](https://devblogs.microsoft.com/typescript/announcing-typescript-7.0/) can parallelize type checking inside a parallel build. Vary one documented limit per trial, such as build concurrency with type-checker parallelism fixed or vice versa.

## Start with real runs

1. Check existing measurements, issues, and PRs. Find prior experiments and identify what has changed enough to justify repeating one.
2. Compare recent runs for similar PRs. Find the last required check to finish and the step holding it up. Distinguish runner queue time, setup, execution, and reporting.
3. Trace the decision to the workflow. Identify the exact path or dependency that triggered a job. Support timing claims with step durations and links to run logs.

Set the target before choosing an experiment, such as p95 time to the required verdict or monthly runner cost. Measure verdict time and total runner minutes separately. For latency, report p50 and p95 with the population, period, and included outcomes. Treat missing telemetry as unknown. Check whether the mix of PRs changed before attributing a dashboard trend to an optimization.

When failures or retries drive the wait, measure first-attempt failure rate, pass-on-retry rate, and minutes spent rerunning. Compare attempts on the same revision and keep the original failure visible. Classify confirmed regressions, intermittent failures, runner failures, and unknowns separately. [Google's experience with flaky tests](https://testing.googleblog.com/2016/05/flaky-tests-at-google-and-how-we.html)

## Measure agent iteration costs

- **Queued builds.** Compare peak and off-peak waits for similar changes. If eligible runners sit idle, inspect provider limits, concurrency groups and scheduler rules before adding capacity. Measure push-to-verdict time separately from workflow runtime. [Harness on bursts of PR checks](https://www.harness.io/blog/when-code-stops-being-the-bottleneck)
- **Repeated fixes.** When task identifiers are available, group runs across revisions by task. Separate same-revision retries from corrective pushes. Track time to first actionable failure, attempts to green and total runner minutes per task. Report abandoned and unfinished tasks separately.
- **Recurring diagnostics.** For a frequent lint or type error, replay the same failures with and without a concrete repair example in the diagnostic. Start each trial in a fresh session with identical initial context and a fresh copy of the same failing checkout. Hold the model, tools and rules fixed. Compare first-fix success and verify the agent fixed the code without suppressing the check. [OpenAI on agent-facing diagnostics](https://openai.com/index/harness-engineering/)

## Pick the smallest useful experiment

- **Avoid unnecessary work.** Look for broad triggers, duplicate steps, and results that can be reused. Verify a change that should trigger the check and one that can safely skip it.
- **Cancel superseded PR runs.** Measure runner minutes spent on an earlier revision after a new commit lands. If cancellation would help, cancel older runs of the same workflow for that PR and verify the latest revision receives every required verdict.
- **Keep tests that catch regressions.** Name the behavior and a realistic bug that would fail the test. For agent-generated tests, also try a behavior-preserving refactor such as renaming a private helper. The test should survive the refactor and catch the bug. Consolidate duplicates around the strongest test. When practical, introduce the bug in a controlled experiment and check that the retained test catches it.
- **Reuse valid results.** Before narrowing a suite, check whether its full result is reusable. Every required check needs a verdict on the merge candidate. Reuse a trusted passing result only when all inputs to that check match the candidate, including transitive dependencies, test configuration, and runtime. Otherwise run the check. Verify a cache hit with an unrelated change (e.g., CSS for an API suite) and a miss with a changed input (e.g., a shared API schema).
- **Trace slow setup across steps.** Time checkout, cache transfer and extraction, and service startup at normal concurrency. If a downstream step slows after a large restore, check disk and network load. Measure warm restores and cold misses, including upload cost, against rebuilding. Consider reusing a schema or build artifact keyed to its inputs. [Shopify's fast CI project](https://shopify.engineering/faster-shopify-ci)
- **Fetch what each job consumes.** Count repeated downloads of the same revision across the job matrix. A diff-only job can use the provider's exact base-to-head change list. Use a checkout with the paths and history the job actually reads, and fall back to the complete diff when the API result is incomplete. [Anthropic on avoiding checkouts](https://www.anthropic.com/research/redesigning-source-control) · [OpenAI on concurrent Git fetches](https://openai.com/index/scaling-git-at-openai/)
- **Surface failures sooner.** If red feedback is the problem, benchmark reordering checks against time to the first actionable failure while keeping the required test inventory intact. Check time to green too. [Shopify's test prioritization experiment](https://shopify.engineering/test-budget-time-constrained-ci-feedback)
- **Size and balance the work that remains.** Measure imports, test execution, and resource saturation before changing the runner, worker count, or shards. When shards finish unevenly, balance them using per-file timings from full runs on the default branch.

## Choose what to test

Name the failure a developer or downstream job would observe. If the normal PR run exercises that path and reliably exposes the failure, that run is enough. Add a focused test for a decision CI could silently get wrong.

- Exercise the entry point CI uses. Feed changed paths to the real selector and check which jobs it selects, or inspect the artifact produced by a release build. To check that warnings block a merge, give the repository's typecheck command a warning-only fixture and assert that it fails. Adding the warning flag in the test itself would hide its removal from CI.
- Read the workflow configuration directly when a separate requirement defines the expected value. For example, compare the oldest runtime in the matrix with the minimum the package promises to support. [Shopify's CI matrix test](https://github.com/Shopify/job-iteration/blob/54661e3b19e6da34f46cefa2dcde06a5cf81d2f0/test/ci_matrix_test.rb#L7-L47)
- Drop assertions that only repeat a command line or recheck a pinned tool's built-in behavior. A test of the typecheck verdict should still pass if someone reorders equivalent flags or changes worker count.

## Verify changes to test selection

Freeze the proposed selection before observing outcomes, then run the full suite on the same revision. Compare how many confirmed faulty revisions would still be blocked, how many would be missed, and how much work would be avoided. Count a revision as caught if at least one selected test would report the regression. Report intermittent failures separately and give the number of faulty revisions observed. Run the full suite when selection inputs are missing or ambiguous. [Meta's predictive test selection study](https://arxiv.org/abs/1810.05286)

For a fast exploratory loop, keep any sampled tests reproducible across attempts by recording the seed and selected test identities. Always include targeted regression tests. [Anthropic's compiler experiment](https://www.anthropic.com/research/building-c-compiler)

Limit reduced suites to local iteration and PR feedback. Preserve mandatory hook checks. Account for the full suite on the merge candidate through execution or valid cached results. In a controlled trial, verify that a regression missed by the PR selector still blocks the merge.

## Investigate the merge queue when it dominates

Measure queue wait after approval, time spent validating the combined merge candidate, and time lost to invalidated or rebuilt groups. Compare total runner minutes and merge throughput when changing batch size or concurrency. Preserve required checks on the revision each policy is meant to validate. Check whether a failing PR causes unrelated PRs to rerun. [GitHub's merge queue rollout](https://github.blog/engineering/engineering-principles/how-github-uses-merge-queue-to-ship-hundreds-of-changes-every-day/)

## Measure and decide

Compare baseline and variant on the same code. Keep test inventory, runner class, worker count, coverage mode, and cache conditions fixed except for the variable under test. When replacing a tool, run both on the same known failures and list any diagnostics or tests the replacement misses. For sharding, verify the expected test identities by file, project, and runtime. Each identity should run exactly once per variant. Compare the longest shard and total runner time.

If one outlier drives the result, compare the same files across variants. A few slow files give you specific tests to investigate. A slowdown across most files warrants another paired comparison with fresh runners. Keep the outlier in the report.

Report the before-and-after numbers against the target, the cause of the slowdown, and the evidence for equivalent coverage. When runner rates change, use measured usage and the applicable rates to estimate the monthly cost difference. Label estimates separately. When implementation is requested, open a focused PR if the gain holds and the required checks stay covered. Otherwise, record the result and what evidence would justify revisiting it.

The original case study is [Making OpenClaw CI faster and 95% cheaper](https://vincent.build/openclaw-ci-cost-reduction/).
