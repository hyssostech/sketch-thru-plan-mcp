# stp-live bugs STP-1473, STP-1474, STP-1475: plan

One branch, `claude/stp-live-bugs` off main 540cc42: STP-1473 and STP-1475 both touch the live server's call
path (`server.ts`, `write.ts`, `connection.ts`), so separate branches would conflict.

## Findings before code (round 1)

- STP-1473: 16 of 26 contract component schemas had `properties` but no `"type": "object"`, so a string
  passed (VERIFIED: node walk of the pinned contract). v5.11.1 and release/5.12 answer an unreadable request
  with `success:false` and a reason (VERIFIED: `git grep -c WireErrors.UnreadableMessage <ref>` = 2).
- STP-1474: no client sends a `uuid` header; the engine routes by Register's `sessionId` (VERIFIED by reading
  the bridge's JSON client; impact INFERRED to be none).
- STP-1475: v5.11.1 and release/5.12 dispatch GetAllObjects, GetPoidObject and five more (VERIFIED: `git grep
  -c`). No engine is reachable here (no Docker daemon).

## Ways a fix can be wrong, and the check for each class

| Class | Check (covers it wholesale) | Judge |
|---|---|---|
| A. An object-typed node lacks `type` | Every object-keyword node at every subschema position of every tool input and contract region allows only objects (or `$ref`s one) | the contract's own schemas |
| B. Non-JSON string where an object goes | Every object position from the generated tools: `isError`, path named, nothing sent | a stub engine's frames |
| C. JSON text of the expected kind | Same outcome and wire params as the parsed value, and it says it parsed | the same call on the stub |
| D. JSON text of the wrong kind | Refused like B | the stub |
| E. / F. Concurrent sends / reconnect | 25 calls at once; 3 dropped connections re-Register and re-join | the stub |
| G. Refusal without a reason | Says no reason was given; a reason passes through; no answer ends in a timeout `isError` | the stub |

## The ref rule (D714), stated before the code

One resolver picks the sdk-js ref for every mode (`--check`, a re-pin, both with or without `--from-git`, and
`--check-reachable`): (1) `--ref`; (2) the pin's `track` (`--track` stands in for it; only a re-pin writes it);
(3) otherwise **refuse**. Never HEAD, never main. pin.json that is not a JSON object is `INVALID`; absent means
no track. Unknown, repeated or empty arguments are `REFUSED`. Each file is read at its own last commit below
the resolved commit (G5; `schemaRef`), `--check` compares every pin record field, and every git and HTTP call
has a timeout (`--timeout <s>`, `GIT_NO_LAZY_FETCH=1`).

**Round 6 (F1, closed by construction).** One validator, `refName()`, judges `--ref`, `--track` and the pin's
track alike, before anything is read. A track is a branch name; `--ref` is a branch, a tag or a full 40-hex
lowercase SHA. Refused: `@`, `@{…}`, any path component `HEAD` or `*_HEAD` (so `origin/HEAD`), `refs/`,
`heads/`, `tags/`, `remotes/` prefixes, abbreviated (4+ hex) or upper-case SHAs, and a 40-hex track. Lookup is
explicit, never git DWIM: `refs/heads` and `refs/remotes/origin` for a branch, `refs/tags` for a tag,
`refs/remotes/<n>` for a remote-tracking branch, the object for a SHA. A name that is both a branch and a tag,
or a SHA that is also a ref name, is `REFUSED` (closes N-A); a missing name is `INVALID`, exit 1 (N-T, in every
mode, reachability included). The report names what was read: the tracked branch, the branch, the tag, the
commit, the remote-tracking branch, or on GitHub "the ref". Verdicts are thrown (`Stop`), never
`process.exit`, so the reachability temp dir is removed in `finally` on every path (N-L). The reachability
fetch uses `--update-shallow`, and a shallow remote is `UNCHECKED`, exit 2, not UNREACHABLE (N-S).

## Handoff (round 6, D714)

**Checks.** VERIFIED with `npm run build && npx vitest run <file>`; red = the same tests with f3c8d97's
script copied in (`cmp` restored).

| Check | Tests | Red at f3c8d97 → green |
|---|---|---|
| `ref-names.test.ts` (new): 26 name forms (HEAD, @, head, FETCH/ORIG/MERGE_HEAD, origin/HEAD, HEAD~0, HEAD^, @{u}, @{-1}, main@{1}, refs/…, heads/…, tags/…, remotes/…, 4/12-char, upper-case and branch-named SHA prefixes, 40-hex track, SHA = branch name, branch = tag, -main, missing) × 5 modes × --ref/--track/pin track; each asserts one-line verdict, exit, pin dir unchanged, temp dir empty; plus positive forms, shallow remote, fetch failure, missing track | 375 | 326 red → 375/375 |
| `drift-track.test.ts` (+ missing ref on GitHub, missing `--ref` in a clone now INVALID) | 39 | 3 red → 39/39 |
| `pin-reachable.test.ts` (missing track now INVALID; "not on the branch") | 27 | 1 red → 27/27 |
| `ref-matrix.test.ts`, `object-types.test.ts` (round 5) | 136, 1416 | unchanged, green |
| stp-mcp full suite (24 files) | 2338 | 2338/2338; no snapshot change |

Show it green (VERIFIED, exit codes printed): `--check-reachable` exit 0, all three pins "including the tracked
branch release/5.12"; `--check --from-git <sdk-js clone>` with `--ref origin/release/5.12` and with no `--ref`
both exit 0 "up to date … (296dbd907e18)"; `--ref HEAD`, `origin/HEAD`, `@`, `FETCH_HEAD`, `refs/heads/main`,
`296d` and `--track HEAD`/`origin/HEAD`/40-hex all REFUSED, exit 1. The GitHub `--check` is UNCHECKED here
(commits API 403, exit 2; run without the env tokens); green in CI is INFERRED. No `gh auth token` and no sdk-js
API probe (both denied by the classifier; not retried). recall@5 73/73 (floor 0.98); tool choice 36/36
(floor 1). `git diff --stat main -- packages/knowledge`: only `test/server.test.ts` (version literal).

INFERRED: on GitHub the commits API resolves the name, answering 422 for no commit (→ INVALID) and 404 for no
repo (→ UNCHECKED); a branch/tag clash there cannot be seen, so check from a clone for that (README says so).

**Upstream follow-up (U1, non-blocking).** The sdk-js object-type guard skips the `unevaluated*` keywords (an
`unevaluatedProperties`-only node passes; none in the contract today); stp-mcp's walker covers it.

## Earlier rounds, kept

- Round 5: one resolver for every mode, G5 `schemaRef`, r4 nits N3–N6/G4/R12, guard survivors; red at fc59404.
- Round 4 (Q489 A): sdk-js release/5.12 fast-forwarded 48673ae..296dbd9 (no force, no tag, no PR); contract
  0.9.11.1, a patch of the 0.9.11 line (rules schema's `contractVersion` pattern allows a fourth part); pin.json
  tracks release/5.12. sdk-js suite 559/559, `check-openrpc.js` OK, `sample-parity.mjs --check` up to date.
  R2-1 step order and the round-2 object keywords stay green.

**Owed: live claims, not tried (supervisor ruling).** No engine is reachable here.
1. STP-1475: GetAllObjects and GetPoidObject answer on a 5.11.1+ image (INFERRED from source).
2. DeleteSymbol of a poid that was never announced: its refusal or no-op on a real engine.
3. SendSimulatedSpeechRecognition raises SpeechParsed on 5.12 (INFERRED: it is wired to the event).
4. 5.11.1+ names the reason on an unreadable request (INFERRED: `WireErrors.UnreadableMessage` in source).
5. One JSON-text object argument through stp-mcp to a live engine, same outcome as the parsed object.

**Open decisions (recommendation first).**
1. JSON text where an object goes: **parse it and say so** (done), or refuse it (one line in `args.ts`).
2. uuid header: **ask STP to downgrade the missing-uuid warning**; a browser client cannot send it.
3. Forward-port the fix to sdk-js main (0.9.15 there): **yes, separately**, under its own ruling.
4. d845d85 GetScenarioContent fallback: **do not port it** (5.11.1+ dispatch the reads; INFERRED).

Jira: STP-1473 In Review, Done after item 5. STP-1474 resolve (E, F verified client side). STP-1475 close once
the deployed image is 5.11.1+ and item 1 passes.

**Trailer.** Only the `Claude-Session:` trailer; the default `Co-Authored-By` line names a model and was dropped.
