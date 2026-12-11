# Review r1: stp-live bugs STP-1473, STP-1474, STP-1475

Cold review of `claude/stp-live-bugs` @ 0e71f6b (against main 540cc42) and of the upstream patch
`docs/handoff/stp-live-bugs-patches/sdk-js-STP-1473.patch`. Every number below was measured in this review
unless it is marked INFERRED or SOURCE ONLY. No engine was run: the session has no Docker daemon.

## Verdict: NOT DONE

The stp-mcp code does what it claims. I found no input that gives an empty success, a crash, a wrong wire
frame or a refusal without a reason (2,088 generated live cases, plus unit, huge, concurrent and drop cases).
It is NOT DONE because two classes have no check that can pass today:

1. **Landing and provenance (top finding).** The contract pin names sdk-js `acfc738`, which is on no sdk-js
   ref (checked with `git ls-remote`). Every stp-live and stp-knowledge answer cites `contract.ref` from the pin
   (`packages/live/src/server.ts:189,255`, `packages/knowledge/src/server.ts:108`), so each answer now names a
   contract nobody can fetch. The pin keeps `version: 0.9.11`, so 0.9.11 now names two different files. No
   check verifies that the pinned ref exists upstream. Closing check: land the sdk-js patch, re-pin to the
   landed SHA (`git am` here gave 278702f, not acfc738), then confirm with `git ls-remote` / `git cat-file -e`
   that the pinned ref is reachable from an sdk-js branch, as a pre-merge step or a CI check. Bump the
   contract version (0.9.12) or record in the CHANGELOG that 0.9.11 changed, so the version names one file.
2. **STP-1475 and the engine claims have no live check.** "Fixed in 5.11.1/5.12" comes from source only.
   The image the ticket hit (`stp-server:main`) is older than 5.11.1. On that image three things stay broken
   by design of this change, with only an explanation: `GetAllObjects`/`GetPoidObject` are refused,
   `DeleteSymbol` of an unannounced poid is refused because the references check cannot look it up (the
   ticket's suggested GetScenarioContent fallback was not ported, by decision 5), and `SpeechParsed` is
   unverified (INFERRED in the handoff). Closing check: one scripted live pass on a 5.11.1+ image that
   calls GetAllObjects, GetPoidObject, DeleteSymbol of an unannounced poid and SendSimulatedSpeechRecognition
   (expects SpeechParsed), and that passes one JSON-text object argument (the STP-1473 Done condition).

Everything else is closed by a committed check, or by the widened check this review hands back
(`packages/live/test/review-stp-live-bugs.test.ts`, 12 tests).

## Red to green, rerun

| Check | Builder | Rerun here |
|---|---|---|
| stp-mcp full suite | 101 failed → 313/313 | red d65593a: 101 failed / 212 passed; green 0e71f6b: 313/313 |
| contract-tools `object-types.test.ts` | 1 red → 2/2 | 1 failed / 1 passed → 2/2 |
| live `string-for-object.test.ts` | 85 red → 88/88 | 85 failed / 3 passed → 88/88 |
| live `wire-robustness.test.ts` | 15 red → 21/21 | 15 failed / 6 passed → 21/21 |
| sdk-js guard `contract.object-types.vitest.ts` | 1 red → 2/2 | on sdk-js 48673ae with the guard only: 1 failed / 1 passed; after `git am`: 2/2 |
| sdk-js full suite | 339/339 before the guard | after `git am` and `npm run build`: 340/341. The 1 failure (`plugin-sdk-contract`, plugins cannot find module `sketch-thru-plan-sdk`) fails the same way on 48673ae without the patch: my install skipped the plugin workspaces. Not caused by the patch. `check-openrpc` not rerun (it lives outside the repo). |
| search eval recall@5 | untouched | 73/73 = 1.000 (floor 0.98) |
| tool-choice eval | untouched | 36/36 |
| stp-mcp full suite with this review's file | | 19 files, 325/325 |

Caveat on the red rerun: the red worktree shared the green node_modules, so contract-tools there resolved to
the new contract. The counts still match the builder's.

Contract identity: main's contract with the patch applied is byte-identical to the pinned file, and to the
file sdk-js has after `git am` (`cmp`).

## Classes: reach and the check that closes each

### A. An object schema without `"type":"object"` (STP-1473 cause)

- Reach measured: a walk of the whole contract (`components.schemas`, every method's params and result,
  `x-stpEvents`). Old contract: exactly the 16 schemas the handoff lists. New contract: 0 nodes with
  `properties` and no object type, 0 untyped params or results. There are no `additionalProperties` objects,
  no allOf with sibling `properties`, and no recursion. The only oneOf is string|integer, and all 27 type
  lists are `["string","null"]`.
- Generated snapshot: the only diff is 41 added `"type": "object",` lines, consistent with regenerating
  from the contract. No hand-written tool or param.
- Committed checks: stp-mcp `object-types.test.ts` walks generated tool **inputs** only. The sdk-js guard flags
  only `type === undefined` and does not walk `x-stpEvents`.
- Gaps (minor, none hit today): results and event payloads have no committed guard. A present-but-wrong type
  (`"type":"string"` with `properties`), or `properties` beside a type list without `"object"`, passes both
  guards. Closing check: in the sdk-js guard, assert `type === "object"` (or a list containing it) for any
  node with `properties`, and walk method results and `x-stpEvents` too.

### B, C, D. A string where an object or array goes (STP-1473 fix, `packages/live/src/args.ts`)

- The builder's harness reimplements `args.ts`'s resolve/allOf logic to find positions (depth 3, 30
  positions). A harness that mirrors the code shares its blind spots. Closed by this review's independent
  walker: depth 6, its own allOf merge (keeps `required` and siblings), **103 positions** (depth 1: 31,
  2: 44, 3: 20, 4: 8; 77 objects; 25 tools).
- Variants (22 per position): not JSON, empty string, unclosed brace, single quotes, trailing comma, `NaN`,
  BOM-prefixed, double-encoded, JSON string, number, `true`, `null`, JSON text of the other kind; non-string
  number, boolean, null and other-kind values; and good inputs: JSON text, pretty-printed, `\u`-escaped,
  unicode, emoji, a lone surrogate or NUL inside a string leaf, JSON text inside JSON text (as a string leaf).
- Live result, against the stub engine with write and destructive modes on: **2,088 cases, 1,751 refused,
  337 parsed, 0 empty successes, 0 throws** (61 read, 2,027 write). Each parsed case had the same `isError`
  and the same wire frame as the call with the parsed value, and said it parsed. Each bad string was
  refused with the position named and nothing sent.
- Also measured: a 5,000-item array and a 1 MB string leaf parse to the same frame as the value. Three tools
  with several object positions in one call work. All 11 destructive positions show the **parsed** arguments
  in the confirmation. With write mode off, every write position is refused before parsing and nothing is
  sent. `__proto__`/`constructor` keys cause no prototype pollution. The caller's args object is not mutated.
- Reach limit in `args.ts`: it does not walk anyOf/oneOf members, type lists containing object or array,
  `additionalProperties` objects or recursive `$ref`, and its allOf merge drops `required`. None exist in
  the contract today (measured), and JSON text there would be refused by AJV, not passed silently. Closing
  check: the review test's `unwalked` assertion fails as soon as the contract adds such a node.

### E. Concurrent sends (STP-1474)

- Builder: 5 and 25 concurrent GetPoidObject calls. Widened: **100 concurrent GetPoidObject calls** with
  unicode poids and random stub delays, plus **30 concurrent SendPenDown informs**, half with object
  arguments as JSON text: 133 requests, 30 SendPenDown frames on the wire, 0 malformed frames, unique
  cookies, each call got its own answer. The client serializes whole frames, as claimed.
- Not measured: the missing `uuid` header against a real engine. The claim that the engine only uses it
  as an agent id is SOURCE ONLY (handoff).

### F. Reconnect (STP-1474)

- Builder: 3 restarts × 2 session configs. Widened: the connection dropped with **40 requests in flight**.
  All 40 ended in an `isError` with text (none hung, none ended in an empty success), the next call
  succeeded, and Register was sent again with the same sessionId (2 registers).

### G. An old engine behind a new contract (STP-1475, `connection.ts` `refusalText`)

- Committed: 15 argument-free read tools with an empty refusal, plus a timeout case.
- Nit: the hint "an STP engine older than 5.11.1 refuses ... without saying why" is added to **any**
  `success:false` whose result is null, undefined or `""`, whatever the engine version. A 5.12 engine that
  refuses with an empty result for another reason would be blamed on its version. Suggest wording it as
  "possibly an engine older than 5.11.1", or using the engine version Register reports when it has one.

### STP-1475 source recheck (SOURCE ONLY, not a live check)

Engine refs: v5.11.1 = b4249973, origin/release/5.12 = bd40e944, plus HEAD.

- The bridge's unreadable-message error: 2 per ref in the bridge JSON client, matching the handoff.
- The two dispatch cases (GetAllObjects, GetPoidObject) plus the "No handler for method" reason: 3 per ref.
  The dispatch is in the bridge's JSON message file and the reason in the bridge JSON client. The v5.11.1
  dispatch list has 14 `Get*` cases, GetDeletedObjects included.
- "concurrent access on read": 0 matches in all three refs.
- The ticket's log line ("No handler for" a message type, from NucleusEngine): the phrase "No handler for"
  occurs once per ref, only as the bridge's per-method reason. The ticket's form of the line is in neither
  ref, which is consistent with the ticket's engine being older than 5.11.1.
- This shows what the source does at those refs, not what the image in use does. See the second NOT DONE
  item for the live check.

### Upstream patch (sdk-js)

- Content: CHANGELOG +5, contract +16 `"type":"object"`, guard test +38. Applies cleanly with `git am` on
  48673ae, the `release/5.12` head. sdk-js `main` is 14585c4, so the patch targets the release branch.
  Confirm that is intended.
- The CHANGELOG line "no call that worked before is refused" is INFERRED, not measured. Measured here, only
  for the stp-mcp path: every JSON-text position still reaches the engine (it is parsed). A raw SDK client
  that sent JSON text in an object slot before is now refused by schema validation, if it validates.
- Patch author is "Claude <noreply@anthropic.com>". Check that this is acceptable for sdk-js commits.

## Widened checks handed back

`packages/live/test/review-stp-live-bugs.test.ts` (12 tests, about 2 min). It has its own contract
walker and does not reuse `args.ts` logic:

1. Reach: at least 30 positions, every sample valid; logs positions by depth.
2. `unwalked` is empty (closes the `args.ts` reach limit).
3. `objectArgs` unit fuzz over every position and variant.
4. No prototype pollution.
5. No mutation of the caller's args.
6. Live fuzz of every position and variant (2,088 cases).
7. Huge array and string.
8. Several positions in one call.
9. Destructive confirmation shows the parsed args.
10. Write mode off refuses before parsing.
11. 100 requests and 30 informs concurrently.
12. Drop with 40 in flight, then re-register.

Suggest keeping it, or folding tests 2, 6 and 11-12 into the builder's files.
