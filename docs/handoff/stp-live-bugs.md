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
