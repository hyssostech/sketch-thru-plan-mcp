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

## Handoff (round 2, after review r1)

**Heads.** sdk-js `claude/stp-live-bugs`: acfc738 (object types) then eb995bb (wider guard, version 0.9.15),
**pushed** (VERIFIED: `git ls-remote origin refs/heads/claude/stp-live-bugs`), off 48673ae (release/5.12), no PR.
stp-mcp `claude/stp-live-bugs`: re-pinned to eb995bb (contract 0.9.15, rules 1.0.10), pushed with this file.
Snapshot diff: `contractVersion` only (VERIFIED: `git diff`). Engine: read only, no change.

**Version 0.9.15.** 0.9.13 is taken on two sdk-js branches and 0.9.14 on one; no ref or tag has 0.9.15
(VERIFIED: `git grep '"version": "0.9.1[3-9]"'` over every fetched branch and tag).

**Pin reachability.** `node scripts/update-contract.mjs --check-reachable` fetches the sdk-js branches and
tags (treeless) and exits 1 when a pinned commit is on none of them, 2 when it cannot fetch. It now runs in
the contract-drift workflow after `--check`. VERIFIED: exit 0, both pins on `claude/stp-live-bugs`.
`--check` (drift from sdk-js main) is UNCHECKED here: the GitHub API answers 401 in this container. It will
report drift until sdk-js main carries 0.9.15. VERIFIED with `cmp`: the pinned files match eb995bb and differ
from main (0.9.12).

**Review r1 items, all fixed.**
- The guards now cover components, method params and results, and `x-stpEvents`. They check that each node
  that has `properties` is typed object (`"object"`, or a list holding it), not just typed. Planted cases cover
  missing, `"string"`, `"array"`, `["string","null"]` and `"Object"` in every region.
- `args.ts` does not walk `anyOf`, type lists, `additionalProperties` or a recurring `$ref`. Its doc says so,
  and the reviewer's `review-stp-live-bugs.test.ts` ("no position args.ts leaves unwalked") is now in the
  suite and fails when a re-pin adds one.
- Refusal hint: no method reports the engine version (VERIFIED: grep of the contract and `packages/live/src`).
  So an empty refusal now says "STP did not say why; check the call's arguments against the tool's input
  schema" and names no version.

**Checks.** VERIFIED with `npm run build && npx vitest run <file>`. Red is against the round-1 code.

| Check | Tests | Red → green |
|---|---|---|
| contract-tools `object-types.test.ts` | 28 | 20 red (old predicate) → 28/28 |
| contract-tools `pin-reachable.test.ts` (scratch remote: branch, tag, unpushed, missing, unreadable; real pins) | 5 | 5 red (old script) → 5/5 |
| live `wire-robustness.test.ts` (G: 15 tools × empty/null reason, plus a given reason) | 37 | 30 red (old hint) → 37/37 |
| live `review-stp-live-bugs.test.ts` (reviewer's, unchanged) | 12 | → 12/12 |
| live `string-for-object.test.ts` (B, C, D) | 88 | 88/88 |
| sdk-js `contract.object-types.vitest.ts` | 23 | 16 red (old predicate) → 23/23 |
| stp-mcp full suite (20 files) | 372 | 372/372 |
| sdk-js full suite (37 files); `node json-api/check-openrpc.js` | 362 | 362/362; Validation OK |

search_docs recall@5 is 73/73 = 1.000 (floor 0.98), and tool choice is 36/36 (floor 1); both VERIFIED.
`git diff --stat main -- packages/knowledge` shows only `test/server.test.ts`, the 0.9.15 version literal; the
stp-docs pin and the eval are untouched (VERIFIED).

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

**Landing.** sdk-js `claude/stp-live-bugs` to main first, then stp-mcp. If the SHA changes on landing, re-pin
(`npm run contract:update -- --ref <sha>`, `npx vitest run -u`); `--check-reachable` catches a stale pin.
Jira: STP-1473 In Review once landed, Done after item 5. STP-1474 resolve (E, F verified client side).
STP-1475 close once the deployed image is 5.11.1+ and item 1 passes.

**Trailer.** Commits carry only the `Claude-Session:` trailer. The default `Co-Authored-By` line names a model
and was dropped; the sdk-js commits' author is the generic "Claude" no-reply identity.
