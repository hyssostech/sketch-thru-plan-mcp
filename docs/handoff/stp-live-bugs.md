# stp-live bugs STP-1473, STP-1474, STP-1475: plan

One branch, `claude/stp-live-bugs` off main 540cc42: STP-1473 and STP-1475 both touch the live server's call
path (`server.ts`, `write.ts`, `connection.ts`), so separate branches would conflict.

## Findings before code

- STP-1473 cause: 16 of the 26 contract component schemas have `properties` but no `"type": "object"`
  (LatLon, Size, Location, ISpeechRecoItem, Sidc, DISCode, Resource, StpSymbol, StpTaskOrg,
  StpTaskOrgRelationship, MovementFeatures, StpTask, StpCoa, TaskOrgState, StpTaskEvent, StpTaskOrgUnitEvent).
  JSON Schema applies `properties` to objects only, so a string passes. VERIFIED: a node walk of
  `components.schemas` in the pinned contract.
- STP-1473 engine side: v5.11.1 and release/5.12 answer an unreadable wrapped request with `success:false` and
  the reason (STP-1088), and warn on an unreadable inform. VERIFIED: `git grep -c WireErrors.UnreadableMessage
  <ref>` = 2 for both refs. The "Ignoring" log line in the ticket is in neither. So the engine that dropped
  the call is older than 5.11.1. No engine ticket proposed.
- STP-1474 header: neither stp-mcp nor the JS SDK sends a `uuid` header. VERIFIED: `grep -n "new WebSocket"`
  in both. The engine uses it only as the agent id for `SetDefaultSession(<url path>, uuid)`, which it skips
  when the URL has no path. Register's `sessionId` routes the session. VERIFIED by reading the bridge's JSON
  client on release/5.12. The impact (none, beyond the warning) is INFERRED. Node's WebSocket can send the
  header (VERIFIED: a `ws` server saw `headers.uuid` from `new WebSocket(url, {headers})`), but a browser
  SDK client cannot.
- STP-1474 concurrency: the engine serializes its own reads and writes. The logged "concurrent access on read,
  retrying" text is in none of v5.11.1, release/5.12 or HEAD. VERIFIED: `git grep` gives 0 matches. So the
  image that logged it is older than v5.11.1. That client sends are whole frames is INFERRED (Node
  `WebSocket.send` queues complete messages); a check below measures it.
- STP-1475: v5.11.1 and release/5.12 dispatch GetAllObjects, GetPoidObject and five more, and give a reason
  for an undispatched method. VERIFIED: `git grep -c 'case "GetAllObjects"\|case "GetPoidObject"\|No handler
  for method' <ref>`. Whether 5.12 raises SpeechParsed for simulated speech is INFERRED (it is wired to an
  event). No engine is reachable here (no Docker daemon, VERIFIED with `docker images`), so this cannot be
  measured on a real engine.

## Ways a fix can be wrong, and the check for each class

| Class | Check (covers it wholesale) | Judge |
|---|---|---|
| A. An object-typed node lacks `type` | Walk every generated tool's `inputSchema` and `$defs`; every node with `properties` must allow only objects | the contract's own schemas |
| B. A non-JSON string where an object or array of objects goes | Every object or array-of-object position (top level, nested, array items), from the generated tools: refused with `isError`, the path named, and nothing for that method reaches the engine | a stub engine's received frames |
| C. JSON text of the expected kind | Same positions: the call with JSON text has the same outcome and puts the same params on the wire as the call with the parsed value, and it says that it parsed it | the same call with the object, on the stub |
| D. JSON text of the wrong kind (an array where an object goes, or the reverse) | Refused like B | the stub |
| E. Concurrent sends from N tool calls | 25 calls at once: every frame parses, cookies are unique, and each call gets its own answer | the stub |
| F. Reconnect | 3 dropped connections: each connect sends Register with the session id, then JoinScenarioSession | the stub |
| G. Old engine, new contract | An empty refusal says why and names the engine version; a request the engine never answers ends in a timeout `isError` | the stub scripted as a pre-5.11.1 engine |

Classes A to D are generated from the contract, so a new object-typed param is covered without a test edit.
The checks are committed first and run red; the run counts are in the handoff below.

The fix for A goes in the contract (sdk-js). B, C and D are fixed in stp-mcp with one schema-guided step
before the argument check, and it also covers a contract that is still untyped. G is a hint in the refusal
text. E and F need no fix unless their checks fail.

## Handoff

**Heads.** stp-mcp `claude/stp-live-bugs`: d65593a (checks, red) then bae3329 (fix), pushed. sdk-js
`claude/stp-1473-object-types`: acfc738 on 48673ae, committed locally and **not pushed**. Attaching sdk-js
for push was refused by this session's permission check ("Permission for this action was denied by the
Claude Code auto mode classifier. Reason: [Unauthorized Access]."). The commit is in
`docs/handoff/stp-live-bugs-patches/sdk-js-STP-1473.patch`. Engine: read only, no change.

**Landing pair.** stp-mcp pins sdk-js acfc738. If the patch is applied with `git am`, the SHA changes: then
re-pin with `npm run contract:update -- --ref <landed sha>` and `npx vitest run -u`. The snapshot should not
change (INFERRED: the pinned file's content is the same). The two land together, sdk-js first.

**Checks (red at d65593a / old pin → green at bae3329 / acfc738).** All VERIFIED with `npm run build && npx vitest run <file>`.

| Check | Size | Red → green |
|---|---|---|
| contract-tools `object-types.test.ts` (A) | 2 tests | 1 red → 2/2 |
| live `string-for-object.test.ts` (B, C, D; 30 generated positions) | 88 tests | 85 red → 88/88 |
| live `wire-robustness.test.ts` (E 5 and 25 calls, F 2 sessions × 3 restarts, G 15 tools + timeout) | 21 tests | 15 red (G hint) → 21/21 |
| sdk-js `contract.object-types.vitest.ts` (A, upstream) | 2 tests | 1 red → 2/2 |
| stp-mcp full suite | 313 tests | 101 failed → 313/313 |

sdk-js full suite: 339/339 before and after the schema change, and `check-openrpc.js` OK (VERIFIED). These
were measured before the guard file was added; the guard file alone is 2/2.
Harness fix after the red run: string-for-object `run()` waits for the stub socket to go quiet. An inform's
frame could arrive after its call returned and count under the next call. That race, not the server, caused
the first C failures after the fix (VERIFIED by printing both results). B and D were red for the right reason.
E and F passed before any fix: stp-mcp already serializes sends and re-registers on reconnect (VERIFIED).
The search-eval floor and `packages/knowledge` are untouched (VERIFIED: `git diff --stat main -- packages/knowledge` is empty).
No real engine was run (no Docker daemon). Every engine-behaviour claim comes from reading the source (INFERRED in effect).

**Open decisions (recommendation first).**
1. A string holding JSON where an object goes: **parse it and say so** (done), or refuse it. Refuse-only is a
   one-line change in `args.ts`, turning the note into a problem.
2. Contract version: **keep 0.9.11**. Nothing changes on the wire; the schemas now say what the engine always needed.
3. Keep untyped objects out: **the sdk-js guard test**, rather than having the generator patch types in.
4. uuid header: **ask STP to downgrade the missing-uuid warning**, because a browser client cannot send the
   header. Sending it from stp-mcp (Node can) is optional and would only quiet the log.
5. d845d85 GetScenarioContent fallback: **do not port it**. 5.11.1 and later dispatch the reads (INFERRED from source).

**Jira suggestions.**
- STP-1473: In Review once the pair lands. Done after one live call on a 5.12 engine with JSON-text args.
- STP-1474: Resolve. The client side is verified (E, F). Open an STP ticket to downgrade the missing-uuid
  warning (routing uses Register's sessionId; INFERRED).
- STP-1475: Close as fixed in 5.11.1 once the deployed image is 5.11.1 or later. Re-check GetAllObjects
  on that image. stp-mcp now explains an empty refusal from an older engine.

**Trailer.** Commits carry only the `Claude-Session:` trailer. The default `Co-Authored-By` line names a
model and was dropped under the no-model-identifiers rule.
