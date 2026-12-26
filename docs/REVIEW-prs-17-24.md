# Review guide: PRs 17 to 24

_Written 2026-12-26 for Gokul. Delete this file once the PRs are merged._

## In short

- **Merge all eight, in order, with merge commits.** Don't squash: squashing #17 makes #18 conflict.
- I rehearsed the merges on a copy of `main` (at `e47012e`). All eight merge cleanly, and lint, typecheck and every test pass after
  each one, so you can stop after any of them.
- **Your main job is the privacy question:** are you happy with what newly leaves each machine? See the table below.
- **Merging is not a vote that ALS helps.** Two test series found no saving. I still recommend it, because the cards are now
  accurate, and any later test should run on them.

## What newly leaves a developer's machine

All of it is redacted, passes the egress gate, and goes to the `agent-sync` branch.

| PR | New on the card | Think about |
| --- | --- | --- |
| [#17](https://github.com/gokulsankar2/AgentLiveShare/pull/17), [#21](https://github.com/gokulsankar2/AgentLiveShare/pull/21) | Name, commit id and time of the last push, for up to 3 branches | Are any of your branch names private? |
| [#18](https://github.com/gokulsankar2/AgentLiveShare/pull/18) | Up to 200 characters of the prompt, where it used to stop after the first sentence | If a prompt is only a paste, this is pasted text |
| [#20](https://github.com/gokulsankar2/AgentLiveShare/pull/20) | Paths of files changed through Bash, never their contents | Far more paths than before; never-sync rules apply |
| [#22](https://github.com/gokulsankar2/AgentLiveShare/pull/22) | Up to 1,536 bytes per card, was 1,024 | More file names fit |

[#19](https://github.com/gokulsankar2/AgentLiveShare/pull/19) and [#23](https://github.com/gokulsankar2/AgentLiveShare/pull/23) change how existing facts are worded and listed. [#24](https://github.com/gokulsankar2/AgentLiveShare/pull/24) is test code only.

## What to look at in each PR

Lines are added lines of code, without tests and docs.

| PR | What it does | Lines | Care | Start here |
| --- | --- | --- | --- | --- |
| [#17](https://github.com/gokulsankar2/AgentLiveShare/pull/17) | Tells teammates about a push at once | 450 | **High** | [`landedState`](https://github.com/gokulsankar2/AgentLiveShare/blob/f0d07ee/packages/core/src/hooks/hooks.ts#L410), [`landed branch`](https://github.com/gokulsankar2/AgentLiveShare/blob/f0d07ee/packages/core/src/distill/card.ts#L215) |
| [#18](https://github.com/gokulsankar2/AgentLiveShare/pull/18) | Tells a working agent when a teammate starts | 329 | **High** | [`readyForNotice`](https://github.com/gokulsankar2/AgentLiveShare/blob/c387ffa/packages/core/src/hooks/hooks.ts#L495), [`leadSentences`](https://github.com/gokulsankar2/AgentLiveShare/blob/c387ffa/packages/core/src/distill/text.ts#L145) |
| [#19](https://github.com/gokulsankar2/AgentLiveShare/pull/19) | Finished cards name the right commit and tasks | 175 | Medium | [`openInPlan`](https://github.com/gokulsankar2/AgentLiveShare/blob/28c2834/packages/core/src/teamview/tools.ts#L159) |
| [#20](https://github.com/gokulsankar2/AgentLiveShare/pull/20) | Lists files changed through Bash | 576 | **High** | [`filtersOff`](https://github.com/gokulsankar2/AgentLiveShare/blob/a9a3418/packages/core/src/daemon/changes.ts#L131), [`applyChanges`](https://github.com/gokulsankar2/AgentLiveShare/blob/a9a3418/packages/core/src/daemon/session.ts#L401) |
| [#21](https://github.com/gokulsankar2/AgentLiveShare/pull/21) | Remembers several pushes, limits notices | 286 | **High** | [`pushNews`](https://github.com/gokulsankar2/AgentLiveShare/blob/234cc86/packages/core/src/hooks/hooks.ts#L557) |
| [#22](https://github.com/gokulsankar2/AgentLiveShare/pull/22) | Larger cards | 36 | Low | [`withFewerFiles`](https://github.com/gokulsankar2/AgentLiveShare/blob/842d169/packages/core/src/teamview/tools.ts#L202) |
| [#23](https://github.com/gokulsankar2/AgentLiveShare/pull/23) | Names each file once | 66 | Low | [`shrinkInProgress`](https://github.com/gokulsankar2/AgentLiveShare/blob/aa12861/packages/core/src/distill/budget.ts#L54) |
| [#24](https://github.com/gokulsankar2/AgentLiveShare/pull/24) | The series 3 test | 1,797 | Medium | [`the push to staging`](https://github.com/gokulsankar2/AgentLiveShare/blob/8c739f6/docs/eval/auto/src/land-branch.ts#L208), [`clean`](https://github.com/gokulsankar2/AgentLiveShare/blob/8c739f6/docs/eval/auto/src/fetch-hook.ts#L42) |

## Security: four things to check yourself

1. **Teammates' text reaching git (#17, #21).** A card could hold a hostile branch name. Only plain names (letters, digits, `. _ / -`,
   no `..`) and hex commit ids get through, with no shell and a 2 s limit.
2. **Teammates' text reaching your agent (#17, #18, #21).** It must appear only inside the `teammate_data` block. Outside it there
   should be only checked logins and agent ids, counts and fixed text.
3. **Git running on your repo after every Bash call (#20).** `git status` can run filter programs named in a repo's git config.
   `filtersOff` turns them off.
4. **Whose file is it? (#20)** A file is credited only if its own modified time falls inside one of the agent's Bash calls. A file
   you save during such a call is credited to the agent by mistake. That gap is known and stays open.

The redaction rules and the egress gate itself don't change. In `redact/`, `redactCard` now also covers the new branch names.

## Decisions that are yours

| PR | Question | My recommendation |
| --- | --- | --- |
| #17 | OK that ALS doesn't check for news right before `git push`? | Yes. A check there could let a teammate's card block your command |
| #18 | Keep the early notice, though it saved no work? | Yes for now. In all 3 series 3 runs with ALS, the second agent told its user about the overlap |
| #20 | OK to share paths of files changed through Bash? | Yes. Without it, 73 of 77 recorded cards listed no files |
| #21 | Is one push notice a minute per teammate session enough of a limit? | Yes. Someone inventing many sessions can still send more |

If you say no to #18 or #20, don't skip that PR, because the later ones build on it. Ask for a switch to turn it off instead.

## Not proven yet

- **#21:** a full card once dropped a push to `staging`. The fix has a test but hasn't been seen in a real run.
- **#22:** the shortened notices for large teams are covered by tests only.
- **#20:** not tested on Windows.
- **#24:** its pilot had 3 runs per arm, too few to prove there is no effect. See [the results](eval/auto/RESULTS-series3.md).

## How to merge

Merge #17 first:

```bash
gh pr ready 17 && gh pr merge 17 --merge
```

Then for each of 18 to 24, in order, point it at `main` and merge it:

```bash
n=18; gh api -X PATCH repos/gokulsankar2/AgentLiveShare/pulls/$n -f base=main --silent && gh pr ready $n && gh pr merge $n --merge
```

- If GitHub says a PR isn't mergeable yet, wait a few seconds and run the merge again. It is still working out the new base.
- Changing the base doesn't rerun a PR's CI. CI does run on `main` after each merge, so check that before going on.
- Keep the branches until all eight are in. Deleting one early can close the PR that builds on it.
- On the website: change the base with **Edit** beside the title, press **Ready for review**, then choose **Create a merge commit**.

## After merging

On every machine that runs ALS, pull, rebuild and reinstall. The hook setup itself didn't change.

```bash
pnpm install && pnpm typecheck && pnpm --filter agent-live-share package && code --install-extension packages/extension/agent-live-share.vsix
```

Old and new versions can share a branch in the meantime: older ones ignore the new fields.
