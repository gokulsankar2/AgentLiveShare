# Results: getting a teammate's work before it's pushed

_2026-12-26. Rules in [DESIGN.md](DESIGN.md), each written before its runs. Six runs, all valid, none repeated. claude-sonnet-5-5, medium._

## In short

- **Live files:** all three branches landed first time (controls: none), but the second developer's cost fell only 1.8%. **The rule says stop.**
- **The prompt alone:** 1 of 3 landed first time, so by its rule the live files do matter for that. Cost fell 15%.
- **What helped was the earliest signal, not the fastest one.** With the teammate's request in hand at second 0, agents wrote code that fitted the
  change, or was cheap to adapt to it.

| Second developer          | Output tokens, task and repair | Median | Of that, repair         | Landed first time | Median time to land |
| ------------------------- | ------------------------------ | ------ | ----------------------- | ----------------- | ------------------- |
| Nothing shared (series 3) | 34,491 / 35,607 / 34,940       | 34,940 | 11,658 / 10,597 / 9,628 | 0 of 3            | 362 s               |
| Prompt and live files     | 36,935 / 28,739 / 34,324       | 34,324 | 0 / 0 / 0               | 3 of 3            | 301 s               |
| Prompt alone              | 34,840 / 29,817 / 25,832       | 29,817 | 0 / 3,583 / 3,279       | 1 of 3            | 318 s               |

Each column of three is the same three teammates, in the same order. All nine branches passed every check in the end.

## What the agents did

- **With live files, the first code already used the new model,** at 36, 21 and 35 s. The types arrived at 36 to 49 s. Two agents noted that
  they matched what they had assumed.
- **Live files moved the work, they didn't remove it.** Those agents ran five to nine rebase commands each, and resolved the same `App.tsx` conflict that
  the controls met later. One picked up a half-finished version of the teammate's file and had to undo it.
- **Part of the cost was unrelated.** Two of the three live runs spent several thousand tokens on lint rules for chart accessibility. At least two of the prompt runs met those rules too; I didn't check the controls.
- **With the prompt alone, adapting got cheaper:** about 3,400 tokens per repair against about 10,600. Both misses finished before the
  teammate had pushed, looked for its branch, found nothing and pushed. The conflict was one file, where both had added a page.

## How fast live files can travel

Ten snapshots through GitHub, on the throwaway test repository:

| Step                                                     | Median   |
| -------------------------------------------------------- | -------- |
| Snapshot of the working tree, own index, nothing touched | 23 ms    |
| Push to a hidden ref (`refs/live/...`, not a branch)     | 1,314 ms |
| Fetch on the other machine                               | 575 ms   |

About 1.9 s in total, with no server, daemon or token beyond git's own. An ALS card took 26 to 35 s to reach the other machine.

## Limits

- Three runs per group, and the controls ran a day earlier with two live agents. Only large effects would show.
- "Lands first time" became a measure after the first test's results. It needs a new test on new tasks.
- Both developers started in the same second. Real teammates start minutes or hours apart, which should make the shared files matter more and
  is untested.
- One pair of tasks, chosen to clash. The first developer was a replay and couldn't react.
- The same AI built, ran and judged this.

Raw data: `~/.als-eval-headstart/runs` on Gokul's Mac (h1 to h3 live files, p1 to p3 prompt alone).
