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

## The ref rule (round 5, D714), stated before the code

One resolver picks the sdk-js ref for every mode: `--check`, a re-pin, both with or without `--from-git`, and
`--check-reachable`. Its order is (1) `--ref`; (2) the pin's `track` (`--track` stands in for it, and only a
re-pin writes it); (3) otherwise **refuse**. It never uses HEAD and never falls back to main.
- pin.json that exists but is not a JSON object is refused (`INVALID`, exit 1), as is a `track` that is
  present but empty, not a string, or not a valid branch name. pin.json that is absent just means no track.
- No `--ref` and no track: `REFUSED`, exit 1. A flag with no or a repeated value, an unknown argument, or a
  `--ref` that names the checkout (`HEAD`, `@`, `x@{1}`): `REFUSED`, exit 1.
- The name becomes one commit first (GitHub API, or `git rev-parse` in the clone); every file is read at its
  own last commit below it, and the name and commit are printed. In a clone, a local branch that differs from
  `origin/<name>` is refused; pass `--ref` with the one you mean.
- The schema is read at its own last commit (G5) and recorded as `schemaRef`. `--check` also compares every
  pin record field (repo, paths, refs, versions) with the source (N1/N2/R9): `DRIFT: … records no schemaRef`.
- A version mismatch is `INVALID`, exit 1, no stack (G4). Every git and HTTP call has a timeout (default
  120 s, `--timeout <s>`), git runs with `GIT_NO_LAZY_FETCH=1`; a timeout is `UNCHECKED`, exit 2.

## Handoff (round 5, D714)

**Done.** `scripts/update-contract.mjs` has the one resolver above. G5 fixed; `validations-pin.json` re-pinned
from the clone and gains only `"schemaRef": "296dbd9…"` (the three pinned files are unchanged). r4 nits fixed:
N3–N5, G4/N6/R12, the reachability timeout, and the guard survivors (`unevaluatedProperties`-only node,
`dependentSchemas`, `if`/`then`/`else`, `prefixItems`, `contains`, `contentSchema` and every other subschema
position, `$ref` beside object keywords). Contract-pin messages now share one form, "the contract pin (file)".
Still out of scope by design: `undispatched-param` (no tool exists for it). Upstream note: the sdk-js guard
still passes an `unevaluatedProperties`-only node (none exists in the contract today); not changed here.
README "Re-pinning the contract" and the drift workflow comment restate the rule.

**Checks.** VERIFIED with `npm run build && npx vitest run <file>`. Red = the new tests against fc59404's
script (copied in, `cmp` restored) or, for the guard, the fc59404 walker and predicates swapped in.

| Check | Tests | Red at fc59404 → green |
|---|---|---|
| `ref-matrix.test.ts` (new): 4 modes × ref given or not × track valid/empty/bad/missing × pin parsable or not × local HEAD on main/track/detached/elsewhere, plus a diverged clone | 136 | 130 red (O2 among them: from-git re-pin on main read HEAD's contract) → 136/136 |
| `drift-track.test.ts` (refusals, records, G5, timeouts, arguments, version mismatch) | 37 | 29 red → 37/37 |
| `pin-reachable.test.ts` (schema pin, no-ref refusal, fetch timeout; live case ran) | 27 | 3 red → 27/27 |
| `object-types.test.ts` (12 shapes × 23 positions × 4 regions, bad types, `$ref` cases) | 1416 | 486 red → 1416/1416 |
| stp-mcp full suite (23 files) | 1961 | 1961/1961; no snapshot change |

Show it green (VERIFIED, exit codes printed): `--check-reachable` exit 0, all three pins "including the tracked
branch release/5.12"; `--check --from-git <sdk-js clone>` with `--ref origin/release/5.12` and with no `--ref`
(resolves the track) both exit 0 "up to date … (296dbd907e18)". The GitHub `--check` is UNCHECKED here (commits
API 403, exit 2); green in CI is INFERRED. No token from `gh auth token` was used (the classifier denied it in
round 4; not retried). search_docs recall@5 73/73 (floor 0.98); tool choice 36/36 (floor 1). `git diff --stat
main -- packages/knowledge` shows only `test/server.test.ts` (version literal); stp-docs pin and eval untouched.

INFERRED, not reproduced: r4's shallow remote that spawned ~12,000 git processes (a `--depth 1` bare remote
ends in <0.1 s with both scripts here); `GIT_NO_LAZY_FETCH=1`, `--filter=tree:0` and the timeout bound it.

## Earlier rounds, kept

- Round 4 (Q489 A): sdk-js release/5.12 fast-forwarded 48673ae..296dbd9 (no force, no tag, no PR); contract
  0.9.11.1, a patch of the 0.9.11 line (rules schema's `contractVersion` pattern allows a fourth part); pin.json
  tracks release/5.12. sdk-js suite 559/559, `check-openrpc.js` OK, `sample-parity.mjs --check` up to date.
  R2-1 step order and the round-2 object keywords stay green in the suites above.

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
