# stp-live-bugs r5-confirm: F1 and N-* at 180064c

Reviewed head: `claude/stp-live-bugs` @ 180064cd93b525f6fcada0c76875594a5c099964.
Scope, as agreed: F1, N-A, N-T, N-L and N-S only. No live-engine claims were made; those still belong to the box.

## Verdict: NOT CONFIRMED

F1, N-L and N-S are closed. N-A and N-T hold in the git and reach modes, but not in GitHub mode, which is the `--check` step of `contract-drift.yml` (details under Open).

## What was run

- **Full suite:** build ok; **2338/2338** across 24 files. That includes ref-names 375/375, ref-matrix 136, drift-track 39 and pin-reachable 27. Search-eval and tool-choice-eval are green. The tree stayed clean.
- **r5 special-form matrix.** 25 forms × 8 slots:
  - 3 modes: git, GitHub (a local fake that answers like github.com) and reach;
  - 3 inputs: `--ref`, pin track and `--track` re-pin.
- **Widened matrix.** About 65 forms × the same slots, plus pin-only values and branch/remote collision fixtures:
  - **Unicode lookalikes:** U+2215, Cyrillic `е`, full-width solidus, ZWJ, NBSP, RLO.
  - **Path shapes:** trailing `/` or `.`, `.lock`, `..`, `//`, a leading `/` or `.`.
  - **Reflog forms:** `@`, `a@{0}`, `@{-1}`, `@{u}`, `main@{upstream}`.
  - **Forbidden characters:** \x01, \x7f, TAB, SP, `~ ^ : ? * [ \`.
  - **Case variants:** of `HEAD` and of `refs/`, `heads/`, `tags/`, `remotes/`.
  - **Hex lookalikes:** abbreviated or uppercase SHAs, `2024`, `cafe`.
  - **Pin-only values:** NUL, an array, null, a number, `{}`, true.
  - **Collisions:** a local branch with the same name as a remote, a branch with the same name as a remote-tracking branch, `origin/<branch>` as a real branch, and a branch with the same name as a tag.
- **Temp directories and processes:** `/tmp/stp-pin-*` went 0 → 0 across both matrices, and no git processes were left behind.

## Closed

- **F1.** Every symbolic or guessed form is REFUSED with exit 1 in all 8 slots. That covers:
  - HEAD in any case or position;
  - `*_HEAD`;
  - `@`, `@{…}` and `~` or `^` suffixes;
  - qualified `refs/…`, `heads/…`, `tags/…` and `remotes/…` paths in any case;
  - abbreviated or uppercase SHAs.

  A full 40-hex SHA works as `--ref` and is refused as a track. Hex-only words such as `cafe` and `2024` are also refused; that is over-refusal, but on the safe side.
- **N-L.** Verdicts unwind through `finally`, which leaves no stray temp directories or processes. A missing remote gives UNCHECKED, exit 2.
- **N-S.** A shallow source gives UNCHECKED, exit 2, "is a shallow repository". It no longer gives a false UNREACHABLE.
- **N-T, git and reach modes.** A missing name, a unicode lookalike, `release/5.12@`, `refs`, `dead/beef` or `5.12` each gives INVALID, exit 1, with the re-pin hint. Every bad pin value (NUL, array, null, number, `{}`, true) gives INVALID in all three modes.
- **N-A, git and reach modes.** The lookup is exact, with no git name-guessing:
  - A name that is both a branch and a tag (`release/5.12`) is REFUSED.
  - A local branch that differs from the remote-tracking branch of the same name (`upstream2/g4`, and a real branch `origin/release/5.12`) is REFUSED, "names more than one commit".
  - `origin` and `release`, which name both a remote and a branch, resolve to the branch exactly.
  - A SHA-prefix branch name is refused.

## Open

1. **N-T in GitHub mode.** `resolve()` (scripts/update-contract.mjs:343-345) treats only HTTP 422 as "no such name".
   - **Real GitHub:** I checked it on this repo with `gh api`. For an unknown name, list-commits (`commits?sha=<name>`) answers **404**. Only get-a-commit (`commits/<name>`) answers 422, and `branches/<name>` and `git/ref/heads/<name>` answer 404.
   - **Effect:** a deleted or renamed track, or any missing name, gives UNCHECKED or NOT PINNED, exit 2 ("could not read … HTTP 404"), instead of INVALID with the re-pin fix.
   - **The tests don't catch it:** the fakes encode the 422 (`drift-track.test.ts:71`, `ref-names.test.ts:109`), so they pass on a reply GitHub doesn't send.
   - **Reach:** this happens only if sdk-js deletes or renames the tracked branch. CI still goes red, and step 1 (reach mode) prints the correct INVALID in the same run, so this is a misleading message, not a silent pass.
2. **N-A in GitHub mode.** Nothing in GitHub mode refuses a name that is both a branch and a tag. GitHub's commits API picks one, and the code says so (line 333, "is not decided here"). That contradicts the header at line 16.
   - In the same mode, a tag is accepted as a track: `v-main` as a pin track gave DRIFT, and `--track v-main` pinned. In git and reach modes both give INVALID.
   - **Reach:** low. It needs a tag in sdk-js with the same name as the tracked branch, or a tag named as the track.
   - **Fix direction for both items:** look names up exactly with `git/ref/heads/<n>` and `git/ref/tags/<n>`, where a 404 means "not that kind". Then make the fakes answer the way github.com does.

## Note (not a defect)

`--ref upstream2/g4` is refused because a local branch and a non-origin remote-tracking branch both have that name. A track with the same name is accepted, because a track reads only the local branch and `origin/<n>`. That is consistent with how a track is defined, and CI's fresh clone has no extra remotes.
