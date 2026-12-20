# stp-live bugs STP-1473, STP-1474, STP-1475: handoff

## Stop (D718)

The MCP thread stops here. Code is frozen at the head below; the only later commit is this handoff (docs only).

| Repo | Branch | Head |
|---|---|---|
| stp-mcp | `claude/stp-live-bugs` (off main 540cc42) | code `180064cd`, plus this handoff commit |
| sketch-thru-plan-sdk-js | `release/5.12` | `296dbd9` (round 4: contract 0.9.11.1; no tag, no PR) |

**Shippable** (to merge under its own ruling; no PR opened from here): `claude/stp-live-bugs` @ 180064cd.
- STP-1473: every object position in every generated tool input allows only objects; JSON text where an object
  goes is parsed and the result says so; non-JSON or wrong-kind text is `isError` with the path, nothing sent;
  an engine refusal passes its reason through or says none was given; no answer is a timeout `isError`.
- STP-1474: 25 concurrent calls and 3 dropped connections (re-Register, re-join) green on the stub engine.
- STP-1475: no stp-mcp change; the tools were already exposed, and 5.11.1+ engines dispatch them (item 1).
- Contract re-pin tooling (`scripts/update-contract.mjs`): the D714 ref rule below, in every mode.
- VERIFIED at 180064cd: `npm run build` exit 0; full vitest 24 files 2338/2338, no snapshot change; recall@5
  73/73 (floor 0.98); tool choice 36/36 (floor 1); `git diff --stat main -- packages/knowledge` = only
  `test/server.test.ts` (version literal). Clone mode and `--check-reachable` green (below). GitHub mode is
  UNCHECKED here (commits API 403 without tokens, exit 2); green in CI is INFERRED.

## STP-1879: fixed on claude/STP-1879 (GitHub mode only; the text below is the original report)

- **N-T.** Real GitHub answers **404** for a ref it does not have; the test fakes answer **422**. The script maps
  422 → `INVALID` and 404 → `UNCHECKED` (a 404 can also mean no repo or no access), so on real GitHub a
  missing `--ref` or track reports UNCHECKED, exit 2, not INVALID, exit 1. Clone mode reports INVALID correctly.
  Fix: tell missing-ref from missing-repo (e.g. probe the repo first), and make the fakes answer 404.
- **N-A.** GitHub mode resolves a name through `commits?sha=`, which cannot see a branch/tag clash, so a name
  that is both is not refused there, and a tag is accepted as a track. Clone mode refuses both. Fix: resolve
  through `git/ref/heads/<n>` and `git/ref/tags/<n>` explicitly; a track must be a head.
- Workaround (no longer needed): re-pin and check from a clone (`--from-git`).

## The ref rule (D714)

One resolver picks the sdk-js ref for every mode (`--check`, a re-pin, both with or without `--from-git`, and
`--check-reachable`): (1) `--ref`; (2) the pin's `track` (`--track` stands in for it; only a re-pin writes it);
(3) otherwise **refuse**. Never HEAD, never main. pin.json that is not a JSON object is `INVALID`; absent means
no track. Unknown, repeated or empty arguments are `REFUSED`. Each file is read at its own last commit below
the resolved commit (G5; `schemaRef`), `--check` compares every pin record field, and every git and HTTP call
has a timeout (`--timeout <s>`, `GIT_NO_LAZY_FETCH=1`).

One validator, `refName()`, judges `--ref`, `--track` and the pin's track alike before anything is read. A
track is a branch name; `--ref` is a branch, a tag or a full 40-hex lowercase SHA. Refused: `@`, `@{…}`, any
component `HEAD` or `*_HEAD` (so `origin/HEAD`), `refs/`, `heads/`, `tags/`, `remotes/` prefixes,
abbreviated or upper-case SHAs, a 40-hex track. In a clone, lookup is explicit, never git DWIM (`refs/heads`,
`refs/remotes/origin`, `refs/tags`, `refs/remotes/<n>`, the object); a branch/tag clash or a SHA that is also a
ref name is `REFUSED`; a missing name is `INVALID`, exit 1 (GitHub mode: see STP-1879). Verdicts are thrown
(`Stop`), never `process.exit`, so the reachability temp dir is removed in `finally` on every path (N-L). The
reachability fetch uses `--update-shallow`; a shallow remote is `UNCHECKED`, exit 2 (N-S). F1, N-L, N-S closed
(r5 confirm).

**Checks** (VERIFIED with `npm run build && npx vitest run <file>`; red = f3c8d97's script copied in, `cmp`
restored): `ref-names.test.ts` (new; 26 name forms × 5 modes × --ref/--track/pin track, each asserting the
one-line verdict, exit, pin dir unchanged, temp dir empty) 326 red → 375/375; `drift-track.test.ts` 3 red →
39/39; `pin-reachable.test.ts` 1 red → 27/27; `ref-matrix` 136 and `object-types` 1416 unchanged, green.
Live: `--check-reachable` exit 0, all three pins "including the tracked branch release/5.12"; `--check
--from-git <sdk-js clone>` with `--ref origin/release/5.12` and with no `--ref` both exit 0 "up to date …
(296dbd907e18)"; `--ref HEAD`, `origin/HEAD`, `@`, `FETCH_HEAD`, `refs/heads/main`, `296d` and `--track
HEAD`/`origin/HEAD`/40-hex all REFUSED, exit 1. No `gh auth token` and no sdk-js API probe (both denied by the
classifier; not retried), so all GitHub endpoint behaviour above is INFERRED except the 404 reported in review.

## Upstream follow-up (U1, sdk-js, non-blocking)

The sdk-js object-type guard skips the `unevaluated*` keywords: an `unevaluatedProperties`-only node passes
(none in the contract today). stp-mcp's walker already covers it. Fix in sdk-js under its own ruling.

## Owed to the box: live claims, not tried (no engine reachable here)

1. STP-1475: GetAllObjects and GetPoidObject answer on a 5.11.1+ image (INFERRED from source).
2. DeleteSymbol of a poid that was never announced: its refusal or no-op on a real engine.
3. SendSimulatedSpeechRecognition raises SpeechParsed on 5.12 (INFERRED: it is wired to the event).
4. 5.11.1+ names the reason on an unreadable request (INFERRED: `WireErrors.UnreadableMessage` in source).
5. One JSON-text object argument through stp-mcp to a live engine, same outcome as the parsed object.

## Open decisions (recommendation first)

1. JSON text where an object goes: **parse it and say so** (done), or refuse it (one line in `args.ts`).
2. uuid header: **ask STP to downgrade the missing-uuid warning**; a browser client cannot send it.
3. Forward-port the fix to sdk-js main (0.9.15 there): **yes, separately**, under its own ruling.
4. d845d85 GetScenarioContent fallback: **do not port it** (5.11.1+ dispatch the reads; INFERRED).

## Jira

STP-1473 In Review, Done after item 5. STP-1474 resolve (E, F verified client side). STP-1475 close once the
deployed image is 5.11.1+ and item 1 passes. STP-1879 fixed on claude/STP-1879 (N-T, N-A above; see its section).

## Earlier rounds, kept

- Round 1 findings: 16 of 26 contract component schemas lacked `"type": "object"` (VERIFIED, node walk);
  5.11.1 and release/5.12 answer an unreadable request with a reason and dispatch GetAllObjects, GetPoidObject
  and five more reads (VERIFIED, `git grep -c`); no client sends a `uuid` header (impact INFERRED none).
- Round 4 (Q489 A): sdk-js release/5.12 fast-forwarded 48673ae..296dbd9 (no force, no tag, no PR); contract
  0.9.11.1 (rules schema allows a fourth version part); pin.json tracks release/5.12. sdk-js suite 559/559,
  `check-openrpc.js` OK, `sample-parity.mjs --check` up to date.
- Round 5: one resolver for every mode, G5 `schemaRef`, r4 nits N3–N6/G4/R12, guard survivors; red at fc59404.

**Trailer.** Only the `Claude-Session:` trailer; the default `Co-Authored-By` line names a model and was dropped.
