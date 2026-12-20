# The WAT method

WAT (Workflows, Agents, Tools) separates concerns so **probabilistic AI handles reasoning while deterministic code handles execution** — which is what makes an AI system reliable instead of impressively-wrong. Full version: https://github.com/loick/ai/blob/main/ai-manifesto/WAT.md

## Why separate the layers

Chain enough probabilistic steps and reliability decays fast — five 90%-accurate steps compound to roughly 59% success. Offload each deterministic step to code that's 100% repeatable, and spend the reasoning budget only where judgment earns its keep. The intuition: get the model out of the parts that don't need it.

## The three layers

- **Workflows — specify.** Plain-language SOPs: objective, inputs, which tools to use, outputs, edge cases. This is where acceptance criteria live. A workflow that doesn't say how you'll know it worked cannot be verified.
- **Agents — orchestrate + verify.** The coordinator: reads the workflow, runs tools in order, handles failures, asks when genuinely unsure, and checks its output against the acceptance criteria before handing off. It doesn't improvise what a tool should do.
- **Tools — execute deterministically.** Scripts that do the actual work: API calls, transforms, file and data operations. Consistent, testable, fast. Verification tools live here too — anything whose output is a clean pass/fail is a tool, not a judgment call.

## Triggers and permissions

A person, schedule, or event can start a workflow. Decide separately which steps need judgment and which actions require approval. For example, an alert can trigger an agent investigation while an engineer approves deployment. A deployment event can restart the recovery check.

Use a stable operation ID across retries and concurrent deliveries. Require destination-side idempotency or atomic deduplication for automatic retries. Otherwise pause and reconcile uncertain outcomes before repeating the action.

## Where verification lives

- **Tools** check the affected system directly, including unwanted side effects. Test overlapping deliveries and verify a single effect.
- **Agents** assess ambiguous results against the criteria. Calibrate judgments on human-labeled examples.
- **People** approve consequential actions and decide what to do if the outcome falls short. Record the baseline, target, owner and review date where a teammate can resume the work.

## Loop graduation

Human approval always takes precedence for data migrations, sensitive data sent to any third party, financial logic, authorization changes, concurrency or async logic, and destructive or bulk data operations.

Automate stable rules and retain judgment where needed. Start with proposals. Repeat representative cases, including failures and cases requiring no action. Use fresh fixtures and a new operation ID for each independent trial. Preserve state and reuse the operation ID within a retry or duplicate-delivery test.

Allow bounded unattended actions when errors can be detected and contained. On unexpected effects or lost monitoring, suspend those permissions and escalate to the owner. Replay the failure before restoring access.

## How to operate

- **Reuse before you build.** Check for an existing tool before writing a new one.
- **Every failure hardens the system.** Read the full error, fix the tool, verify, then update the workflow so the same failure can't recur.
- **Keep workflows current.** They're instructions to preserve and refine, not scratch paper.
