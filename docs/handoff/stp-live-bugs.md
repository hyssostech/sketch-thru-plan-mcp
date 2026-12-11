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

## Handoff (round 3, after reviews r1 and r2)

**Heads.** sdk-js `claude/stp-live-bugs` off 48673ae (release/5.12): acfc738, eb995bb (version 0.9.15, the
pin target), then a test-only round-3 commit; no PR. stp-mcp `claude/stp-live-bugs` stays pinned to eb995bb
(contract 0.9.15, rules 1.0.10), an ancestor of the sdk-js head, so still reachable. Engine: read only.

**Version and landing are the operator's call (Q489).** 0.9.15 is free on every ref (VERIFIED: `git grep`
over all branches and tags), but eb995bb is built on release/5.12 (0.9.11): it lacks main's 0.9.12-0.9.14
content, so publishing it as 0.9.15 would mislead SDK users. Not changed here: the version, the pin target.

**Pin reachability.** `node scripts/update-contract.mjs --check-reachable` exits 1 when a pinned commit is on
no sdk-js branch or tag, 2 when it cannot fetch, and 1 with an `INVALID:` reason when a pin file is missing,
not JSON, or has no full 40-character SHA (checked before any fetch; was a TypeError). VERIFIED: exit 0 on
the real pins. In `contract-drift.yml` it is now the first script step of the `check` job, with no `if:`;
`--check` follows with `if: !cancelled()`, so each reports. `--check` is UNCHECKED here (GitHub API 401);
it reports drift until sdk-js main carries the fix (VERIFIED with `cmp`: pins match eb995bb, not main).

**Review items fixed.**
- r1: the guards cover components, method params and results, and `x-stpEvents`; `args.ts` documents what it
  does not walk and the reviewer's test fails when a re-pin adds one; an empty refusal names no version.
- r2-1: reachability runs before drift; `drift-workflow.test.ts` fails if the step is removed, moved after
  `--check` or into another job, or given an `if:` or `continue-on-error`.
- r2 no-ref: refused with a reason (above), 16 cases in `pin-reachable.test.ts`.
- r2-2: both guards now say the same: an object-shaped node must be `"type": "object"`, so a type list,
  `["object","null"]` included, fails in sdk-js too. No schema uses one (VERIFIED: both suites green).
- r2-3: "object-shaped" now means any object-only keyword: `properties`, `required` (an array, not a param's
  `required: true`), `additionalProperties`, `patternProperties`, `propertyNames`, `min/maxProperties`,
  `dependentRequired`. Planted: 9 shapes x 6 bad types x 4 regions in each repo.

**Checks.** VERIFIED with `npm run build && npx vitest run <file>` (sdk-js: `npx vitest run <file>`).
Red is against the previous round's code, with the new tests in place.

| Check | Tests | Red → green |
|---|---|---|
| contract-tools `drift-workflow.test.ts` | 6 | 2 red (old step order) → 6/6 |
| contract-tools `pin-reachable.test.ts` | 21 | 16 red (TypeError, or fetched first) → 21/21 |
| contract-tools `object-types.test.ts` | 220 | 192 red (`properties`-only predicate) → 220/220 |
| live `wire-robustness.test.ts`, `string-for-object.test.ts`, `review-stp-live-bugs.test.ts` | 37, 88, 12 | all green |
| sdk-js `contract.object-types.vitest.ts` | 219 | 36 red (type list allowed), 192 red (`properties` only) → 219/219 |
| stp-mcp full suite (21 files) | 586 | 586/586 |
| sdk-js full suite (37 files); `node json-api/check-openrpc.js` | 558 | 558/558; Validation OK, exit 0 |

search_docs recall@5 73/73 = 1.000 (floor 0.98); tool choice 36/36 (floor 1); both VERIFIED. `git diff --stat
main -- packages/knowledge` shows only `test/server.test.ts` (the 0.9.15 literal); stp-docs pin untouched.

**Owed: live claims, not tried (supervisor ruling).** No engine is reachable here.
1. STP-1475: GetAllObjects and GetPoidObject answer on a 5.11.1+ image (INFERRED from source).
2. DeleteSymbol of a poid that was never announced: its refusal or no-op on a real engine.
3. SendSimulatedSpeechRecognition raises SpeechParsed on 5.12 (INFERRED: it is wired to the event).
4. 5.11.1+ names the reason on an unreadable request (INFERRED: `WireErrors.UnreadableMessage` in source).
5. One JSON-text object argument through stp-mcp to a live engine, same outcome as the parsed object.

**Open decisions (recommendation first).**
1. JSON text where an object goes: **parse it and say so** (done), or refuse it (a one-line change in `args.ts`).
2. uuid header: **ask STP to downgrade the missing-uuid warning**; a browser client cannot send it.
3. d845d85 GetScenarioContent fallback: **do not port it** (5.11.1+ dispatch the reads; INFERRED).

**Landing (after Q489).** sdk-js first, then stp-mcp. If the SHA changes on landing, re-pin
(`npm run contract:update -- --ref <sha>`, `npx vitest run -u`); `--check-reachable` catches a stale pin.
Jira: STP-1473 In Review once landed, Done after item 5. STP-1474 resolve (E, F verified client side).
STP-1475 close once the deployed image is 5.11.1+ and item 1 passes.

**Trailer.** Commits carry only the `Claude-Session:` trailer. The default `Co-Authored-By` line names a model
and was dropped; the sdk-js commits' author is the generic "Claude" no-reply identity.
