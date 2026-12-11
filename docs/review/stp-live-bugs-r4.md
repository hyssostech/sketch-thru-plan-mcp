# Cold review r4: stp-live bugs, round 4 re-check (Q489 A)

**Verdict: NOT DONE.** Every number the builder claimed reproduced here. The fast-forward is strict, and the 4-part
version pattern is backward compatible. One defect and one pre-existing blind spot should be settled before merge;
each takes a few lines:

- **O2. A defect made by the round-4 track fix; needs an operator Q (Q470 A).**
  - `--from-git` re-pins from `HEAD`, whatever the track says.
  - When HEAD is on `main`, the re-pin writes main's contract (0.9.12, b8648ce) into a pin.json that says
    `"track": "release/5.12"`. It also prints `tracking release/5.12`.
  - CI's `--check` then goes red (DRIFT), so the damage is caught, but the script states something false.
- **G5. The schema is read at the wrong commit. Pre-existing (c241060, already on main).**
  - The validations schema is read at the last commit that touched the *rules* file, not the last commit that touched
    the schema.
  - Result: a schema-only change on the tracked branch passes `--check` as "up to date", and a re-pin keeps the old schema.
  - Round 4 makes this reachable: the pin now follows a live release branch.

Heads reviewed:
- stp-mcp `claude/stp-live-bugs` @ fc59404.
- sdk-js `release/5.12` @ 296dbd9 (from 48673ae).
- sdk-js `main` @ 14585c4, unchanged.

No live engine claim was run. Those stay owed to the box.

## Checks, all re-run here

| Check | Result |
|---|---|
| stp-mcp build | exit 0 |
| stp-mcp full suite @ fc59404 | **605/605**, 22 files |
| My `[review]` tests (byte-identical to r2) | pass. The numbers match r1/r2: 103 positions, 77 objects, 25 tools; 2088 live-fuzz cases; 11/11 destructive confirmations; 133 concurrent requests with 30 informs on the wire; 40/40 in-flight calls errored on drop, 0 answered |
| search_docs recall@5 | **73/73 = 1.000**; the floor is 0.98 |
| tool choice | **36/36** |
| sdk-js full suite @ 296dbd9 | **558/559**. The one failure is `plugin-sdk-contract`, the same install artifact as r1/r2 (`npm ci --workspaces=false`); it also fails at base. 559/559 is plausible with a full workspace install. |
| sdk-js `check-openrpc` | Validation OK, 70 refs, exit 0 |
| sdk-js parity | up to date, exit 0 |
| Pinned files against sdk-js 296dbd9 | byte-identical (`cmp`) |

## Fast-forward

**Strict fast-forward: holds.**
- 48673ae is an ancestor of 296dbd9: 4 commits, 0 merges.
- Of the sdk-js refs, only `release/5.12` and `claude/stp-live-bugs` moved. `main` is 14585c4, and no tag was added or
  moved.
- First-parent versions:
  - 48673ae: 0.9.11
  - acfc738: 0.9.11
  - eb995bb: 0.9.15
  - 708ecb7: 0.9.15
  - 296dbd9: **0.9.11.1**
- 0.9.15 survives only at those two intermediate commits. No ref tip carries it. The CHANGELOG entry explains the
  4th part: 0.9.12 to 0.9.14 are already taken elsewhere.

## Version pattern (4-part)

- **Backward compatible.** The new `contractVersion` pattern is a strict superset of the old one.
  - I ran 40 version strings from sdk-js history through both patterns.
  - None is newly rejected. The only newly accepted strings are 4-part ones.
- **Consumers.** Every consumer I found treats the string as opaque: equality and display only. That covers the
  stp-mcp pin script, the stp-mcp snapshot, and the sdk-js validators and tests. Nothing parses it, sorts it or
  compares it numerically.
  - The engine repo has 0 references to `contractVersion`.
  - The published npm package (0.6.17) ships only `dist`.
  - **Not checked:** the .NET SDK.
- **The new sdk-js test bites.** I mutated each of these into the version fields:
  - `0.9.11.1.2`
  - `v0.9.11`
  - `0.9`
  - `0.9.11.`
  - `1.0.0-rc1`
  - `"0.9.11 "`

  Each one fails "matches the version patterns its schema declares". `0.9.11.1` passes 14/14.

## Pin / track / ref matrix

**Method.** I ran a fake GitHub API and a raw host, backed by a local git repo, with `--api-base` / `--raw-base`. I
added a 403/500/refused mode, and drove the script with `--pin-dir` copies.

### `--check`

| Case | Result | |
|---|---|---|
| A: track release/5.12, unmoved | up to date, exit 0 | ok |
| B: track removed → falls back to main | DRIFT, exit 1 | ok |
| C: `--ref main` | DRIFT, exit 1 | ok |
| D1/D2: `--ref` full or short 296dbd9 | exit 0 | ok |
| D3: `--ref` a tag that has no rules file | UNCHECKED "no commit touches", exit 2 | ok |
| D4: `--ref 708ecb7` | DRIFT, exit 1 | ok |
| E: `--track main` | DRIFT | ok |
| E2: `--track` + `--ref` | `--ref` wins | ok |
| F: tracked branch missing | UNCHECKED, exit 2 | ok |
| F2: `--ref` missing | UNCHECKED, exit 2 | ok |
| K1–K5: API 403, API 500, connection refused, raw host refused, bad DNS | UNCHECKED, exit 2 | ok |
| K6: re-pin with API 403 | NOT PINNED, exit 2 | ok |
| G1: branch moved, README only | up to date | ok |
| G2: branch moved, api wording | DRIFT | ok |
| G3: branch moved, version bump in api and rules | DRIFT | ok |
| G4: branch moved, api version bump only | **stack trace**, exit 1 | nit, pre-existing |
| **G5: branch moved, schema-only change (pattern narrowed)** | **up to date, exit 0 (missed)** | **pre-existing; fix** |
| **G5b: re-pin after G5** | **keeps the OLD schema** | **same cause** |
| G6: branch moved, rules whitespace | DRIFT | ok |

### `--from-git`

| Case | Result | |
|---|---|---|
| O1: HEAD on main, `--check` | DRIFT. It compares HEAD, not the track, and does not say so | see O2 |
| **O2: HEAD on main, re-pin** | **writes main's 0.9.12 / b8648ce with `"track":"release/5.12"`, and prints "tracking release/5.12"** | **round-4 defect** |
| O3: then GitHub `--check` | DRIFT, exit 1, so CI catches it | |
| O4: HEAD on release/5.12, `--check` | exit 0 | ok |
| O5: `--ref origin/release/5.12` | exit 0 | ok |
| O6/O7: bad ref / not a repo | UNCHECKED, exit 2 | ok |

### Pin metadata and arguments

| Case | Result | |
|---|---|---|
| N1: pin.json/validations-pin.json `ref` changed to 708ecb7, files unchanged | `--check` up to date, exit 0 | pre-existing: provenance is never compared |
| N2: pin.json `version` "9.9.9" | up to date, exit 0 | same |
| N3/N4/N5: `track` is `""` or `42`, or pin.json is unparsable | silently falls back to `main` → DRIFT (red for the wrong reason) | nit, new this round ("refuse or explain") |
| N6: `--track` with no value | stack trace | nit |

### `--check-reachable` (on a complete local remote)

| Case | Result | |
|---|---|---|
| R1: unmoved | exit 0, "including the tracked branch release/5.12" | ok |
| R2: branch moved forward past the pin | exit 0, including tracked | ok |
| R3: track missing on the remote | exit 0, "not on the tracked branch release/9.9" | ok (F makes `--check` UNCHECKED) |
| R4: no track | exit 0, "e.g. release/5.12" | ok |
| R5: `--track main` | exit 0, "not on the tracked branch main" | ok |
| R6: diverged (force-moved), pin kept on another branch | exit 0, "not on the tracked branch" | by design; `--check` is the content gate |
| R7: diverged, pin on no ref | UNREACHABLE, exit 1 | ok |
| R8: diverged, pin on a tag only | exit 0, "e.g. v-pin" | ok |
| R9: pin ref = an older reachable commit | exit 0 | same provenance gap as N1 |
| R10: short pin ref | INVALID, exit 1 | ok |
| R11: unreadable remote | UNCHECKED, exit 2 | ok |
| R11b: remote with no refs | UNREACHABLE, exit 1 | ok |
| R12: `--track` with no value | stack trace | nit (N6) |
| R13: track `""` | exit 0, treated as no track | nit (N3) |

In the workflow, the `--check` step runs under `if: !cancelled()`, so it still runs after a red reachability step. An
exit 2 fails its step, so UNCHECKED is visible.

**Harness note.** My first reachability runs used a remote derived from a *shallow* clone, and they were invalid.
- The `--filter=tree:0` fetch then lazily fetched the missing history from that incomplete remote.
- The fetches recursed: about 12,000 `git fetch`/`upload-pack` processes and about 14 GB of memory before I killed
  them.
- This cannot happen against GitHub, whose history is complete.
- **Nit:** the reachability fetch and walk run with no timeout. A broken or mirror remote hangs the job until the
  Actions limit is reached.

## Guards (missing object type), 36 mutations

| Guard | Result | Survivors |
|---|---|---|
| sdk-js | no-op rewrite passes 219/219; **35/36 mutations go red** | an `unevaluatedProperties`-only node |
| stp-mcp `object-types.test.ts` | no-op rewrite passes 220/220 | `undispatched-param` (by design: the guard checks generated tools only); `unevaluatedProperties`-only; `if`/`then`; `prefixItems`; `$ref` with sibling `properties` |

- The stp-mcp walker descends only into properties, `$defs`, items, anyOf, oneOf, allOf, additionalProperties and
  not. It skips `$ref` nodes.
- sdk-js catches three of those four survivors upstream: `if`/`then`, `prefixItems`, and `$ref` + `properties`.
- An `unevaluatedProperties`-only node passes both guards. No such node exists in the contract today. Nit.

## Findings

| # | Severity | Finding | Suggested fix |
|---|---|---|---|
| O2 | **defect made by a fix**, minor (CI catches it) | A `--from-git` re-pin uses HEAD while it writes and announces the track, so pin.json can claim `release/5.12` while holding main's content. `--from-git --check` likewise compares HEAD silently. | When a track is set, default `--from-git` to `origin/<track>`, or refuse when HEAD is not the track and no `--ref` is given. Print the ref actually used. |
| G5 | pre-existing (main), fix before merge | The schema is read at the rules file's last commit, so a schema-only change is missed by `--check` and dropped by a re-pin. sdk-js history has 0 schema-only commits so far. | Read the schema through its own `lastCommit(RULES_SCHEMA.path)`. Add a G5-style test. |
| N3–N5 | nit, new this round | A bad or empty `track`, or an unparsable pin.json, silently becomes `main`. | Refuse with the reason (INVALID, exit 1), as `--check-reachable` does for `ref`. |
| N1/N2/R9 | pre-existing | pin.json `ref` and `version` are never checked against the source. | Compare the pinned ref and version with what the source resolves; or document that only content is checked. |
| G4/N6/R12 | nit | A version mismatch, or `--track`/`--ref` with no value, throws a stack trace. | Print a one-line refusal, then exit 1. |
| — | nit | The reachability fetch has no timeout. | Add a `timeout` to `execFileSync`. |
| — | nit | The `unevaluatedProperties`-only node passes both guards. stp-mcp also misses `if`/`then`, `prefixItems` and `$ref`+`properties` (sdk-js catches those). | Widen the stp-mcp walker, or refuse unknown keywords in an object position. |

The supervisor says the four round-3 fixes are kept. I did not re-verify each one separately; the 605, which include their tests, pass.
