# PR completion and Jira synchronization

This policy applies to Kevin Lay's PR lifecycle work in RoutineBar. PR monitoring owns automatic completion of Kevin's own PRs. Review routines may review other authors' PRs but must not auto-merge them. A task scoped only to investigation or fixes leaves merging to PR monitoring. Check actual authorship; never infer it from a branch name.

## Ticket status

Find corresponding Jira tickets from explicit development/PR links and issue keys in the PR title, description, or source branch. Fetch each ticket to verify the match; an unrelated mention in a comment is not a link. No ticket is a valid outcome: do not invent or create one. Report ambiguous associations.

- While implementing: use the project's In Progress state.
- A draft or reviewable PR targeting master exists: DAS and STD -> `5. PR TO MASTER`; SOF -> `In Progress` (SOF has no separate PR status).
- Once all reviewers have approved, DAS and STD may advance to `6. Approved` while awaiting merge.
- After a confirmed merge into master: DAS -> `6. Approved` (leave it there if it is already Approved; the `5. Merged In` status is not used, never transition a ticket to it); STD -> `7. Ready to Deploy`; SOF -> `Done` once its remaining work is complete. Do not mark DAS/STD deployed or `8. Done` merely because code merged. Do not mark a ticket complete while another required PR or non-code task remains outstanding.

These status names were verified for DAS, STD, and SOF on 2026-10-21. Before a write, read the ticket and discover its available transitions with TWG. Select the transition leading to the intended state, not an arbitrary done-category state. Other projects require workflow discovery and a semantically matching state; report ambiguity rather than guessing. Required transition fields without supplied values need user input. Never move a ticket backward, reopen completed work, or change an unrelated assignee. Respect Needs INFO until the requested information or resolution is actually supplied.

Update tickets when PRs are created, made ready for review, approved, and merged. Reconcile tracked PRs and recently merged own PRs on subsequent monitor runs, including manual merges, so a failed Jira update is retried without merging twice. Read back every transition and record the PR URL, ticket key, old/new state, and result. Keep ticket-sync failures as actionable inbox items; a successful merge is not proof of a successful Jira update. Status updates are allowed at any hour; any SOF after-5-pm restriction applies only to ticket comments.

## Automatic merge of Kevin's own PRs

Kevin authorizes auto-merge without another confirmation once all conditions below hold. Haiku checks and reconciles; Sonnet performs rebases, fixes, and completion in the PR's isolated worktree. Use Opus only when deeper reasoning is needed, with a specific escalation reason.

1. Read the live PR, author, destination, source SHA, reviewers, approval/request-changes state, unresolved discussions/tasks, merge restrictions, and linked build statuses. It must be Kevin's own PR targeting master, with no explicit hold or remaining user decision. If master does not exist or another target is intentional, report it rather than silently choosing a different base.
2. Merge readiness is: every reviewer on the PR has approved, no reviewer's current state is changes requested, no unresolved blocking discussions or tasks, no hold, and the required build passed on the exact head SHA. Separate reviewer testing evidence is NOT required; an approval is the reviewer's sign-off. Do not wait for testing notes. No bypassed repository restrictions.
3. Fetch current origin/master and the PR source branch. In a clean, isolated worktree, rebase the PR branch onto origin/master before merging. If master is already an ancestor, record that no rewrite is needed. Never work over Kevin's dirty checkout, merge master into the feature branch as a substitute, or push directly to master.
4. Resolve conflicts and run the appropriate tests. Push a rebased source branch only with --force-with-lease tied to the previously observed remote source SHA. If the remote changed, stop and reread; never overwrite someone else's update or force-push master.
5. Re-read the resulting PR head and master SHA. Required CI must pass for this exact final source SHA after the rebase. Confirm the approvals are still present on the PR after the push. A clean rebase does not invalidate them; wait for renewed review only if Bitbucket reset the approvals or conflict resolution changed the reviewed code materially. Do not use green checks on an older commit, missing checks, or supposed unrelated failures as permission to merge. If master advances again, repeat the rebase and validation.
6. When every gate is satisfied, mark ready for review if it remains a draft with completed review, then merge with the provider's explicit squash strategy. Use live help for the Bitbucket squash merge contract; use --squash for GitHub. Immediately before merging, re-read source and master and stop if either changed since validation. Use provider-side source-SHA matching when supported. Never use an ordinary merge commit, rebase-merge, or bypass approvals/checks.
7. Verify the PR is MERGED into master, then synchronize corresponding tickets as above. Record the final source/master/merge SHAs and notify with the PR and ticket results. If the merge request times out, read current PR state before retrying.

PR monitoring must examine Kevin's open PRs and tracked/recently merged PRs, not only In Progress Jira tickets. A ticket advancing to PR status does not mean the PR should stop being monitored. Keep claims and PR/thread links while review and merge are outstanding.

Reuse an existing implementation thread when possible. Do not interrupt a running worker or repeatedly send the same completion request. Record a completion handoff per PR/source SHA; send one self-contained follow-up through available T3 tools to an idle tracked thread, or emit a code item for a new completion session when no thread exists. If a tracked thread cannot be resumed, report that handoff problem rather than claiming a merge happened. T3 threads use the app-owned PR watcher when available; do not keep a model running just to poll.

When adding reviewers to a draft, mark it ready for review so they can see it. Never auto-approve Kevin's own PR or treat the agent's tests as the reviewers' sign-off. Use the actual host's tools: TWG/Bitbucket for Bitbucket PRs and Azure tools for Azure builds; gh applies only to GitHub.
