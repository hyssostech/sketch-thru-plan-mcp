# Cold review r5: stp-live bugs, final MCP re-check (D714: one ref resolver)

- **Head:** stp-mcp `claude/stp-live-bugs` f3c8d97. sdk-js is untouched at `release/5.12` 296dbd9; `main` is 14585c4.
- **Verdict: NOT DONE on the D714 guarantee, because of F1 alone.** Every r4 class is closed, and all checks are green at the widened size. The one gap is that a *track* of `HEAD`, `@` or `origin/HEAD` gets past the rule "never HEAD or main". `--ref HEAD` is refused. The default path (`track: release/5.12`, no `--ref`) is correct in both git and GitHub mode.
- **Defects made by a fix:** F1 is a gap in this round's track validation. Per Q470 A, it goes to the operator through the supervisor.
- **Not claimed:** the live engine. All work here is local: a synthetic git remote, a fake GitHub server and mutations.

## Checks, all re-run here at f3c8d97

| Check | Result |
|---|---|
| Build | ok |
| Full suite | 23 files, **1961/1961** |
| ref-matrix | 136/136 |
| drift-track | 37/37 |
| pin-reachable | 27/27 |
| object-types | 1416/1416 |
| `search_docs` recall@5 | 73/73 (floor 0.98) |
| Tool choice | 36/36 (floor 1) |
| Reviewer's own `[review]` live tests (inside the suite) | 11 destructive confirmations; 133 requests and 30 informs concurrent; a drop with 40 calls in flight, all 40 ending in errors, with 2 re-registers. All pass. |

## r4 classes: all closed

| r4 class | Now |
|---|---|
| O2: a `--from-git` re-pin used HEAD while it claimed the track | **Closed.** HEAD is on `main` and `track: release/5.12`, so the re-pin reads `release/5.12`. `--ref HEAD`, `@`, `HEAD~0`, `@{u}` and `main@{1}` are REFUSED, exit 1. With no track and no `--ref`, the result is REFUSED. The one remaining path is F1. |
| G5: the schema was read at the rules file's commit | **Closed.** A `schemaRef` of N or M gives DRIFT ("records schemaRef … has P"). A missing `schemaRef` gives DRIFT. A non-SHA `schemaRef` gives INVALID. An unreachable `schemaRef` gives UNREACHABLE. |
| N1/N2/R9: provenance never compared | **Closed.** Missing or wrong values of `ref`, `version`, `repo` and `path` each give DRIFT, naming the field. A short or uppercase `ref` gives DRIFT. R9: with the pin on an older reachable commit and `track: main`, reachability exits 0 and `--check` gives DRIFT. |
| N3–N5: a bad track or an unparsable pin fell back to `main` | **Closed.** A track of `null`, `""`, `5`, an array, `"-x"` or `" release/5.12"` gives INVALID, exit 1. A pin.json that is `[]`, `null`, `{` or empty gives INVALID. |
| G4/N6/R12: stack traces | **Closed.** An api version bump alone gives a one-line INVALID ("pin a ref where they agree"). `--track` or `--ref` with no value gives REFUSED. `--timeout 0` gives INVALID. |
| No timeouts | **Closed.** A GitHub server that never answers gives UNCHECKED, "timed out after 2 s" with `--timeout 2` (5 s with `--timeout 5`), exit 2. |
| Shallow-remote lazy-fetch storm | **Closed for the storm.** I ran it bounded with `--timeout 20`: it finished in 1–2 s, 0 git processes were left, and no recursion occurred. See N-S for the result it reports. |
| Guard gaps (unevaluatedProperties-only, if/then, prefixItems) | **Closed in stp-mcp.** See the guard section. |

## Widened ref matrix

I built a synthetic remote from the 296dbd9 `json-api` files:
- P is the base commit, with the real contents.
- N is a README-only commit on `release/5.12`.
- M is `main`, with the contract bumped to 0.9.12.
- Traps: a **tag** `release/5.12` → M, and a **branch** named `ac6302853d21` (M's 12-char prefix) → P. The bare remote's HEAD is `main`.

Each run uses `--pin-dir` on a copy of the pin. Results are condensed below.

### Symbolic refs

| Case | Result | Judgement |
|---|---|---|
| `--ref HEAD`, `@`, `HEAD~0`, `@{u}`, `main@{1}` | REFUSED, exit 1 | ok |
| **pin.json `track: "HEAD"` or `"@"`, `--check`** | reads the checkout's HEAD (M) and gives DRIFT against **main** | **F1** |
| **pin.json `track: "origin/HEAD"`, `--check`** | reads the remote default branch (main) | **F1** |
| **`--track HEAD` or `--track origin/HEAD`, re-pin** | exit 0; pins **main** (M, 0.9.12) and writes `"track":"HEAD"` or `"track":"origin/HEAD"` | **F1** |
| **GitHub mode (fake server), `track: "HEAD"`** | `commits?sha=HEAD` gives DRIFT against M. A re-pin with `--track HEAD` exits 0 and writes main with `"track":"HEAD"`. | **F1**. On real GitHub, `sha=HEAD` → the default branch is INFERRED. |
| `track: "HEAD"`, `--check-reachable` | exit 0, "HEAD is no branch, tag or commit of the remote" | does not catch F1 |
| A worktree detached at main, `track: "HEAD"` | DRIFT against main | F1 |
| `track: FETCH_HEAD`, `ORIG_HEAD` or `refs/heads/release/5.12` | UNCHECKED, exit 2 | nit (N-T): red, but labelled as unreadable rather than INVALID |
| `--ref origin/HEAD`, `refs/remotes/origin/HEAD`, `refs/heads/main` | accepted; reads main | nit: explicit, but `origin/HEAD` follows the remote default branch |
| `--ref FETCH_HEAD` | UNCHECKED, exit 2 | ok |

### Refs that look like SHAs, and tags

| Case | Result | Judgement |
|---|---|---|
| Full, 12-char and 4-char SHA of P | accepted, up to date | nit: a 4-char SHA can be ambiguous |
| `--ref ac6302853d21` (M's prefix, also a branch → P) | the branch wins and P is read, silently | nit (N-A): the output prints the 12-char SHA but reads P, which can mislead |
| Full 40-hex M | M | ok |
| `--ref release/5.12` and track `release/5.12`, with a tag of the same name → M | git mode reads the **branch** (N); `refs/tags/release/5.12` reads M | ok |
| The same in GitHub mode | resolution is GitHub's | not verified (the fake used git's tag-first order) |
| A track that is a 40-hex SHA | accepted as the "tracked branch" | nit |
| `--check-reachable --ref` with a tag or a SHA | exit 0, "including the ref …" | ok |

### Deleted or missing track (`release/5.10`)

| Case | Result |
|---|---|
| `--check`, git | UNCHECKED, exit 2 ("is no branch, tag or commit … fetch it first") |
| `--check`, GitHub | UNCHECKED, exit 2 (HTTP 404) |
| Re-pin | NOT PINNED, exit 2 |
| `--check-reachable` | **exit 0** with the note "no branch, tag or commit of the remote" |

Judgement (N-T): the workflow still goes red through the `--check` step, which is `if: !cancelled()`. But a deleted track is a pin error, so INVALID would be the honest label, and reachability passing it is weak.

### pin.json fields

| Case | Result | Judgement |
|---|---|---|
| Extra field in pin.json or validations-pin.json | `--check` is up to date; a re-pin drops the field | ok |
| Missing `version`, `ref`, `repo` or `path` | DRIFT, naming the field | ok |
| Wrong `repo` or `path` | DRIFT | ok |
| Missing `track` | REFUSED: "no ref to read … pass --ref, or re-pin with --track" | ok |
| `track` null, `""`, 5, array, `-x`, or with a leading space | INVALID, exit 1 | ok |
| pin.json `[]`, `null`, `{` or empty | INVALID, exit 1 | ok |
| validations-pin.json `ref` differs | DRIFT | ok |

### Worktrees, and local versus origin

| Case | Result | Judgement |
|---|---|---|
| Worktree on `release/5.12`, local = origin | up to date | ok |
| Detached worktree at main | reads `release/5.12` (the track), not HEAD | ok |
| Main clone while a worktree holds the branch | up to date | ok |
| Local `release/5.12` ahead of origin, from the worktree, the main clone or a detached sibling | REFUSED; names both SHAs and the `--ref` to use | ok |
| `--ref origin/release/5.12` from that worktree | up to date | ok |
| Uncommitted edit of the contract in the worktree | ignored (reads the committed tree) | ok |
| Local-only branch as the track (not on origin) | `--check` is up to date; `--check-reachable` exits 0 with "no branch … of the remote" | nit: low reach; CI reads GitHub |
| `--from-git` on a missing directory or a non-repo | UNCHECKED, exit 2 | ok |

### Remotes for `--check-reachable`

| Case | Result | Judgement |
|---|---|---|
| Complete remote | exit 0, "including the tracked branch" | ok |
| Empty remote | UNREACHABLE, exit 1 | ok |
| Missing remote | UNCHECKED, exit 2 | ok, but see N-L |
| **Shallow remote whose `release/5.12` tip is exactly 296dbd9** | **UNREACHABLE, exit 1, "push it"** | **N-S**: false red |

## Guards (missing object type), 47 mutations

**stp-mcp:**
- Every r4 survivor is now caught: an `unevaluatedProperties`-only node, `if`/`then`, `prefixItems`.
- New positions are caught too: `dependentSchemas`, `contains`, `contentSchema`, `unevaluatedItems`, `else`, `additionalItems`, integer-with-properties, and `$ref` to a non-object plus properties.
- Mutations that pass, correctly:
  - `undispatched-param`, by design;
  - `$ref` plus `properties` to an object component, and `oneOf`-`$ref` plus `required` (the 2020-12 semantics tested at lines 238–247);
  - a boolean `true` schema.
- An object component placed under an `x-` extension is flagged (1060 failures). That is a strict-side nit only.

**sdk-js @ 296dbd9:**
- Every new mutation is caught, except the boolean `true` schema (correct) and **the `unevaluatedProperties`-only node (passes, 219/219)**.
- sdk-js is stricter than stp-mcp on `oneOf`-`$ref` plus `required`.

### The upstream note

- It is **not a defect in sdk-js `release/5.12` that this landing depends on.**
- No pinned file has any `unevaluated*` keyword (0 occurrences).
- The stp-mcp guard catches the case at pin time.
- It is a gap in the sdk-js guard. Its reach: a future contract that adds such a node would pass sdk-js CI, then go red in stp-mcp's object-types test on the next re-pin. That fails loudly, not silently. Track it upstream; it does not block this landing.

## Findings, with reach (the supervisor decides what lands)

| ID | Class | Finding | Reach | Fix idea |
|---|---|---|---|---|
| **F1** | **gap in this round's fix; operator Q per Q470 A** | `branchName` uses `git check-ref-format refs/heads/<n>`. That accepts `HEAD`, `@`, `FETCH_HEAD`, `ORIG_HEAD` and `origin/HEAD`, so a symbolic name passes as the track. A track of `HEAD`, `@` or `origin/HEAD` reads main, in both git and GitHub mode. `--track HEAD` re-pins main and writes `"track":"HEAD"`. Reachability passes it. | Needs a hand-edited pin or `--track HEAD`; the default path is unaffected. But it gets around exactly the guarantee this round claims ("never HEAD or main"). | Apply the `--ref` HEAD/@ refusal to the track too. Deny `HEAD`, `@`, `*_HEAD`, `*/HEAD` and any `refs/` prefix, or require `check-ref-format --branch` plus that deny. Add ref-matrix rows. |
| N-S | nit; the shallow fix is INFERRED | A `--check-reachable` against a shallow remote reports UNREACHABLE ("push it"). That is a false red, even when the pinned SHA is the branch tip. The temp repo is not marked shallow, so `for-each-ref --contains` hits a missing parent. | Only a shallow `--remote` (for example a depth-1 CI checkout); the default github.com remote is complete. Red, not green. | Detect a shallow source and report UNCHECKED, or test `merge-base --is-ancestor` per ref and treat errors as unknown. |
| N-L | nit | When the fetch fails, `--check-reachable` calls `process.exit(2)` inside the `try`, so `finally` never runs and `/tmp/stp-pin-*` leaks: one directory per UNCHECKED run, and a partial pack after a timeout. | Local runs only; CI runners are ephemeral. | Set a flag and exit after `finally`, or `rmSync` before exiting. |
| N-T | nit | A deleted or missing track, `refs/heads/…`, `FETCH_HEAD` or `ORIG_HEAD` gives UNCHECKED (exit 2) rather than INVALID. `--check-reachable` exits 0 for a missing track. | CI still goes red through the `--check` step. | Report a track the source does not have as INVALID. Make reachability fail when the named track is absent. |
| N-A | nit | A short `--ref` that is also a branch name resolves to the branch, silently. 4-char SHAs are accepted. A 40-hex track is accepted as a "branch". `--ref origin/HEAD` follows the remote default branch. | Explicit operator input only. | Require at least 7 hex characters for a SHA, refuse a SHA-shaped track, and say "branch X" or "commit X" in the output. |
| N-X | nit, strict side | An object component under an `x-` extension is flagged by the object-types walker. | None today: the pin has 0 such nodes. | Skip `x-*` keys, or keep the strictness on purpose. |
| U1 | upstream, not blocking | The sdk-js guard passes an `unevaluatedProperties`-only node. | Caught in stp-mcp at re-pin. | Fix in sdk-js. |
