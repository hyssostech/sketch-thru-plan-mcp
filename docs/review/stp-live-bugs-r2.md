# Cold review r2: stp-live bugs (STP-1473 / 1474 / 1475)

**Verdict: NOT DONE.** The round-2 code is correct, and every number the builder claimed reproduced except one sdk-js
count that is an install artifact (see "Counts"). Three things should be fixed before merge:

- The new reachability check never runs in CI while the drift check is red.
- The drift check cannot go green the way the hand-off expects.
- The pinned commit lives only on a feature branch.

Each of these takes a few lines to fix.

Heads reviewed:
- stp-mcp `claude/stp-live-bugs` @ bd0dda4, against r1's 0e71f6b and main 540cc42.
- sdk-js `claude/stp-live-bugs` @ eb995bb.

## What was asked, and what I measured

| Claim / ask | Result |
|---|---|
| The pin is eb995bb, and the content is the same | **Holds.** The contract and validations at eb995bb are byte-identical to bd0dda4's pinned copies (`cmp`). The validations schema is the same on sdk-js main, release/5.12 and eb995bb. |
| The snapshot diff is contractVersion only | **Holds.** The snapshot and contract diffs change only the version and ref lines. |
| `--check-reachable` works with an unreachable pin | **Holds.** See section 1. |
| pin-reachable.test.ts: 5 tests, red on the old script | **Holds.** It passes 5/5 on bd0dda4's script. With 0e71f6b's script swapped in, it fails 5/5. |
| 0.9.15 is unused elsewhere in sdk-js | **Holds.** See section 2. |
| The guards go red on each kind of missing type | **Holds for every real-content mutation.** There are two minor gaps and one disagreement between the repos; see section 3. |
| No hand-written tool list or schema | **Holds.** The only non-test source changes are a comment in `args.ts` and the empty-refusal hint string in `connection.ts`. Nothing added to `src/` since main is a method-name array or a schema literal. The one built schema (`args.ts`, allOf merge) is derived from the contract and was reviewed in r1. |
| The refusal hint names no engine version | **Holds.** wire-robustness now checks both `""` and `null` reasons on every read tool. It also checks that a refusal with a reason passes through unchanged. |

## Counts (all re-run here)

| Suite | Result |
|---|---|
| stp-mcp full, bd0dda4 | 20 files, **372/372** |
| My 12 review tests (carried unchanged) | **12/12**. The `[review]` lines match r1: 103 positions, 77 objects, 25 tools; 2088 live-fuzz cases, 57 reached the engine; 133 concurrent requests and 30 informs on the wire; 40/40 in-flight calls errored on drop. |
| search_docs recall@5 | **73/73** |
| tool choice | **36/36** |
| stp-mcp object-types | 28/28 |
| sdk-js full, eb995bb | **361/362**. The one failure is `plugin-sdk-contract` ("every plugin still type-checks"), the same install artifact r1 saw at base 48673ae: I installed with `npm ci --workspaces=false`, so plugins cannot resolve `sketch-thru-plan-sdk`. The builder's 362/362 is plausible with a full workspace install. |
| sdk-js object-types guard | 23/23 |

## 1. Reachability check

I ran `node scripts/update-contract.mjs --check-reachable` against the real sdk-js remote:

| Pins | Exit | Output |
|---|---|---|
| committed (eb995bb ×2) | 0 | on 1 ref, `claude/stp-live-bugs` |
| contract acfc738 + rules eb995bb | 0 | acfc738 is now reachable, because it is eb995bb's parent and was pushed with it. The r1 finding would therefore not fire today, which is correct. |
| rules = a random 40-hex SHA | 1 | `UNREACHABLE: the pinned validation rules commit deadbeefaaaa ...` |
| ref = `--upload-pack=...` (option injection) | 1 | treated as a name and reported unreachable; nothing ran |
| ref = `main` (a branch name, not a SHA) | 1 | "unreachable". The message is misleading but harmless, because pins are SHAs. |
| pin file with no `ref` | 1 | **TypeError crash** (`p.ref.slice`) instead of a reason. Nit: it is still red, but this breaks the refuse-or-explain rule. |
| remote that cannot be read | 2 | `UNCHECKED: could not fetch ...` |

**Finding R2-1 (fix before merge): the CI step never runs while drift is red.**
- In `.github/workflows/contract-drift.yml` the new step comes after `--check` in the same job, with no `if: always()`.
- A failed step skips the steps after it. While `--check` reports drift (section 4), the reachability step is therefore skipped on every scheduled and PR run.
- Fix: move it before `--check`, give it `if: always()`, or put it in its own job.
- One mitigation exists: the live case in `pin-reachable.test.ts` runs the same check against GitHub in the normal test job. It runs at collection time, and is skipped with the reason when offline. So an unreachable pin would still go red there.

## 2. Is 0.9.15 used anywhere else in sdk-js?

I read `info.version` of the contract on every remote branch and tag of sdk-js after a full fetch, and ran `git log --all -S'"0.9.1x"'`.

- **0.9.15:** one branch, `claude/stp-live-bugs`, from one commit, eb995bb. Unique.
- **0.9.13:** `claude/STP-1658-contract` and `claude/STP-1724-speech-refused`, plus one more commit on no current ref (1a335c3). Taken, as claimed.
- **0.9.14:** `claude/naming-p3-i4c-wording`. Taken, as claimed.
- **Context the hand-off leaves out:**
  - sdk-js **main is 0.9.12**. It added the naming methods (GetNaming / PublishNaming / NamingChanged).
  - eb995bb is built on **release/5.12** (tip 48673ae, 0.9.11). It does not contain main's 0.9.12 content.
  - So the version numbers do not run in order: 0.9.15 is "newer" than 0.9.12 but lacks it.

## 3. Do the guards go red on each kind of missing type?

**Method.** I mutated the real pinned contract, not a synthetic plant, and ran each repo's guard against it. My script mutates in place and then restores; the working tree is clean afterwards. In the table, "red" means at least one guard test failed.

| Mutation | stp-mcp object-types (28) | sdk-js guard (23) |
|---|---|---|
| inline object in a tool param (method 46 param 4): type removed / set to "string" | red / red | red / red |
| component `LatLon` (used by tools): type removed / "array" / ["string","null"] | red ×3 | red ×3 |
| component `LatLon`: type ["object","null"] | **red** | **green** |
| untyped object added inside a component's properties | red | red |
| method 32 result `items`: type removed / "string" | red / red | red / red |
| untyped object in an event param, inside `items` / inside `anyOf` | red / red | red / red |
| untyped object in a tool param, inside `items` / `anyOf` / `allOf` / 3 levels deep | red ×4 | red ×4 |
| untyped object in a param of an undispatched method | green (by design: not a tool) | red |
| `{required:[...]}` or `{additionalProperties:{...}}` with no `properties` and no type | **green** | **green** |
| `{$ref: LatLon, properties:{...}}` with no type | green (skipped; the `$ref` target is object-typed, so a string is still refused) | red |

Findings:

- **R2-2: the two guards disagree on `["object","null"]` (raise before merge).**
  - sdk-js accepts a type list that holds "object", and has a test that says so. stp-mcp refuses it.
  - stp-mcp's stance is the right one for it, because `args.ts` does not walk type lists (my `unwalked` guard agrees).
  - The result: an sdk-js change can be green there and then turn stp-mcp red at the next re-pin.
  - That is the guard doing its job, but it should be written down in one of the two places. The hand-off says both "require type object", and only stp-mcp does.
- **R2-3 (nit, for later).**
  - Neither guard catches an object-only keyword (`required`, `additionalProperties`, `minProperties`, `patternProperties`) on a node with no `properties` and no type. Such a node also accepts a string.
  - There are none in the contract today. My walk found only an OpenRPC param descriptor's `required: true`, which is not a schema.
- Every real contract region is covered by at least one guard, and every one of the 15 real-content mutations is red in both repos, except the type-list case noted above.

## 4. The drift job's standing red: handle it before merge? **Yes.**

I could not run `--check` here: api.github.com returns 401 through this container's proxy, with or without a token. I reproduced what it compares with git against a full sdk-js clone:

| pinned file | vs sdk-js main | vs release/5.12 | vs eb995bb |
|---|---|---|---|
| bd0dda4 contract / rules | DRIFT / DRIFT | DRIFT / DRIFT | same / same |
| stp-mcp **main** (540cc42) contract / rules | DRIFT / DRIFT | same / same | DRIFT / DRIFT |
| validations schema (both) | same | same | same |

- **The red is not new.** stp-mcp main already pins release/5.12's 0.9.11, while sdk-js main is 0.9.12, so the weekly job is red on main today.
- **"Red until sdk-js main reaches 0.9.15" will not happen as written.**
  - A trial merge of eb995bb into sdk-js main conflicts in both `sketch-thru-plan-api.json` and `sketch-thru-plan-validations.json`.
  - Whatever lands on main will be 0.9.12 plus these types. That is a different file from eb995bb, and its snapshot gains main's naming tools.
  - So the drift job stays red after this merges, and stays red after sdk-js merges too, until someone re-pins.
- **The pin lives only on `claude/stp-live-bugs`.** If that branch is deleted after a squash-merge, the pin becomes unreachable. The live test and the check would then go red, which is correct, but only then.
- **Recommendation** (the sdk-js push is the operator's call):
  1. Fast-forward sdk-js `release/5.12` to eb995bb (`git merge-base --is-ancestor` confirms it is a fast-forward). The pin then sits on a release ref, not a feature branch.
  2. Make the drift check compare against the branch the pin tracks: `--check --ref release/5.12` in the workflow, or a `track` field in pin.json that `--check` reads. It is then green now and red only on real drift. Merging into main (with 0.9.12) can be a separate, reviewed re-pin.
  3. Fix R2-1 so reachability runs regardless.

  A job that is always red teaches people to ignore it, and today it also hides the reachability step.

## Not re-checked this round

- The live engine claims (STP-1475, SpeechParsed, the GetScenarioContent fallback) are recorded as owed in a box batch, per the brief. My r1 notes on them stand.
