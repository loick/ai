# Playbook

The [Manifesto](./MANIFESTO.md) sets the principles. These are engineering defaults. Tune the review targets, time windows, and thresholds to your team's experience.

## Contents

**Choose the work**

- [Intent and success](#intent-and-success)
- [Surfacing unknowns (spec phase)](#surfacing-unknowns-spec-phase)
- [Project forecasting (management)](#project-forecasting-management)

**Set up the work**

- [Knowledge transfer](#knowledge-transfer)
- [Parallelism](#parallelism)
- [Design the environment](#design-the-environment)
- [How much to delegate](#how-much-to-delegate)
- [Security & confidentiality](#security--confidentiality)

**Review and ship**

- [Verification & review](#verification--review)
- [Small PRs](#small-prs)
- [AI-approved merges (when the human is skipped)](#ai-approved-merges-when-the-human-is-skipped)
- [The hard floor: always a human](#the-hard-floor-always-a-human)
- [PR ownership](#pr-ownership)
- [Review SLA](#review-sla)
- [Draft & standby hygiene](#draft--standby-hygiene)
- [Tickets](#tickets)
- [After deployment](#after-deployment)

**Improve the workflow**

- [Loop graduation (WAT)](#loop-graduation-wat)
- [Agent evals & observability](#agent-evals--observability)
- [Model selection](#model-selection)
- [Shared setup](#shared-setup)
- [Context engineering](#context-engineering)

[Sources & further reading](#sources--further-reading)

---

## Intent and success

Use a short brief for consequential work. Ask the agent to draft it from customer reports, usage data, traces, or past decisions. Challenge the evidence before accepting the plan.

| Question | Example — improve onboarding |
| --- | --- |
| Who has a problem? | New workspace admins abandon setup at the invitation step. |
| What's the smallest bet? | Let admins skip invitations and return later. Leave permissions and pricing alone. |
| What proves the change works? | Skipping creates no invitation. Returning lets an admin invite someone exactly once. |
| What proves it helped? | Aim for first-week activation at least five percentage points above the concurrent control. |
| What must stay healthy? | Pause rollout if successful teammate invitations fall by more than two percentage points vs. control. |
| Who decides when? | The feature owner reviews mature cohorts after two weeks. If the sample is too small, report uncertainty and decide whether to extend. |

These numbers are illustrative. Pick a meaningful threshold and observation window for your own traffic. For a small fix, a reproduction and the expected behavior may be enough.

## Surfacing unknowns (spec phase)

Ask what would change your plan. Start there.

- **Blind-spot pass.** Entering unfamiliar territory, ask the agent to surface your *unknown unknowns* first, and tell it your expertise level so it calibrates. ("Adding an auth provider but I don't know this codebase's auth modules, do a blind-spot pass on my relevant unknowns.")
- **Interview me.** Have the agent ask clarifying questions *one at a time*, prioritizing the ones whose answer would change the architecture. Pulls forward the *known unknowns* you'd otherwise hit mid-build.
- **Prototype the "unknown knowns."** Criteria you'll recognize but can't state upfront: a quick mock or two design directions makes them concrete before an expensive pivot.
- **Log deviations while building.** Keep a scratch file of where the build left the plan and the conservative call you made, it's raw material for the next spec and the PR context.
- **Before the next spec**, explain the behavior, predict a failure, and trace the relevant code path without the agent. Then ask it to challenge your explanation. If you are learning a new system, make a prediction before each experiment.

Reach for the **`grill-me`** skill (Matt Pocock) at spec time rather than prompting from scratch: a relentless interview that sharpens a plan or design by interrogating it before you build.

## Project forecasting (management)

- Manage at the **project level**, not the task level. Don't refine or slice tickets for engineers.
- Estimate the project roughly. **Smaller projects iterate better**: bias toward small.
- **Re-forecast the release date on a cadence** (every X days). A rolling re-estimate is honest; a percentage-complete is not, because tickets vary in size and scope always grows at the end, so a % manufactures false deadlines.
- Report progress as **milestone state** (defined → in progress → shipped), not as a percentage.
- For status: a real conversation or a look at done-vs-project beats any dashboard number.

## Knowledge transfer

One person can build the whole feature. Match the handoff to the cost of losing their context.

- **Small, reversible change.** Leave the decision, evidence, and recovery steps in the PR or ticket. A separate pairing ceremony adds little.
- **Long-lived or consequential project.** Name a second person early. Ask them to challenge the riskiest decision before implementation. Bring them back when an assumption changes. Reserve time for this and make them the default reviewer.
- **Before relying on the handoff**, have that person use the shared record without the author's private chat. Can they explain a rejected alternative, find the live signal, and walk through recovery? Fix whichever gap stopped them. For critical systems, rehearse recovery safely.

If nobody can take over, record that risk explicitly. An agent can reconstruct code paths, but it can't tell a future owner which customer promise was made in a private conversation.

## Parallelism

Keep one task in focus. Give background work a specific question, an independent scope, a stopping point, and a result you can check. A read-only investigation can run alongside implementation. Two changes to the same interface usually need sequencing.

Start with whatever fits your next review window, including zero. If completed work waits longer than you can keep context, stop launching tasks and clear the queue. Compare total human time across similar accepted outcomes, including setup, steering, review, and rework. Track elapsed time and defects alongside it so you can see where a saving moved costs elsewhere.

## Design the environment

When an agent gets stuck, reproduce the failure from a clean session. Ask which capability was missing. Can it discover the relevant rule, run an isolated example, inspect the result, and reset safely?

For example, if an agent keeps shipping broken empty states, give it a fixture with no records and a way to render the screen. Turn the failure into a regression check. Retry from a clean session to see whether the next agent succeeds without coaching.

## How much to delegate

Classify the **action**. A single workflow can have several permission levels.

| Question | If the answer is unfavorable |
| --- | --- |
| Can we independently verify the result? | Ask for a proposal with evidence and have a person decide. |
| Can we undo the effects? | Require approval before committing an irreversible action. |
| How many people or systems can one mistake affect? | Limit scope by account, batch, or rollout cohort. |
| How quickly would we notice? | Keep supervision until detection is fast enough to limit harm. |

An agent can draft a customer email, send a preview to a test inbox, and check links. Sending to every customer is a separate decision. A perfect preview provides no way to recall that email.

Start a new workflow in proposal mode. Compare its decisions with human decisions on representative cases. Allow narrowly bounded actions once the evidence supports them. On an unexpected side effect or loss of monitoring, revoke that permission, return to proposals, and replay the failure before restoring it. The [hard floor](#the-hard-floor-always-a-human) always applies.

## Security & confidentiality

The agent widens the attack surface: what you send out, what it reads in, and what you let it run. Gate each.

- **Classify the data, then decide the sink.** Know what class a task touches (public / internal / customer-PII / regulated) and which providers and tools are approved for each. Default-deny: a sink not approved for that class doesn't get the data. The everyday leak is mundane — pasting a production database export, a private key, or a customer's records into a general-purpose chat or an unapproved IDE assistant. This is the upstream twin of the egress hard-floor below.
- **Prefer providers that don't train on your inputs**, and check retention and data-residency terms *before* routing real data through them. A seat/enterprise agreement typically carries these guarantees; ad-hoc third-party gateways typically don't, and routing through one can silently strip them.
- **Grant agents and loops least privilege.** An agent inherits whatever access you hand it — scope credentials to the task, prefer read-only, time-box them. A graduated, unattended loop is the sharp case: it holds its access around the clock with no human watching, so its blast radius *is* its standing permissions. Give a loop the narrowest scope that still does the job, and review that scope when the job changes.
- **Check the whole data path.** Confirm which providers, tools, regions, retention policies, and agreements are approved for the data involved. Before sending regulated data, verify that each intermediary meets applicable certification or attestation, data processing agreement, retention, and hosting region requirements. Block unapproved destinations.
- **Treat everything an agent reads as untrusted input.** Issues, PR descriptions, web pages, tool outputs, and file contents can carry prompt-injection payloads. Scale the gate to the blast radius: the more an agent can do (write access, shell, money/data paths), the less it may act on unvetted content without a human. Pair broad permissions with narrow, trusted inputs.
- **Vet skills, MCP servers, and tools like dependencies, not plugins.** They run with your credentials and see your context. Pin sources, review before install, prefer first-party over unofficial gateways, and re-check on update. A remote skill/MCP list *is* a supply chain.
- **Secrets in one place (env); never in prompts, logs, or generated code.** Scan AI output for hardcoded secrets and the usual vulnerability classes before merge, plausible-looking insecure code is exactly what AI produces most readily (see [Verification & review](#verification--review)).
- **Egress stays a hard-floor path** (see [The hard floor](#the-hard-floor-always-a-human)): sensitive data leaving to any third-party sink is human-gated regardless of PR size.

## Verification & review

Default order for a human-reviewed PR:

1. **Checks and AI review.** Run deterministic checks and ask an independent reviewer agent to look for missing cases, unintended effects, and changes to the tests that could conceal a regression. Trigger it on the draft when possible.
2. **Author review.** Read the final diff, verify the behavior against the original request, and resolve or explain findings. Re-run affected checks after edits. You are the first human reviewer.
3. **Peer review.** Ask another person once you've validated the result. Point them to the highest-risk decision, the evidence, and any uncertainty. If a bot only runs on ready PRs, hold the peer request until you've reviewed its findings.

For a bug, show a failing reproduction on the old version and a pass on the new one. For a UI change, show the relevant states. For a migration, compare old and new behavior on the same safe inputs, suppress duplicate side effects, and inspect discrepancies. Matching the old implementation can preserve an old bug.

A reviewer may return a PR missing context or evidence. The review clock resumes when the author fills the gap. Only the explicit auto-merge policy below permits skipping human review.

## Small PRs

Judge a PR by the effort it takes to review.

- **Scope.** Make one coherent change. Keep behavior and its tests together.
- **Review time.** Aim for 5–10 minutes for a routine human review. If understanding the change takes longer, look for a natural split. Take the time needed to verify it.
- **Size.** Aim for **under 600 changed lines** for both human and AI review. Count additions plus deletions. Exclude generated output from the count and check its effects separately.

During planning, ask the agent to propose a split when the work spans several decisions or is likely to reach 600 lines. Use **stacked PRs** when changes depend on each other. Each PR should be reviewable against its parent and safe to merge in order. For example, separate a preparatory rename from the behavior change that follows.

- A **feature flag is debt, not a free switch**: whoever adds one owns removing it, as part of the same project. Don't leave flags lying around.
- Merging not-yet-used code is fine **with guardrails**: it's inert or behind a flag, the PR explains the plan, it ships with tests that exercise it, and it belongs to an active project.

## AI-approved merges (when the human is skipped)

An owner may authorize automatic merging for a narrow class of changes in advance. Require **all** of the following on the final revision:

- The change fits that class, stays under the [600-line limit](#small-prs), and touches no hard-floor behavior.
- It stays within one module, preserves public interfaces, and has a bounded, understood impact.
- Required checks pass. An independent AI reviewer finds no unresolved risk. Missing evidence or disagreement routes to a human.
- A named owner can detect and reverse a bad change. For user-facing changes, define a staged rollout, a stop signal, and a recovery path before release.

Merge permission alone never grants deployment permission. If an automated change causes an incident, pause that class of auto-merges, investigate, and add a regression case before restoring it.

## The hard floor: always a human

Require a human before these actions even when the change is tiny or easy to test.

- **Data migrations**: a bad one is data loss / downtime, not a revert.
- **Sensitive-data egress** to any third-party destination, new or existing, including analytics, logs, and CRM integrations.
- **Money**: billing, credits, payment logic.
- **By content, regardless of size:** authorization/permission logic, money-adjacent math, concurrency/async, destructive or bulk data operations. (Judged by *content*, not file path: a typo in an auth file doesn't need a human; auth *logic* does.)

Enforce it mechanically, not by memory. The dangerous PR is the one whose author doesn't realize it touched a floor:
- A path/pattern-based **required-review gate** on sensitive paths forces a human, overriding AI auto-merge.
- **CODEOWNERS** for routing (it *requests* the owning team; only the required-review rule *blocks*).
- **Sample-audit** a slice of auto-merged PRs to catch a company-wide blind spot or reviewer drift before it bites.

## PR ownership

The author owns the PR through delivery. A reviewer's approval means the change is acceptable. The author decides when prerequisites are met and may delegate the merge under the policy above.

- **Don't commit to or merge a PR you don't own**, human or AI. Pointing your agent at someone else's branch is the same override, and worse: it collides with the context their own in-flight session holds. Comment freely; push only if invited.
- Exceptions (delegation, not override): the author asks you; the author is unreachable, the PR is approved, and it's blocking others (merge and leave a note, baton passed not grabbed); an incident (whoever's driving the fix merges).

## Review SLA

- **Reviewing an open PR outranks starting your next task**: an unreviewed PR blocks a teammate.
- First response within **~2h** during overlapping working hours, for small ready PRs. Not "review in the minute"; a full review takes longer.
- Stay reachable; notifications however you like. The rule is responsiveness, not a specific tool.

## Draft & standby hygiene

- A **draft** means "actively building, not ready for review." Not a backlog item, a saved idea, or a parking lot.
- If work won't progress this week, it doesn't belong as an open draft; move it to a tracked issue. The code isn't lost (it's on the branch); reopen when you resume.
- Ask promptly for approval once ready; don't let approved PRs sit unmerged.
- Nudge stale PRs by who holds the ball: inactive drafts (~5 business days) → nudge the author & close; ready-and-waiting → shorter clock, nudge the reviewer / project backup.

## Tickets

- **Hard gate:** no PR merges without a **linked, categorized ticket**. Enforced mechanically (branch protection / CI), not by goodwill.
- Tickets are always a **receipt** of the work, created as it lands, filed into the right project (`1 ticket = 1 task`). They can also be an *order* (self-written for planning, or an incoming bug/request); what's never handed down is the task *breakdown*.
- **Automate the receipt.** Draft the ticket from PR metadata and let the author confirm the category and project.
- **Categorize** every ticket (e.g. run vs. build) so the measurement is usable.
- How you *plan* below the ticket is yours (Linear, a Claude session, a PR stack). That's personal organization, not team reporting.

## After deployment

Return to the original brief. Check rollout health immediately, then revisit the outcome at the agreed time. Record the baseline, observed result, uncertainty, and decision in the project or ticket.

- **Regression fix.** Recheck the affected population against its prior baseline. Reopen the investigation if recovery never happened.
- **Product bet.** If the feature works but activation stays flat, revisit the hypothesis. If a guardrail trips, pause exposure and follow the recovery plan.
- **Learning.** Feed unexpected behavior into the next spec, fixture, or evaluation. Name the person responsible for any follow-up.

## Loop graduation (WAT)

Separate three decisions that often get bundled together.

| Decision | Options |
| --- | --- |
| What starts the run? | A person, an event, a schedule |
| Which steps need judgment? | Use code for stable rules and an agent for ambiguous cases |
| Who can commit the result? | A person, or a tool with narrowly scoped permission |

For a recurring latency alert, a script can collect traces and measure recovery. An agent can investigate unfamiliar causes and propose a patch. An engineer can authorize deployment. A deployment event can restart the check without anyone keeping a session open. The diagnosis may need judgment forever.

Automate a step when the rule is understood and the savings justify maintenance. Expand unattended operation only once you can evaluate it, limit its effects, and escalate failures. See [WAT](./WAT.md).

## Agent evals & observability

- **Build a small reference set** from real, sanitized cases. Include failures, ambiguous requests, and cases where the agent must do nothing. Keep some cases out of prompt tuning.
- **Check the final state** through the affected system. For a booking, inspect the reservation and verify there is exactly one. A successful tool call alone proves less. Check forbidden side effects separately.
- **Repeat cases** from clean fixtures or separate accounts for independent trials. Preserve state within a retry or duplicate-delivery test. Report how often a single run succeeds and how often every repeated run succeeds. A retry can rescue a draft and duplicate a booking.
- **Calibrate judgment** against human-labeled examples. Inspect disagreements and false approvals. Recheck after changes to the model, tools, or rubric. Keep sensitive data controls outside the model judge.
- **Inspect real runs** periodically. Cross-check the agent's account against independent audit events, with sensitive fields redacted and retention limited. Turn new failures into cases. Pause unattended actions when critical checks fail.

## Model selection

Benchmark the whole workflow on comparable tasks with the same acceptance criteria. Compare accepted results, missed defects, elapsed time, retries, model spend, and human minutes per accepted result. Include the effort spent on failed attempts in the totals.

Choose the least costly setup that meets the quality and latency requirements. A stronger model can save review time. A smaller one may handle routine classification equally well. Record the default per workflow and revisit it when models, prices, tools, or failure patterns change. Use actual plan limits and marginal costs for billing decisions.

## Shared setup

- One shared set of **skills, context, and company knowledge** (via `CLAUDE.md`, a plugin/marketplace, or an internal knowledge base), so a capability one person builds is one the whole team has.
- Everyone touching AI gets the basic literacy: **skills, MCP, agents, tools.** Not optional.
- **Writing a skill (match rigidity to the task):** for judgment tasks, give goals, constraints, and context the agent can't discover, *not* step-by-step procedures; over-specifying strips the intelligence you're paying for. For work that must be reproducible (releases, migrations, benchmarks), do the opposite: an executable procedure with hard gates, fixed contracts, and preflight checks, so every run is identical. Either way, tell agents to check for an existing implementation before writing new; their default is to write fresh, which inflates duplication.
- **Fight skill rot:** put durable structure in the skill, but point to the live source for volatile content (docs, schemas, API specs) instead of embedding it; version skills, give each an owner, keep them synced in CI. A stale skill is worse than none.

## Context engineering

Keep always-loaded instructions short and specific to the repository. State the commands that work, boundaries, and surprises an agent can't infer. Start with a small file and measure whether each addition improves completion, cost, or time on representative tasks. Treat any line budget as a local editing convention.

- **Load on demand.** Give the agent a short map and a way to retrieve live details. Test discovery in a fresh session. Clients differ in how they load instructions.
- **Use a skill for task-specific guidance.** Make the trigger clear. Put mandatory safeguards in executable checks.
- **Make tools easy to choose.** Use precise names and parameters. Remove overlapping options when the distinction is unclear.
- **Test the cost of context.** Compare runs with and without the guidance. [Evaluating AGENTS.md](https://arxiv.org/abs/2602.11988) found over 20% higher inference costs on average with context files in its experiments. That comparison establishes no 150-line threshold.

## Sources & further reading

### Organizing work and learning

- Anthropic, [Evidence from scaling agents](https://www.anthropic.com/institute/scaling-agents) — why activity can overstate productivity. The internal examples don't establish an ideal number of concurrent tasks for an individual.
- Anthropic, [How AI assistance impacts the formation of coding skills](https://www.anthropic.com/research/AI-assistance-coding-skills) — learning an unfamiliar library and preserving understanding during delegation.
- OpenAI, [Harness engineering](https://openai.com/index/harness-engineering/) — making failures reproducible and improving the environment.
- LMSYS, [*Agent-Assisted SGLang Development*](https://www.lmsys.org/blog/2026-07-02-agent-assisted-sglang-development): skills as executable procedures with hard gates for reproducible work.
- PostHog *Product for Engineers* (Ian Vanagas), [*What nobody tells you about writing agent skills*](https://newsletter.posthog.com/p/what-nobody-tells-you-about-writing): skill/context design — progressive disclosure, what's worth turning into a skill, and not over-specifying (which "strips the intelligence you are paying for").
- Anthropic, [*A field guide to Claude Fable: finding your unknowns*](https://claude.com/blog/a-field-guide-to-claude-fable-finding-your-unknowns): the known/unknown quadrants and the spec-phase techniques (blind-spot pass, interview, prototype, quiz) behind [surfacing unknowns](#surfacing-unknowns-spec-phase).

### Verification and autonomy

- METR, [Many SWE-bench-Passing PRs Would Not Be Merged into Main](https://metr.org/notes/2026-03-10-many-swe-bench-passing-prs-would-not-be-merged-into-main/) — differences between benchmark success and maintainer acceptance.
- Anthropic, [Migrating our Messages API to Rust](https://www.anthropic.com/research/migrating-api-to-rust) — comparing behavior while controlling side effects.
- OpenAI, [Performance Factory](https://openai.com/index/how-openai-performance-factory-keeps-chatgpt-fast/) — event-driven investigation and verification after deployment.
- Anthropic, [Demystifying evals for AI agents](https://www.anthropic.com/research/demystifying-evals-for-ai-agents) — outcomes, repeated trials, and grader calibration.
- METR, [Takeaways from practicing incident investigation](https://metr.org/notes/2026-12-01-takeaways-from-practicing-incident-investigation/) — independent records of agent actions.
- PostHog *Product for Engineers* (Jina Yoon), [*How much can you delegate to agents?*](https://newsletter.posthog.com/p/agent-autonomy): the delegation matrix (verifiability × reversibility).
- PostHog *Product for Engineers* (Ian Vanagas), [*What we wish we knew about building AI agents*](https://posthog.com/newsletter/building-ai-agents): agent evals (tracing, LLM-as-judge, deterministic checks) and the "traces hour" review ritual.

### Context

- GitHub, [Lessons from over 2,500 repositories](https://github.blog/ai-and-ml/github-copilot/how-to-write-a-great-agents-md-lessons-from-over-2500-repositories/) — concrete commands, boundaries, and examples.
- Gloaguen et al., [Evaluating AGENTS.md](https://arxiv.org/abs/2602.11988) — experimental comparison of context files.
- Anthropic, [*Effective context engineering for AI agents*](https://www.anthropic.com/engineering/effective-context-engineering-for-ai-agents): the primary source for just-in-time retrieval / resolvers, context-as-budget, context rot, compaction, note-taking, and sub-agent context isolation.
