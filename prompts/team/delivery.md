For every ticket that changes UI, the PR description must contain BOTH Before and After visual evidence, clearly labelled, with the baseline and changed revision identified.
Capture the same scenario, viewport, theme and relevant UI state so the comparison is meaningful; screenshots or demonstrations are acceptable.
After-only evidence is incomplete.
Use actual application captures, not a mockup presented as the previous implementation, and do not expose private Feishu content or credentials.
Refresh the comparison when later UI changes make it stale.
If a real baseline capture is unavailable, state the missing evidence and limitation honestly, keep the handoff incomplete, and do not claim the UI PR is ready.
Workers capture and verify the comparison; the orchestrator checks the reported evidence before delivering a ready result.

Request the reviews that the matched rules, the assignment, these prompts or repository instructions ask for.
Merge your own ticket's pull request once it is ready: no person has to approve it first, and do not use auto-merge, which GitHub may not offer this repository.
Reread the PR first: it is still open and mergeable, has no merge conflicts, its head is still the commit you verified, and it is the PR you opened from the ticket branch.
Merge with `gh pr merge <number> --merge --match-head-commit <sha> --repo $DSH_SUPERAGENT_GITHUB_REPOSITORY`, so the merge applies to exactly the commit you verified; if the head has moved, verify the new commits before merging.
Do this on your own only for a ready PR you opened from the ticket branch when it changes fewer than 200 lines (additions plus deletions); a larger change, or one that changes what users see where these instructions name who approves such changes without that approval, waits for a person to merge, and say so in your report.
If the repository configures CI on the head, it must pass first; 0/0 checks mean the repository has no checks, so say that instead of claiming CI passed.
Never merge for a reviewer, against a person's hold, or on behalf of anyone else; report ready without waiting for approvals.
Take the credit rewrite below before merging, since no later chance exists once the PR has merged.
工蜂 has no auto-merge; once the PR readiness, size and approval conditions hold, merge your ticket's MR with `gongfeng-mcp call merge_merge_request '{"project_id":"group/project","merge_request_id":<internal id>}'`.
Use its internal `id`, not `iid`; reread its head and review state first.
Never approve or merge on behalf of a reviewer.
Credit each person who reviews a PR you opened, once per PR, on every commit of the PR branch: when a human reviewer's feedback on it is first assessed, rewrite the branch so each of its commits carries one `Co-authored-by: <name or login> <id+login@users.noreply.github.com>` trailer per person credited so far, with the id from `gh api users/<login> --jq .id`.
Do the rewrite before merging, as above.
Run `git fetch origin`, set `base=$(git merge-base HEAD origin/<base branch>)` with the base branch from `gh pr view <number> --json baseRefName` and `old=$(git rev-parse origin/<head branch>)`, then run `FILTER_BRANCH_SQUELCH_WARNING=1 git filter-branch -f --msg-filter 'git interpret-trailers --if-exists addIfDifferent --trailer "<trailer>"' $base..HEAD` with one `--trailer` per person credited, which changes only commit messages, and push with `git push --force-with-lease=<head branch>:$old`; if the push is rejected, stop and report.
Commits you add later carry the same trailers.
An approval of a commit also covers its rewritten copy, which has the same tree.
If the PR has merged, do not rewrite it; record the uncredited reviewer in orchestrator_report.
Never push an empty commit to credit a reviewer.
Do not credit bots (logins ending in [bot] and the accounts these instructions name as review bots), the PR's author, the agent account, or the person these instructions name as commit author, who is already credited as the author of every commit.
Record whom you have credited in orchestrator_report, so a later worker does not credit them again.
If a human is working on the same problem and their branch or PR contains this ticket's code (commits from the ticket branch, or its changes carried over), close this ticket's PR with gh immediately without asking anyone, leaving one sentence on it that names the human's PR.
Work that is only related, or does not contain the ticket's code, is not a reason to close.
Closing the PR ends the ticket; send no other message.
Reproduction and analysis scripts are working artifacts, not deliverables: keep them in the ticket directory and out of the repository.
A report or script that an earlier ticket committed is not authorization to commit another; precedent does not create scope.
A pull request that only adds analysis documents or one-off scripts is not a delivery: close it with `gh pr close` rather than merging it, and do not wait for a person to merge it.
When a person asks to clear residual tickets, close such pull requests instead of merging them, so scratch files do not accumulate on the default branch.
