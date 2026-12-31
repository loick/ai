# PR Flow

A local CLI shared by six agent skills. It keeps corrections in the original conversation and stores personal configuration outside source repositories. See [the design contract](SPEC.md).

## Start here

Use Node 22+, npm, Git, an authenticated GitHub CLI and at least one configured model CLI. The targeted installer links the CLI to ~/bin and the six skills to ~/.agents/skills and ~/.claude/skills. It refuses to overwrite a different destination. Add ~/bin to PATH. Restart the host or reload skills if needed.

```sh
./tools/pr-flow/install.sh
pr-flow init
pr-flow config show --effective
```

Use **/pr** for reviewed publication or to draft the description alone. **pr-config** guides initial setup and offers local storage, disabled history or an existing or new private archive. In an interactive terminal, `pr-flow init` asks one question at a time. Press Enter for the suggested answer, or type q to cancel. Review the summary before saving. Existing settings are never overwritten. For scripts, use `pr-flow init --non-interactive`. Explicit storage flags and non-TTY execution keep the original unattended behavior, defaulting to local history. To require prompts even with redirected streams use `--interactive`. Nothing starts until watch, create or start.

From a feature branch with a clean committed change and an up-to-date origin/main, preview **without** contacting a provider or GitHub.

```sh
pr-flow review --base origin/main --plan --author codex
```

Use `pr-flow review --pr 42` from the source repository to inspect a published PR without registering it or writing to GitHub. It reuses current watcher findings when available. Pass --again for a fresh review or --plan to preview reviewers.

By default skip local review and create a draft directly. For an optional preflight run the review. This sends the diff and intent to the configured providers. Read the plan and the data handling rules below first.

```sh
pr-flow review --base origin/main --intent "Keep v1 pagination while migrating users" --author codex
```

In preflight mode the author addresses confirmed findings and commits through project hooks. Repeat review on the new revision. Record a verified rejection with `pr-flow dismiss ID "reason" --base origin/main`. A cached review is tied to branch, base SHA, head SHA and intent. Use --again to evaluate a different policy or provider on the same revision. Round counts are informational. Use `pr-flow pause OWNER/REPO#N` to suspend follow-up and `pr-flow resume OWNER/REPO#N` to restart it. Legacy review.max_rounds settings are ignored.

The next command **pushes a branch, creates a PR and enables automatic follow-up**. The public body defaults to the title. Supply evidence explicitly. Intent and internal decisions stay out of the PR description.

```sh
pr-flow create --base origin/main --intent "Keep v1 pagination" --author codex --title "Migrate users" --body "Preserves v1 pagination" --initiative endpoints --mode draft
```

To register an existing PR use `pr-flow watch 124 --intent "Preserve pagination"`. Registration authorizes code changes, pushes, CI retries, public replies and thread resolution. Only use it on your own trusted same-repository GitHub.com branches. The default does not discover other PRs. Manually opening a PR outside this flow requires watch or explicit discovery.

## Review timing

The review.max_chars setting limits each diff batch (120,000 characters by default). Reviewers see complete files where possible, then separate hunks or line ranges for large files. Batches run sequentially and produce one consolidated GitHub review. Cross-batch context is limited. Sampled model comparisons skip multi-batch reviews. Triage receives the affected file diffs, associated discussions and up to four short direct JS/TS imports (12,000 characters total) read from the exact Git revision. Imports use relative paths or unambiguous source suffixes. No repository code is executed. The diff budget excludes metadata and model instructions.

For noncritical automatic reviews, rounds 3–4 retain up to two adaptive built-in specialists, then one from round 5. Engineering, triggered security, custom reviewers and always-on reviewers remain eligible. The adaptive second opinion stops after round 2 except for critical changes. Use `pr-flow config set review.reduce_reviewers false --repo owner/repo` to retain the full selection.

Automated reviews include all severities in rounds 1–2, medium and above in rounds 3–4, then high and critical from round 5 onward. The GitHub recap number determines the round, independently of correction counts. Private reviews count completed watcher reviews separately. The last configured threshold repeats indefinitely. To override per repository use `pr-flow config set review.minimum_severity_by_round '[nit, nit, medium, medium, high]' --repo owner/repo`. This filter leaves open threads, external feedback, CI and manual reviews untouched.

By default the watcher reviews each new revision while CI runs. It posts one GitHub review per round with a PR Flow recap (🔴 critical, 🟠 high, 🟡 medium, 🟢 low, ⚪ nit), even when clean. Each verified fix gets a separate resolvable inline thread on an added or deleted line. When candidates exist, an extra standard model pass checks the relevant diff and existing discussions for duplicates and unsupported claims. This reduces false positives but cannot eliminate them. Invalid anchors block publication. If delivery is uncertain, inspect GitHub before reconciling. Set `pr-flow config set review.publish false --repo owner/repo` for private watcher findings. Standalone review and local preflight remain read-only on GitHub.

The watcher reads the published threads back from GitHub. On every push, including corrective pushes, the board shows waiting-for-ci until all running checks finish. Even a failed rollup may still have running jobs. This wait frees agent slots and does not consume a correction round. After CI settles, the watcher considers unresolved comments, findings and available failure logs together. It queues one combined task for the originating conversation. The original agent handles conflicts and behind branches by merging the pinned base into the current PR head. Both commits must be ancestors of the result. Ambiguous conflicts and stacked branches require inspection. Comments remain pending until verification.

After a published review with no new verified findings and green CI, a PR Flow push addressing up to five external bot threads can use Engineering alone to validate the corrective diff. The base must be unchanged. The diff must stay within the reported files and tests, four files, 120 changed lines and 12,000 characters. Sensitive changes, mandatory specialists and broader fixes keep normal routing. The recap identifies targeted validation.

The watcher checkpoints completed reviewers and verified triage batches in local PR state. A retry reuses them only for the same head, base and review inputs. CI status and standalone bot reports do not invalidate publication. Relevant inline discussion changes refresh triage against the latest snapshot. The watcher creates a pending GitHub review and records its ID before submission. After a network interruption it looks for the matching draft or published review before continuing. A changed or unrelated pending review requires inspection.

### Session ownership

One daemon watches GitHub across repositories. Only specialist reviews launch independent model processes. Corrections belong to the conversation that registered the work. CLI session IDs coordinate local clients and are not an authentication boundary. A worktree locates code. It cannot identify an agent. If no session was recorded, run `pr-flow bind OWNER/REPO#N` from the creator. A linked session cannot be replaced with bind.

- `pr-flow wait` waits locally for any task in the session for 900 seconds by default, extending through active CI, review and verification. An explicit --timeout is always a hard limit. Use --timeout 0 for an immediate check. The foreground agent can keep one wait open while CI runs. No extra GitHub poll or model request is made by wait.
- `pr-flow next` claims one task and returns its revision, worktree, intent, CI evidence, findings, numbered comments and previous decisions. Repeating next returns the current claim. Owner requests come first, then CI failures and older tasks across repositories. A claim reserves work and does not prove that the agent is active.
- The parent can pass `--worker HANDLE` to `create` or `watch`, or attach a worker later with `pr-flow bind owner/repo#42 --worker HANDLE`. Use a resumable identifier from the host. The local PR record preserves it across rounds and daemon restarts. The host controls whether that worker still exists. `show` only displays the handle and session ID when the detected session owns the PR. Once the previous writer has stopped, replace its identifier with `pr-flow bind owner/repo#42 --worker NEW --replace-worker OLD` or clear it for direct handling with `pr-flow bind owner/repo#42 --remove-worker OLD`.
- For parallel corrections, call `pr-flow next --unclaimed` once per available slot until it returns `task: null`. Each result identifies a PR and its saved worker, if any. The parent dispatches via the host and keeps one writer per checkout and worker. Recover outstanding claims from `pr-flow checkpoint` under `claimed`. Use `pr-flow next owner/repo#42` to retrieve a specific task. This can claim work. Save its `claimToken` at dispatch and use `pr-flow next owner/repo#42 --verify TOKEN` for a read-only check before accepting a result. A stale token fails without claiming new work. Plain `next` still prioritizes existing claims. Both `next` and `wait` list the session's other unclaimed PRs under `unassigned`. The Stop hook names them and holds the turn once more per unassigned PR, then lets it end. The board raises an agent check when a PR stays unclaimed for 10 minutes, even if its session is busy.
- `pr-flow decide owner/repo#42 1 apply "Corrected the boundary case"` stages a decision. Check delivery in next. Standalone bot reports stay internal and default to noted. PR Flow findings require an explicit internal decision. The watcher resolves their threads without posting a reply. For author comments and eligible external bot threads, choose apply, answer or reject with a public reply. Inspect before publishing. The author edits locally, using a separate worktree when the existing one is occupied, and commits through normal hooks.
- `pr-flow done owner/repo#42 FULL_COMMIT_SHA "Explain the fix"` checks the current GitHub revision and publishes the local descendant commit. Use answer for a justified no-change decision or retry for a confirmed flaky test. After verifying the new head, the watcher replies to staged inline comments and resolves threads with no outstanding feedback before the next review. New correction tasks still wait for CI. Use `pr-flow release owner/repo#42` to discard an outdated claim and staged answers. Local files are untouched.
- Pause keeps the correction and staged decisions but revokes its claim. Resume queues a fresh poll. Reclaim with `next` after the watcher rechecks the head, base and feedback. Changed correction inputs invalidate staged answers. Takeover and release discard the task.
- The daemon can wake an idle original Codex session promptly for a claimed correction, including a parent with a worker. Queued work wakes verified T3 threads promptly and other Codex sessions after 30 idle minutes. Each phase gets one attempt per task. Edits newer than the completed turn retain the 30-minute quiet period. An active wait, interruption, stop, pause, disabled provider or unverified checkout prevents dispatch. T3 additionally requires a unique strong binding and a matching completed run without pending questions, archival, settlement or snooze. Set `watcher.auto_resume` to false for alerts only. At 60 minutes without confirmed activity the board asks you to check the original session.
- The board and status show an unpublished commit candidate from the last poll. The Stop hook checks again for a descendant of the watched head on the PR branch or in a registered detached correction checkout. Inspect the commit and current feedback before using `done`. Switching branches leaves the local branch candidate visible. If Git inspection fails, the last candidate is marked unverified and reminders wait for a successful check. Recent edits in any protected detached checkout delay a wake. Detection never pushes.
- The Stop hook can continue an active turn once for queued work, interrupted corrections or ongoing checks in the same session. Answer side questions first, then resume the existing wait or correction. Explicit stops and pauses take priority. UserPromptSubmit supplies a reminder on the next prompt. Neither reopens an idle or closed client. Keep the same stable --session in hosts without automatic session IDs. No Orca integration is required.

If no checks appear for 60 seconds the watcher can proceed on drafts. If checks are still running after 30 minutes it reports ci-delayed and continues polling without pushing. The delay never authorizes a merge. To change the defaults use these keys globally or in an organization or repository override:

```yaml
review:
  timing: after-publication
  wait_for_ci: true
  ci_start_grace_seconds: 60
  ci_alert_seconds: 1800
```

Before publishing or pushing corrections and restacks, PR Flow checks Git's expanded push URLs. Origin must have exactly one push destination for the authorized github.com repository.

Local review reuse, incremental review, publication and watcher registration require a matching review policy. Changes to reviewer activation, custom instructions, diff limits, author or provider routing require a fresh full review. Previous records without a policy signature also need a fresh review.

Set timing to before-publication to require a clean local review before creation. Set wait_for_ci to false to allow corrections while checks run. The two options are independent. In ready mode a non-draft PR with no checks can reach ready-for-you after the CI startup grace period. Auto-merge still requires successful checks. Restart an already-running watcher after updating the CLI.

## Follow work before publication

The /pr skill registers work before coding. For a single item run `pr-flow begin --title "Migrate users" --branch migrate/users --author codex`. For a known batch, from the target repository:

```sh
pr-flow plan --initiative endpoints "Users" "Billing" "Orders"
pr-flow begin ID --branch migrate/users --author codex
pr-flow board
```

Each named initiative defaults to one active item per repository across local sessions. Run `pr-flow limit 3 --initiative endpoints` for an explicitly authorized three-item series. The limit persists across restarts. Development and tracked PRs share capacity through CI, review, merge queue and pause. A merge or closure frees one place once the watcher observes it. Lowering a limit leaves existing work intact. Open PRs take priority, then existing development in plan order. Use `pr-flow checkpoint --initiative endpoints` to see capacity and `pr-flow wait --initiative endpoints` to wake for a correction or available capacity. Keep the same initiative name on every item, including unplanned work. Unrelated standalone work without an initiative is outside this limit. Only local PR Flow registrations are counted.

Replace ID with the first returned ID. Use the same feature branch for review and creation. Planning and beginning only write local metadata. Neither starts agents, creates a branch or contacts GitHub. Repeat begin for the next ID after the global checkpoint. The batch name also serves as the Linear initiative when configured.

Planned shows work awaiting a branch. Development shows the last reported phase and current review agents. After an hour without updates or live reviewer jobs an item shows as stale. Use `pr-flow begin ID --branch BRANCH` to resume work or `pr-flow drop ID` to forget an abandoned item in its repo. Registration transfers the item to Tracked PRs, including manual recovery with watch. Progress counts published PRs, including closed ones, against the remaining scope. Use a new initiative name for a new series. Existing unregistered sessions need begin to appear.

## Operate

Run `pr-flow board` in a persistent interactive terminal. It redraws in place every three seconds. Use ↑/↓ or Page Up/Down to scroll, Home/End to jump, p to expand batch plans, d for activity, authors, sync times and agent commands, q or Ctrl+C to exit. Batch counts represent tasks without a registered branch. Use `pr-flow board --once --planned --details` for a complete snapshot. The default GitHub interval is 60 seconds. A chat snapshot via **pr-board** or `pr-flow status --json` stays static. Refreshing the board never calls an LLM.

```sh
pr-flow show 'owner/repo#124'
pr-flow request 'owner/repo#124' 'Keep the fallback'
pr-flow pause 'owner/repo#124'
pr-flow takeover 'owner/repo#124'
pr-flow resume 'owner/repo#124'
pr-flow checkpoint --initiative endpoints
pr-flow start
pr-flow stop
pr-flow restart
```

`pr-flow stop` gives the watcher 45 seconds after it sees the request to finish pending work. If work stalls, the watcher sends SIGTERM to its isolated process group and allows one second for child commands to clean up before SIGKILL. A manually launched daemon or a watcher that cannot verify isolation keeps draining while restart waits for exit. The next completed stop, start or restart reports interrupted PRs or cleanup steps on stderr, even if the original command was interrupted. Check `pr-flow status` and verify unfinished writes on GitHub before retrying them.

`pr-flow restart` waits for the old watcher to exit, then starts a watcher and prints its PID. If the watcher is already stopped, `restart` starts it. Both commands time out after 60 seconds and preserve any recorded stop request. An older watcher may still need time to finish. Once it exits, run `pr-flow start`.

Cross-session requests are queued on disk. A successful takeover suspends automation for the PR. If a writer is busy, wait for takeover to succeed before editing. The lock protects cooperating clients on this machine. A separate clone on another computer cannot see it. Use a single watcher machine. Local branches in your development checkout can lag behind watcher commits. Fetch before manual work.

After GitHub confirms a merge into `main`, the watcher aligns the checked-out PR branch with `origin/main` when the worktree is clean, the local tip still matches the PR head, and the fetched main tip is the merge commit with exactly the same files. This clears the branch diff after a squash merge. The watcher skips stacked PRs and active Git operations. It never pushes this update or rewrites files. A failed alignment does not block archival. The previous branch tip remains in the local reflog.

While GitHub reports a merge queue entry, the board shows its position and queue checks separately from PR checks. The watcher continues polling and defers corrections and merge requests until the PR leaves the queue. If an observed queue entry disappears while the PR remains open, `pr-flow next` includes `queueExit` with the previous head, base and queue entry and the current CI state. An exit needs diagnosis even without a failed check or comment. A closure or merge creates no new task.

At the next safe checkpoint the original session claims authorized work and sends the diagnosis to the PR’s implementation worker, including CI failures, eligible feedback and conflicts. The parent keeps the claim and verifies the result before publishing. The watcher cannot start a client subagent on its own. A claim alone does not confirm that a worker is running.

When the registered worktree directory disappears, the watcher suspends polling for that PR. After 60 seconds of observed absence it stops tracking locally and skips automatic rediscovery. Explicitly watch from a fresh checkout to register again. Claimed corrections, queued requests, outstanding replies and uncertain writes require inspection first. Closing an agent window alone does not stop tracking.

The detached watcher exits after the last PR closes. Stop prevents automatic restarts until start. Reboot requires start or another registration. Tick explicitly runs work even when background polling is stopped. Checkpoint reads local state and prioritizes existing PRs in your session across repositories before the next batch. Follow the build flag, handle attention items that affect your next change and never interrupt a batch in flight. Any agent bypassing the skill must call checkpoint itself.

Requests, existing work, local reviews and opt-in comparisons are prioritized in that order. Waiting tasks age. Five simultaneous model invocations globally and three per PR by default. Each PR has a single writer. These limits apply to CLI children, independently of interactive development sessions. GitHub reads and session updates do not consume slots.

### Local webhook refreshes

The watcher uses GitHub events by default for all watched PRs. Install the [development extension](https://docs.github.com/en/webhooks/testing-and-troubleshooting-webhooks/using-the-github-cli-to-forward-webhooks-for-testing) once on the watcher machine.

```sh
gh extension install cli/gh-webhook
pr-flow insights --repo owner/repo --since 7d
```

The daemon starts one local forwarder per enabled repository with at least one unpaused, unblocked watch. It stops the forwarder when disabled, on shutdown or when the last eligible watch leaves. Unblocking a watch restores forwarding on the next loop. GitHub allows one forwarding session per repository and requires webhook management access. Use one trusted machine per repository. On every other machine watching the same repository, disable both flags before starting the watcher.

```sh
pr-flow config set watcher.webhook_refresh false --repo owner/repo
pr-flow config set watcher.webhook_shadow false --repo owner/repo
```

PR Flow trusts the installed gh-webhook extension and its authenticated connection to github.com. It reads event bodies up to 2 MiB through a private stdout pipe per repository. Partial frames expire after 15 seconds and share an 8 MiB buffer budget. Insights counts capacity rejections and observer failures without storing events. This opens no local HTTP listener and passes no signing secret on the command line. The pipe carries no delivery headers, so PR Flow infers event types from payload fields and treats consecutive identical events within five seconds as duplicates.

Matching events request a fresh GitHub snapshot on the next eligible watcher loop. Bursts coalesce, with at least five seconds between early reads per PR. Pauses, blocks, retries and cooldowns still apply. Only snapshots drive reviews, corrections and writes. Normal polling continues every 60 seconds by default, including when forwarding is unavailable. Insights counts early read attempts in `webhookShadow.earlyReads`.

In active mode, `earlySuccesses` counts completed early snapshots. `earlyChanges` counts closures and changes to the head, CI, feedback or review decisions since the stored snapshot. Exclude `earlyWithoutBaseline` from the denominator when measuring change rates. `medianEarlyLatencyMs` runs from the first coalesced signal to snapshot completion. `regularChangesWithoutSignal` counts changes detected by other automatic reads without a pending signal, out of `regularSuccesses`. This is a fallback indicator. A late event or an earlier failed read can also explain it. Use `earlyReadsWithTracking` as the attempt count for success rates. Older logs only include attempts in `earlyReads`. Window boundaries and lost measurements can separate attempts from results.

Omit `--repo owner/repo` to change global defaults. Repository overrides still apply. On upgrade, the watcher ignores the old `watcher.webhook_refresh_pr` selector. Either value of `watcher.webhook_shadow` allows refreshes by default. If you previously set `watcher.webhook_shadow false` for polling alone, also set `watcher.webhook_refresh false`. For passive measurements, turn refresh off and shadow mode on.

Forwarder exits trigger retries after 15 seconds, doubling up to five minutes. Five minutes of uptime resets the delay. Disconnect records include the failure category, retry time and available exit code or signal. Insights groups inferred failures under `webhookShadow.disconnectCauses`. The forwarder keeps only the last 4096 characters of stderr in memory and sends a fixed label. Unclassified exits and older exits without labels count as unknown. A start is only an attempt. A delivery confirms receipt. An initial ping can be missed. Disconnects count process or pipe failures, so they cannot detect every network interruption.

In passive mode, the first successful daemon snapshot establishes a baseline. Later snapshots compare head changes, new comments, submitted reviews, thread resolution changes and closure with GitHub deliveries by PR and object identity. Each pair counts once. Positive `medianLeadMs` means the webhook arrived first. Unmatched observations stay pending for five minutes before counting as `hookOnly` or `pollOnly`. Short-lived changes, startup, shutdown, polling delays and time-window boundaries can all produce unmatched samples. For CI, `ciChangesWithSignal` counts aggregate state changes with at least one check completion, workflow completion or status signal for the same head since the previous poll. A head change starts a fresh CI baseline. The latest synchronized head remains a candidate for five minutes. Its completion can signal the first subsequent same-head change once polling confirms that head. Signals received during an unchanged poll remain eligible for the next poll. A single signal cannot establish overall CI success.

Local daily files under `webhook-shadow` in the state directory store timestamps, repository names, event categories, hashed correlation keys and counters. Payloads and secrets stay out of these files and the Git history export. Recording starts a new segment at 8 MiB between batches and retains up to 32 segments across all repositories for up to 30 days. Insights sets `truncated` if the segment limit shortened the requested history. A bounded asynchronous queue can lose measurements on crashes or overload. On write failures or overflow the daemon attempts to update `webhook-shadow-loss.json` in the state directory at most once per minute and again at shutdown with a timestamp and cumulative loss count for this daemon.

### Worktree protection

Run `begin` from the parent checkout. When the worker finishes writing, run `create` from its linked checkout in the same session. Once tracking starts, PR Flow uses the parent for Git operations and releases the worker checkout. Orca can remove it while the PR is open. This handoff requires both checkouts to share the same Git directory for repository data. Without a verified parent, PR Flow keeps using the registration checkout and protects the linked checkout holding the PR branch. For another checkout, including a detached correction worktree, run `pr-flow protect OWNER/REPO#N` there from the original session. A client without a session environment can pass the same `--session` ID.

Pause, takeover, pending decisions and stopping the daemon retain protection. Merge, closure or explicit unwatch ends one watch. A checkout stays protected only while a watch or active development item needs it. Other PRs in the same session do not extend that lifetime. Use `pr-flow drop ID` for abandoned development. Planned work alone does not count. The local journal survives restarts. Restart the watcher after upgrading to reconcile existing watches.

Inspect `git worktree list --porcelain` for the lock reason. PR Flow skips the main checkout and only releases a matching token on the original Git registration. Avoid replacing a lock during cleanup. The final file identity check and removal are separate filesystem operations. Git locks guard against ordinary worktree removal and pruning. They cannot prevent forced removal, thread deletion or unrelated tools writing files. Stop workers before unwatching. Missing paths or Git failures can delay protection or cleanup until the next successful reconciliation.

PR and development cards show the linked Git worktree currently holding the branch when available. The main checkout is omitted.

### Decisions and recovery

For new time or correction limits, the original session receives a decision through an active wait, a session hook or an automatic reminder to an idle, verified T3 Codex thread. These paths share one notice per limit window. The parent checks the PR and asks whether to resume with fresh limits, stay paused, take over manually or stop tracking. If T3 fails to start, the hook or foreground wait can still deliver the question. An uncertain reminder delivery is never retried automatically. The hold remains visible on the board.

Each PR pauses before further automated work after 10 completed corrections by default. At this checkpoint the originating agent offers to continue the same PR or proposes an ordered split based on the diff and recent corrections. If there is no independently testable split, it explains why. Tracking has no time limit by default. Claimed work and its replies can finish. Other PRs continue. After inspection, `pr-flow resume OWNER/REPO#N` on a limit decision starts a fresh window while preserving cumulative counts. Use `pr-flow config set review.max_corrections 10` to set the correction limit or `pr-flow config set review.max_minutes 180` to enable a time limit including CI and watcher downtime. Both settings apply globally unless scoped with `--repo owner/repo`. Zero disables the corresponding limit.

The watcher compares the last three completed correction tasks locally. A recurring file, issue or CI error adds a rootCause hint to next. The same nonempty set of failures or findings four times in a row, or an A/B/A/B sequence, requests a decision before the next correction. New owner requests and base integration take priority. Use `pr-flow resume OWNER/REPO#N` for one more attempt or `pr-flow takeover OWNER/REPO#N` for manual work. Matching uses normalized bot findings and CI error lines. Reworded findings and changed line numbers can escape detection.

- Draft leaves publication for human review and merging to you. Ready transitions a draft after review, including when draft CI is absent. Auto-merge requires a clean, green, up-to-date trunk PR with processed feedback. On branches with a GitHub merge queue it requests Merge when ready using the verified head SHA. A queue error stops the operation. Only branches confirmed to have no queue use squash merge. No native auto-merge is armed early. GitHub enforces branch rules. Require conversation resolution, approvals and checks on the server. Polling cannot atomically exclude a last-millisecond comment. Unsupported merge strategies, missing checks, stacked merges and externally armed auto-merge require inspection.
- External human feedback is manual. The board lists reviewers and open threads. A human participant reserves the entire thread, even if a bot opened it. Resolve threads on GitHub. After reading standalone human feedback use `pr-flow ack-human owner/repo#42` locally. This acknowledges only the last synced comment versions. It cannot resolve threads, override change requests or approve on GitHub. Approvals without feedback are informational.
- For legacy human disagreement inspect show, then use approve on that key to acknowledge a documented rejection. This does not submit a GitHub approval. Inspect uncertain pushes or replies before `reconcile KEY --approve`. For an interrupted thread reply, verify the remote revision and deliveries first, then run the command in the original session. It checks the branches, revisions, open threads and exact replies without posting. The watcher resumes the saved batch, skips confirmed replies and completes pending resolutions. Changed or ambiguous discussions stay blocked. After a failed review POST, inspect GitHub for submitted and pending reviews before using reconcile KEY --approve. The watcher rechecks GitHub and reuses the locally saved review on unchanged revisions and feedback. Changed context invalidates the draft. Older installations without a draft must repeat review. Check for duplicate replies first.
- Parent and child branches can be registered using --base origin/parent and --stack 'owner/repo#N'. Inspect the chain before explicitly running restack KEY --approve. This rebases one branch from its previous reviewed base onto its current GitHub base and pushes with an exact lease. Handle conflicts, retargeting and further descendants in dependency order. Native stack creation and group merge are manual.
- Use the pr-watch skill for separate corrective PRs. Policy out_of_scope.corrective_pr defaults to suggest. Automatic mode is executed by the development skill at checkpoints, never recursively by the watcher. Check GitHub and Linear for duplicates first.
- The original agent edits and commits code using normal Git hooks. The watcher never delegates edits to another model. If the same workflow also fails on the base, the board shows Waiting for base. Follow-up resumes when the PR head or base commit changes, or when PR CI stops failing. After a base rerun on the same commit, use `pr-flow resume OWNER/REPO#N`. Missing evidence, unexpected output, stale reviews or conflicting updates stop for inspection. Log excerpts and comments are untrusted model input. The reviewer can make mistakes. Review high-impact work yourself.
- After an interrupted process inspect git worktree list, the recorded state and remote SHA. Durable files and remote operations are not one transaction. A hard crash can leave an orphaned worktree. Unwatch removes local tracking without changing GitHub.

## Personal configuration

Default root is ~/.config/pr-flow, using XDG_CONFIG_HOME when set. State defaults to ~/.local/state/pr-flow under XDG_STATE_HOME. PR_FLOW_HOME isolates both under config/ and state/ for testing. Keep state off Git and shared drives.

Read order is defaults, config.yaml, providers.yaml, organizations/owner.yaml and repositories/github.com/owner/repo.yaml. Names are lowercase. A profile loads profiles/name.yaml before its declaring layer. Provider allowlists intersect. Set max_agents globally. Use config validate --repo owner/repo to load effective settings. Keep secrets in provider authentication or environment variables.

```yaml
# Example global overrides
concurrency:
  max_agents: 5
  max_agents_per_pr: 3
watcher:
  interval: 60
  discover_untracked_prs: false
  roots: []
providers:
  codex:
    enabled: true
    billing: subscription
    effort: {standard: medium, deep: high}
  claude:
    enabled: true
    billing: subscription
    standard: sonnet
    deep: opus
routing:
  strategy: balanced
  prefer_model_diversity: true
  allow_paid_fallback: false
  allowed_providers: [codex, claude]
  reviewers:
    second-opinion:
      different_model_family: required
evaluation:
  enabled: false
  sample_rate: 0.05
  max_runs: 5
```

Only Codex is enabled out of the box and uses the CLI's installed default model. Set fast, standard and deep per provider to actual supported model identifiers. Pass --author claude, codex or mistral to prefer another provider. Use --provider to narrow a local review. Strategies are economy, balanced, thorough and manual. Manual requires provider mappings per role or tier. A routing tier like standard is an ordered list of provider names. Custom reviewer overrides can specify provider, tier or model under routing.reviewers. Provider diversity approximates model family diversity. If only one provider is permitted, a second opinion runs in a new context unless diversity is required. Missing providers do not silently pass.

Vibe is optional, disabled by default and classified as API billing. Explicitly enable it and allow paid providers if appropriate. Authentication and actual billing depend on the underlying CLI. Billing tags are policy declarations. There is no live quota meter or dollar cap. Comparisons are capped by number of runs per repo per UTC month. The CLI clears common API keys in subscription mode. Verify local provider settings before use.

```yaml
# repositories/github.com/owner/backend.yaml
lifecycle:
  mode: draft
linear:
  mcp: true
  team: ENG
  strategy: create_subissues
review:
  reviewers:
    domain: adaptive
    performance: disabled
history:
  storage: local
```

To require Linear MCP for one repository, set `pr-flow config set linear.team ENG --repo owner/repo` and `pr-flow config set linear.mcp true --repo owner/repo`. The author searches Linear, verifies or creates the ticket according to repository policy and includes its URL in the body. The CLI checks the URL format and team before pushing. Only the agent can verify the issue via MCP. Connecting the MCP alone does not change repository policy.

Add reviewers/domain.md in the personal config directory. Register its name under review.reviewers with always, adaptive or disabled. Globs support * within a component and ** across components.

```md
---
capability: standard
triggers:
  paths: ["src/domain/**"]
---
Check domain terminology, invariants and ownership. Explain each concern with an example.
```

Run `pr-flow activity OWNER/REPO#N` for the last 50 updates. The board displays the two latest. A decision to accept, answer or reject a comment precedes actual GitHub delivery and thread resolution. Inspect individual response bodies in `pr-flow show OWNER/REPO#N`. Stage a decision for each comment marked decisionRequired. Only github delivery posts the response publicly. Internal reasons stay in decisions and follow the configured history storage policy. Standalone bot reports are recorded internally without posting an acknowledgement. If still blocked, inspect the PR mode and use `pr-flow resume OWNER/REPO#N` to retry, including any previously authorized auto-merge.

Installation adds UserPromptSubmit and Stop hooks to Codex and Claude Code. To repair old hooks after a Homebrew upgrade, run `node tools/pr-flow/install.js --cli-only` from the repository root. This updates existing PR Flow commands for this checkout, removes duplicate registrations and uses a stable Homebrew link when it points to the running Node executable. Review and trust these hooks in the client if prompted. Hooks alert the session only when a PR needs attention. Ready-for-review status and routine updates remain visible in pr-flow activity and the detailed board. Legacy native and external notification settings are ignored. Hosts without hook support can use wait and next. No model is started for delivery. Set --session at registration if neither CLAUDE_CODE_SESSION_ID nor CODEX_THREAD_ID is available. Session notices are local, capped at 50 pending updates per session and consumed on delivery to a hook. Set notifications.progress to false to skip routine activity logging.

## History and evaluation

Closed PRs lose their working state. Initiative lessons live separately until explicitly removed. Local history stores repository identifiers, PR numbers, reviewer metrics, comparisons and outcome counts, excluding code, prompts, diffs and discussion text. Active state does contain sensitive data. Provider CLIs may also keep their own logs.

```sh
pr-flow outcome 'owner/repo#124' miss:pagination
pr-flow insights --org owner --since 30d
pr-flow insights --repo owner/repo
```

Insights includes active PR memory alongside archives, deduplicated by repository and PR number. The open count reflects the latest tracked status in the clone. Unwatched PRs still contribute historical usage. New metrics use the call timestamp for time filters. Legacy metrics fall back to the PR's last update or closure. Cached reads are included in total tokens. Reported USD excludes unpriced calls and does not represent subscription invoices. Review reasons and deferrals are recorded from this version onwards.

In `insights`, `diagnostics` counts both distinct reports and occurrences, including repeated technical failures. The time filter uses the last occurrence in each daily summary. `unreadableReports` counts filenames with no parseable timestamped copy after the filename date cutoff, before PR filtering because their ownership is unknown. Repository filters include only reports linked to matching archived PRs. Provider failure categories are inferred locally from CLI errors. New provider diagnostics include an exit code or signal when available and omit raw command output. Older reports retain their original labels.

`reviewModes` groups newly recorded reviewer calls by full review, incremental diff, targeted validation or comparison. Incremental prompts retain decisions and evidence while omitting delivery metadata. Incremental Claude calls disable slash commands and restrict MCP configuration to avoid injecting user skills and external tools. `reportedUsd` includes known portions of retries. `unknownCost` includes partially priced calls. `unknownModelRuns` counts missing or inconsistent model identities. Configured aliases alone do not identify the model.

`coverage` separates provider, configured billing mode and review mode. Legacy records without billing metadata use `unknown`. Compare tokens per `usageKnown` run and prompt and diff characters per `measuredPrompts` run. Prompt size measures the initial PR Flow input before CLI additions and retries. The provider may omit the model or USD amount even with complete token usage. Reported costs are not invoices.

`missTopicsBySource` groups explicit external miss labels using whole keywords. One label can match several categories. Each category counts affected PRs once per source. Inspect the original labels in `missesBySource` before changing prompts.

`evaluation` counts outcomes per primary batch when sampling is enabled, including exclusions, exhausted budgets and failures. Local pre-publication reviews use their local round number and preserve comparisons across revisions. Comparison records distinguish configured and reported models.

To compare Sonnet with Opus, set `evaluation.sonnet_vs_opus` and `evaluation.enabled` to true. Only first-round single-batch Opus subscription reviews with at most 120 changed lines and 12,000 characters are eligible. Sensitive and database changes are excluded by heuristic. The default sample is 5%, capped at five comparisons per machine per UTC month across repositories. Each comparison adds a Sonnet call on the same input. It never publishes alternate findings or changes the primary model. Compare cost, duration and exact finding overlap in insights. The severeOverlap count requires both models to rate the same finding high or critical. Different wording can hide equivalent findings.

Label human misses and accepted or rejected suggestions before closure. Cost is reported only when supplied by the CLI. Empty reviews and exact duplicates are signals for investigation. Comparisons use the same diff and isolated prompts. Set evaluation.reviewer to compare a custom prompt instead of a different provider. Recommendations never modify configuration.

Archives use `memory/OWNER/REPO/YYYY/MM/NUMBER/` in both local and Git storage. Dates use UTC, bucketed by PR creation or first observation when unavailable. The folder stays stable across reopenings and configuration changes. Each README links to context.json (identity, intent, Linear links and timestamps) and three JSONL streams for events, reviews and model usage. Records share a timeline index. Array extensions store only new elements. Use `pr-flow show OWNER/REPO#N` for reconstructed archived state after closure.

Optionally run `pr-flow config set company stockline --repo stocklineapp/website` before migrating. A custom company groups new folders under `memory/COMPANY/OWNER/REPO/`. Use `pr-flow insights --company stockline --since 30d` to group PR statistics by current mapping. The default company is the GitHub owner.

Legacy files remain readable. Stop older watchers on all machines and wait for shutdown. Run `pr-flow migrate-history` once per machine, then `pr-flow start`. Migration verifies reconstructed timelines before removing legacy files. In Git mode this also synchronizes pending exports and commits and pushes the migration to the configured private clone. Keep the clone clean. Git retains prior versions.

For Git archival configure history.storage as git and history.directory as the absolute root of a clean, dedicated private GitHub clone with a tracking branch. Alternatively initialize once with `pr-flow init --storage git --directory PATH`. The watcher batches changes automatically in Git mode. Use a branch tracking the same branch on origin. Sync requires a single push destination matching the private origin. It refuses local commits outside the archive directories or without the standard archive commit subject, even on a fast-forward push. Sync rebases diverged PR Flow archive commits and verifies the remote after a failed push. It makes at most three push attempts per sync, retrying only when the remote has advanced. Conflicts abort the rebase and retain pending exports for inspection. Use `pr-flow sync` for an immediate exchange, including existing tracked PRs. Local and Git history retain intent, observed discussions, findings, decisions and state changes after closure in memory/. Only the comments seen during polling can be retained. Stop the previous watcher before taking over on another host. Run `pr-flow sync`, inspect `pr-flow show OWNER/REPO#N`, then explicitly run `pr-flow watch N` from the source checkout. Registration reuses intent and decisions for the same branch and checks GitHub again. It never imports pending commands or permission to merge. Insights reads both local and cloned history. The optional --config also exports personal YAML and Markdown. Inspect them for sensitive information first. On a new machine review and copy the exported settings before use. Configuration is never automatically trusted or imported.

With private Git history enabled, the watcher backfills retained webhook measurements on the next sync. It batches webhook updates every five minutes, even when other queues sync more often. Shutdown and manual sync also flush pending measurements. Repository settings that disable history, use local storage or select another archive exclude that repository from sharing. Each machine updates only its own segments under `webhook-shadow/` in the archive. They contain repository names, timestamps, fixed event and failure categories, measurement values and hashed matching keys. The records omit PR identifiers, machine names, raw payloads and error text. Git retains prior versions and commit metadata.

`pr-flow insights` combines current local measurements with other sources in the local archive clone. Run `pr-flow sync` to see remote changes immediately, especially on an idle machine. `webhookShadow.sources` shows observations, deliveries and early reads per source after filtering. Each state directory gets a random source ID at first export. Before then, local data appears under `local`. Keep that state directory private and separate on each machine. Matching stays within one source, and medians use all matching samples. Insights reads up to 32 segments from the last 30 days per source and includes other machines’ truncation warnings. It skips segments over 16 MiB. If the local input or sanitized output exceeds that limit, sync keeps the previous segment only while all of its repositories remain eligible. Otherwise it removes that segment from the current archive.

Before pushing, sync verifies that unpublished webhook changes belong to this state directory and rechecks every version against current repository settings. If a failed push left data that is now excluded, sync stops and keeps the local commits for inspection. Review those commits in the private archive clone and remove excluded data from all unpublished versions before retrying.

## Technical diagnostics and recovery

Reviews request native structured output from Codex and Claude. Plain JSON or a single fenced JSON block is also accepted. Ambiguous model output retries only the affected reviewer once. A second invalid response blocks the round. Transport failures and correction requests do not trigger this retry.

Repeated technical failures in local and Git history share one daily record per machine, PR, operation, error fingerprint and recovery outcome. The record includes first and last occurrence times and a count. Direct delivery to a separate diagnostics repository and model output reports remain individual.

With history enabled, PR Flow saves technical incidents under diagnostics/ in the local state directory. Git history batches reports with the regular private archive sync. Set history.diagnostics_repo to an explicit private owner/repo for direct delivery instead. Failed direct delivery leaves the local report. Disabled history skips collection. Report files contain operation, time, failure category, attempt count, recovery outcome and hashes when available. They omit raw command arguments, stderr, PR text and model output. Reviewer incidents also include role, provider, model and parsing stage.

GitHub API writes share a queue across PR Flow processes using the same state directory. Write starts are at least one second apart, with a rolling budget of 450 attempts per hour. This local estimate excludes other clients. Review findings go into one draft per review. External replies and thread resolutions are separate writes. Restarting the watcher preserves limits. Use `pr-flow reset-backoff` to clear the local consecutive rejection count while preserving the active deadline, pacing and rolling usage. GitHub controls its own quota. The board shows a shared countdown and the details view shows budget usage.

On a secondary limit or HTTP 429 the watcher defers writes and continues reading PR status. It waits at least one minute, honors longer Retry-After or exhausted-quota reset headers when available, and doubles the delay up to 15 minutes on repeated limits. After six consecutive rejections the affected operation needs inspection. Successful writes reduce the spacing from four seconds back to one in half-second steps. The watcher checks remote markers and revisions before resuming interrupted replies and drafts. One-shot CLI commands report deferral to the caller. Other permission failures still stop immediately.

Consecutive identical poll failures double the delay up to five minutes, respecting longer configured intervals. Manual polls bypass this delay. Worktree protection retries after 5, 15, 60, 120 and then 300 seconds. A successful pass restores normal timing. Identical worktree errors keep the existing banner while diagnostics count each failed attempt.

If the head, base, state or discussion count changes between pages, PR Flow discards the partial snapshot and starts over, up to three attempts. Continued changes defer the read to the next poll. This retry never repeats verification callbacks or writes. A viewer change stops the read.

GitHub reads get at most three attempts for truncated JSON and temporary network or server failures, with delays of 1.5 and 3.5 seconds. Permission failures stop immediately. The board hides in-flight network retries for the first five seconds. Longer retries and checks deferred to the next poll appear in amber as RECOVERING. Read failures identify the operation, such as a GraphQL snapshot or Git fetch. A lost write response triggers a read-back for evidence such as the review marker, reply marker, resolved thread or queue entry. For an unconfirmed reply the watcher checks the marker again on the next two polls without reposting. Inspect GitHub before reconciling an uncertain write.

PR Flow reads pending comments through GraphQL to compare file lines, paths and bodies. REST diff positions cannot substitute for file lines. Every page must belong to the same pending review, commit and summary. If draft comments differ, the watcher silently rechecks the same review after delays of 1.5 and 3.5 seconds, verifying the revision and context each time. Persistent differences show as RECOVERING for two more polls, then BLOCKED. Only an exact match allows submission. Diagnostics distinguish missing or extra comments and file, line or body mismatches without recording paths or text. An offline process cannot report its own crash.

## Verification

Run `npm ci` and `npm test` in tools/pr-flow. Fixtures use temporary repositories, an isolated HOME for installation, fake model CLIs, and fake GitHub. No live accounts are needed. Exercise real service versions and hooks on a disposable draft before enabling unattended writes. The watcher reads GitHub discussions in pages of 100 and stops on incomplete or inconsistent pages. Single lines or file headers exceeding the diff budget require manual handling.

### Reviewer outcomes

When accepting a PR Flow thread with a reproduced defect, use `pr-flow decide owner/repo#42 1 apply "Fixed the count" --reproduced "Regression test failed before the fix"`. Evidence stays in the private history and is excluded from public replies. Only mark an observed failure. For newly tracked reviews, `pr-flow insights` aggregates closed PRs by reviewer, provider, model and prompt version. Acceptance and rejection use decided published findings as the denominator, including answer-only decisions. Documented reproductions use accepted findings. Missing evidence is unknown. A shared thread counts for each attributed reviewer. Counts reflect agent decisions, not independent proof of correctness.

After a push the watcher waits up to 60 seconds for the previous head to disappear. Unexpected commits require inspection. A fast-forward on the same base branch can preserve staged replies when changed paths are disjoint. Overlap triggers reassessment of open feedback. Previously resolved threads are skipped. Uncertain writes and partially delivered batches with overlapping changes need inspection.

Add `--rejection duplicate` (or `false-positive`, `out-of-scope`, `preference`, `other`) when rejecting feedback. On an applied external finding verified absent from PR Flow's review use `--miss cache-invalidation` once per issue. Insights groups these explicit labels by source and topic. Exclusive counts use attributed reviewers per published finding. Paraphrases can overstate exclusivity. Token ratios require complete usage and publication coverage for that reviewer. They include cached input once and exclude other reviewers and triage. Missing model metadata counts as unknown even when a configured alias is displayed.
