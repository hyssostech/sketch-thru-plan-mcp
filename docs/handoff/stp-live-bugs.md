# stp-live bugs STP-1473, STP-1474, STP-1475: plan

One branch, `claude/stp-live-bugs` off main 540cc42: STP-1473 and STP-1475 both touch the live server's call
path (`server.ts`, `write.ts`, `connection.ts`), so separate branches would conflict.

## Findings before code (round 1)

- STP-1473: 16 of 26 contract component schemas had `properties` but no `"type": "object"`, so a string
  passed (VERIFIED: node walk of the pinned contract). v5.11.1 and release/5.12 answer an unreadable request
  with `success:false` and a reason (VERIFIED: `git grep -c WireErrors.UnreadableMessage <ref>` = 2); the
  ticket's "Ignoring" log line is in neither, so that engine was older (INFERRED).
- STP-1474: no client sends a `uuid` header; the engine uses it only as an agent id and routes by Register's
  `sessionId` (VERIFIED by reading the bridge's JSON client; impact INFERRED to be none). The "concurrent access
  on read" text is in none of v5.11.1, release/5.12 or HEAD (VERIFIED: `git grep`, 0 matches).
- STP-1475: v5.11.1 and release/5.12 dispatch GetAllObjects, GetPoidObject and five more, and give a reason
  for an undispatched method (VERIFIED: `git grep -c`). No engine is reachable here (no Docker daemon).

## Ways a fix can be wrong, and the check for each class

| Class | Check (covers it wholesale) | Judge |
|---|---|---|
| A. An object-typed node lacks `type` | Walk every generated tool's `inputSchema` and `$defs`; every node with `properties` must allow only objects | the contract's own schemas |
| B. A non-JSON string where an object or array of objects goes | Every object or array-of-object position (top level, nested, array items), from the generated tools: refused with `isError`, the path named, and nothing for that method reaches the engine | a stub engine's received frames |
| C. JSON text of the expected kind | Same positions: the call with JSON text has the same outcome and puts the same params on the wire as the call with the parsed value, and it says that it parsed it | the same call with the object, on the stub |
| D. JSON text of the wrong kind (an array where an object goes, or the reverse) | Refused like B | the stub |
| E. Concurrent sends from N tool calls | 25 calls at once: every frame parses, cookies are unique, and each call gets its own answer | the stub |
| F. Reconnect | 3 dropped connections: each connect sends Register with the session id, then JoinScenarioSession | the stub |
| G. Refusal without a reason | An empty refusal says no reason was given and guesses no engine version (the server never learns it); a reason is passed on as given; a request never answered ends in a timeout `isError` | the stub |

A to D are generated from the contract, so a new object-typed param needs no test edit. A is fixed in the
contract (sdk-js); B to D by one schema-guided step in `args.ts`; G in the refusal text. E and F passed unfixed.

## Handoff (round 4, Q489 A)

**Landed by fast-forward.** sdk-js release/5.12 48673ae..296dbd9, no force (VERIFIED: `git merge-base
--is-ancestor origin/release/5.12 HEAD` true before; `git ls-remote` after: release/5.12 = 296dbd9, main
unchanged at 14585c4, no tag, no PR). The fix is acfc738, eb995bb, the round-3 tests, and 296dbd9 (version).

**Version 0.9.11.1, a patch of the 0.9.11 line.** The contract's `info.version` is a free string. The rules
schema's `contractVersion` pattern was `^\d+\.\d+\.\d+$`, and 0.9.12 to 0.9.14 are taken on main and other
branches, so it now allows an optional fourth part (backward compatible); the rules' own `version` stays
1.0.10. Existing tags (`sdk-v0.6.x`, `plugins-v…`) number packages, not contracts, so no tag form applies.
A new sdk-js test checks both versions against the patterns their schema declares (red first: 0.9.11.1
against the 3-part pattern; VERIFIED).

**Tracking release/5.12.** pin.json has `"track": "release/5.12"`. `--check` and a GitHub re-pin default
to it, `--ref` overrides, `--track` sets it, and a re-pin keeps it. The workflow step is unchanged
(`--check`), so CI compares with release/5.12. A source it cannot read is now `UNCHECKED` (exit 2,
reason, no stack), not exit 1 with a stack. `--check --from-git <clone> --ref <ref>` is allowed now.
`--check-reachable` accepts any branch and names the tracked one.

**Review items kept.** R2-1 step order, the no-ref refusal, type lists rejected in both repos, and
`required`/`additionalProperties` as object-only keywords: all still green (rows below).

**Checks.** VERIFIED with `npm run build && npx vitest run <file>` (sdk-js: `npx vitest run <file>`).

| Check | Tests | Red → green |
|---|---|---|
| contract-tools `drift-track.test.ts` (new; fake GitHub served locally) | 16 | 13 red (no track, asks main, stack traces, track dropped); `--check --from-git` red on the old script → 16/16 |
| contract-tools `pin-reachable.test.ts` | 24 | 3 new red (no tracked-branch note) → 24/24, live case included |
| contract-tools `drift-workflow.test.ts`, `object-types.test.ts` | 6, 220 | 6/6, 220/220 |
| stp-mcp full suite (22 files) | 605 | 605/605; snapshot diff: `contractVersion` only |
| sdk-js full suite (37 files); `check-openrpc.js`; `sample-parity.mjs --check` | 559 | 559/559; Validation OK; up to date |

Show it green (VERIFIED): `--check-reachable` exit 0, both pins "including the tracked branch
release/5.12"; `--check --from-git <sdk-js clone> --ref origin/release/5.12` exit 0 ("up to date"); the three
pinned files equal `raw.githubusercontent.com/…/release/5.12/…` byte for byte (`curl` + `cmp`). The GitHub
`--check` itself is UNCHECKED here: the commits API answers 403 (it printed `UNCHECKED`, exit 2). Green in CI
is INFERRED from the byte comparison. A run with a token from `gh auth token` was denied by the auto-mode
classifier; it was not retried or routed around.

search_docs recall@5 73/73 = 1.000 (floor 0.98); tool choice 36/36 (floor 1); both VERIFIED. `git diff --stat
main -- packages/knowledge` shows only `test/server.test.ts` (version literal); stp-docs pin untouched.

**Owed: live claims, not tried (supervisor ruling).** No engine is reachable here.
1. STP-1475: GetAllObjects and GetPoidObject answer on a 5.11.1+ image (INFERRED from source).
2. DeleteSymbol of a poid that was never announced: its refusal or no-op on a real engine.
3. SendSimulatedSpeechRecognition raises SpeechParsed on 5.12 (INFERRED: it is wired to the event).
4. 5.11.1+ names the reason on an unreadable request (INFERRED: `WireErrors.UnreadableMessage` in source).
5. One JSON-text object argument through stp-mcp to a live engine, same outcome as the parsed object.

**Open decisions (recommendation first).**
1. JSON text where an object goes: **parse it and say so** (done), or refuse it (a one-line change in `args.ts`).
2. uuid header: **ask STP to downgrade the missing-uuid warning**; a browser client cannot send it.
3. Forward-port the fix to sdk-js main (0.9.15 there): **yes, separately**, under its own ruling.
4. d845d85 GetScenarioContent fallback: **do not port it** (5.11.1+ dispatch the reads; INFERRED).

Jira: STP-1473 In Review now that it is on release/5.12, Done after item 5. STP-1474 resolve (E, F
verified client side). STP-1475 close once the deployed image is 5.11.1+ and item 1 passes.

**Trailer.** Commits carry only the `Claude-Session:` trailer. The default `Co-Authored-By` line names a model
and was dropped; the sdk-js commits' author is the generic "Claude" no-reply identity.
