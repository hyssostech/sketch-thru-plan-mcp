# STP-1476: LLM usage scenarios - catalog, requirements, conflict review

Status: **under the operator's review** (2026-12-18). The scenarios are the acceptance tests; the work is organized
by capability (section 6), and the first item, the architecture decision STP-1915, is filed. The open decisions
are in section 7.

Sources: the STP-1476 description and its comments (15338-17312), the work that came out of it (STP-1804,
STP-1805, STP-1808), and what this repo has at `540cc42`. Every "have" below names where it is; every claim
about the docs corpus comes from a search of `packages/knowledge/stp-docs/pages` at its current pin.

## 1. How guidance switches

Guidance switches on the kind of input and request, never on the story's name:

| Axis | Values | What it decides |
|---|---|---|
| Input | words / exact data (SIDCs, poids, object sets) / mixed / a lookup | the operating path: recognition for words, the faithful data path for data |
| Audience (help only) | end user / integrator / administrator / trainee | how deep a help answer goes; the question decides, not a fixed profile |
| Reads or writes | read / write / destructive | which server and mode; the safety model |
| Size | one object / bulk | one confirmed call vs. a batch |
| Who confirms | a person each step / unattended | whether per-call confirmation can work at all |

## 2. Scenario catalog

Requests are the eval's (`packages/live/eval/tool-choice-eval.json`, case id in brackets). **Status**: *served*
= the methods exist and the eval's steering facts hold; *partial* = served with a known gap; *gap* = the
scenario cannot be done well today. Priority is proposed (P1 first); owners are for the operator to name.

| # | Scenario | Representative request | Input -> output | Server, methods | Status | Prio |
|---|---|---|---|---|---|---|
| 1a | Operator help | "How do I add a unit to my plan?" [help-add-unit-end-user] | question -> how-to in planning terms | knowledge: `search_docs` | partial: no operator phrase coverage in the docs (STP-1481) | P2 |
| 1b | Developer help | "How do I add units from my C2 feed to STP through the API?" [help-add-unit-integrator] | question -> methods, params, events, failure modes | knowledge: `search_docs`, `get_method` | served (corpus gaps: STP-1062) | P1 |
| 1c | Deployment troubleshooting | "STP is installed but my client never connects - what should I check?" [help-deploy-docs] | symptom -> checks and fixes | knowledge: `search_docs`; live: `live_status` | gap: nothing on hardened/STIG machines, FIPS, application control; knowledge not captured yet | P2 |
| 2.1 | Language authoring | "Put objective B around the airport terminal." [objective-words] | words + place -> recognized object | live write: `SendPenDown`, `SendInk`, `SendSimulatedSpeechRecognition`, `RecognizeNow` | partial: 3-4 calls where `AddSymbol` is one (STP-1477); no shape guidance | P1 |
| 2.2 | Situational queries | "What's on the map right now?" [map-whats-there] | question -> objects | live read: `GetScenarioContent`, `GetPoidObject`, `live_context` | partial: answers are raw object sets (STP-1478) | P1 |
| 2.3 | Editing objects | "Remove the hostile UAV designated 3 from the map." [delete-unit] | reference by designator or poid -> change | live write/destructive: `UpdateSymbol`, `DeleteSymbol` | partial: no lookup by designator or description; the model reads the whole scenario | P1 |
| 2.4 | Tasking and planning | "Have company A attack objective B." [task-words] | words or task record -> task with the graphics its echelon calls for | live write: recognition path, `AddTask`, `ConfirmTask`, `SetAutoTasking`, `AddTaskOrg*` | partial: the task is created, but a graphic it needs (e.g. an axis of advance from the unit to the objective) is left to the model to compose; no request places one task with its graphics (STP-1915). COA planning limited in STP 5.12 | P2 |
| 2.5 | Mixed requests | "Import these units from the feed (SIDCs attached), then have 1-23 IN attack Objective B." [imported-attack-mixed] | data + words -> both paths | live destructive: import, then recognition | served (one case only) | P1 |
| 2.6 | Session and scenario management | "Start a new plan from scratch called Exercise Lion." [new-scenario] | command -> scenario state | live: `CreateNewScenario`, `LoadNewScenario`, `JoinScenarioSession`, `SetRole` | served | P3 |
| 3 | Code development | "Write C# that adds the units from our feed through the STP SDK, handling SymbolAdded." [code-dev-addsymbol] | request -> code that fits the contract | knowledge: `list_methods`, `get_method`, `search_docs` | partial: no checking of generated code against the contract | P2 |
| 4 | Headless integration | "Import these units from the feed, SIDCs attached, and nothing else." [imported-units-data] | exact data, bulk -> stored as given | live destructive: `ImportPlanData*`, `AddSymbol`, `ConvertC2SIMContent`, `PushC2SIMContent` | **gap**: every import is destructive, so it needs a person to confirm each call; unattended it is refused (conflict K6). Anchor-point order undocumented (comment 15349) | P1 |
| 5 | Plan comprehension | "Which units have no task, and who last changed the attack task?" [plan-gaps] | question -> text | live read: `GetScenarioObjectSet`, `GetTaskHistory` | partial: raw reads, no doctrinal summary (STP-1478) | P2 |
| 6 | Orders to plan | "From this OPORD: 1-23 IN seizes objective B; A Co screens along PL Red. Put it on the map." [orders-to-plan] | long document -> many objects placed together | live write: recognition path | partial: the COA renderer already does this from a document (Initial Laydown, Place Tasks), but stp-mcp cannot reach it: it listens only for session custom messages with a file path, and the contract has no such method (STP-1915) | P3 |
| 7 | Event-driven monitoring | "Tell me when an enemy unit appears near objective B." [monitor-enemy] | standing condition -> alerts | live: `live_context` resource (subscribable) | partial: missing engine events (STP-1475); "near" needs geometry the context does not compute | P3 |
| 8 | Training and doctrine | "What does a screen task mean, and how do I draw one in STP?" [doctrine-question] | question -> doctrine plus STP practice | knowledge: `search_docs`; live: `SearchSymbol` | gap: no doctrinal source in the corpus; which sources may be used is not decided | P3 |

## 3. Per-scenario requirements, by layer

Layers as the ticket defines them: **policy** (server instructions, short), **facts** (stp-docs and the contract),
**knowledge to capture first**, **invariants** (code in stp-live or the engine). Since the STP-1808 rulings,
routing policy lives in the contract's descriptions, not in MCP-side rules.

| # | Policy | Facts | Capture first | Invariants |
|---|---|---|---|---|
| 1a | have: end-user depth (`KNOWLEDGE_INSTRUCTIONS`, `packages/knowledge/src/server.ts`) | need: what to say and draw, phrase coverage (STP-1481) | the phrase grammar | - |
| 1b | have: integrator depth | have: contract, guides; need: STP-1062 gaps | - | - |
| 1c | have: help depth; need: an administrator audience line | need: hardened-machine pages (public part) | **yes**: failure modes, symptoms, fixes from the engineers who deploy (section 5) | have: `live_status` |
| 2.1 | have: words to recognition (contract, STP-1808) | need: shape per symbol type, stroke limits, route-following only when asked (comment 15345) | - | need: one-call recognize with its result (STP-1477) |
| 2.2 | - | - | - | need: summaries beside full detail (STP-1478) |
| 2.3 | - | - | - | need: find an object by designator or description |
| 2.4 | have (contract) | have | - | have: V10 outcomes; need: one task placed with its graphics, by the component that owns the rules (STP-1915) |
| 2.5 | have: both paths in one request (contract) | - | - | - |
| 2.6 | have (contract) | have | - | have: destructive confirmation |
| 3 | have: integrator depth | have: getting-started pages, contract | - | need: check generated calls against the contract (`get_method` schemas exist; no checker) |
| 4 | have: data passed as given, C->D conversion (contract) | need: anchor-point order per draw-rule category (comment 15349) | - | need: an unattended safety model (K6); need: SIDC syntax check that accepts valid 2525C and 2525D |
| 5 | - | need: plan concepts in doctrinal terms | - | need: STP-1478 summaries |
| 6 | - | - | - | need: a request that reaches the COA renderer's document placement (STP-1915) |
| 7 | - | have: events guide | - | need: STP-1475 events; a proximity condition |
| 8 | have: codes from sources only | need: doctrinal sources | **yes**: which sources may be used and cited | - |

## 4. Conflict review

Each guideline, check, default or tool-set choice that helps one scenario and hurts another.

| Id | Choice | Helps | Hurts | Resolution | State |
|---|---|---|---|---|---|
| K1 | Refuse an `AddSymbol` with only a 2525C code | 2.1 | 4 | withdrawn (comment 15346); the engine converts C to D, and the contract says so (STP-1808) | resolved |
| K2 | A global "describe, don't encode" rule | 2.1 | 4, 2.5 | narrowed to words input; each tool's description names its input (STP-1808) | resolved |
| K3 | Refusals that redirect to recognition | 2.1 | 4 | no redirect; a refusal carries its reason (`validate.ts`, V10) | resolved |
| K4 | A tool-set setting that hides raw tools (`STP_TOOLS=intent`) | 2.1 | 3, 4, 1b | withdrawn; raw and import tools are always listed | resolved |
| K5 | MCP-side routing rules or a description overlay | 2.x | contract consistency for 1b, 3 | ruled out (STP-1808); routing lives in the contract | resolved |
| K6 | **Per-call confirmation of every destructive call** (STP-1065), with all bulk imports classed destructive | 2.x (a person watching) | **4** (unattended: no one to confirm, so the call is refused) | proposed: an unattended mode for imports, by configuration, with a dry run first and the action log; never a model-passed token (decision D3) | **open** |
| K7 | The words path takes 3-4 low-level calls, `AddSymbol` takes one | 4 | 2.1 (the wrong path is the easy one) | one-call recognize (STP-1477) | open, engine |
| K8 | Help depth by audience | 1a | 1b, 3 if guessed wrong | the question decides depth, not a profile (`KNOWLEDGE_INSTRUCTIONS`) | resolved |
| K9 | "Never write out a code the sources do not give" | 2.1, 8 | 8 if read as "no codes at all" | codes from `SearchSymbol` or the user's data are allowed; only invented ones are not | resolved |
| K10 | The recognizer reorders strokes into draw-rule order | 2.1 | 4 (data must already be in draw-rule order, undocumented) | document the order from the rules the placement code already holds (STP-1915), not from memory; round-trip check (comment 15349) | open, docs |
| K11 | Leave a task's graphics (e.g. an axis of advance) to the model | 2.4 by words | 2.4, 2.5, 6 (the model composes geometry, as it composed a SIDC on 2026-11-02) | one task placed with its graphics by the component that owns the rules (STP-1915) | open, architecture |

## 5. Knowledge-capture plans

**1c, deployment on hardened machines.** There are not enough support tickets to learn from, so the knowledge
comes from the people who deploy.
1. Interview the deployment engineers, and read the install guides and their log signatures. Collect per
   failure: symptom, the log line, the cause, the fix, and whether the fact is public.
2. Cover these first: blocked ports and services, restricted accounts, application control and AV, FIPS settings,
   certificates, licensing, services that do not start.
3. Split it. Generic facts (ports, required services, what a log line means) go to stp-docs, which is public, and
   reach the knowledge server with the next docs pin. Facts specific to customer sites stay in a private package
   (decision D4).
4. Add a `1c` case to `search-eval.json` for each page that lands, so retrieval stays tested.

**8, doctrinal sources.** The operator lists the doctrinal sources that may be used and cited (decision D5).
Until then, scenario 8 answers only from the STP docs and `SearchSymbol`, as it does today. Doctrine tables are
never copied into this repo (CLAUDE.md).

## 6. Work by capability

Operator, 2026-12-18: "Means to place one task need to exist. The architecture is open for discussion. Coa renderer
code could for example be migrated to the sdk, which would then be invoked by coa renderer. Structure work so that
we are not boxed in by the stories and prevented from considering an architecture that serves cross cutting needs."

So the scenarios are the acceptance tests, and the work is organized by capability. Each capability is built once
and serves several scenarios. The architecture decision comes first.

**Filed: STP-1915**, which blocks STP-1476. It decides where task and tactical-graphic placement lives and how every
client reaches it. The options include moving the COA renderer's placement code into the SDK, a one-task request on
the renderer, placement in the engine, and a private package. The public-vs-private and C#-vs-TypeScript constraints
are part of the decision. It is a decision, not a build.

| Capability | Serves | Today | Work |
|---|---|---|---|
| Task and graphic placement: one task, and a whole order | 2.4, 2.5, 6, 4 (anchor order) | in the COA renderer, by document only | STP-1915, then build stories from its ruling |
| Recognition from words in one call, with its result | 2.1, 2.4, 6 | 3-4 low-level calls | STP-1477 |
| Finding objects by designator or description | 2.3, 2.5, 5, 6, 7 | none | to file after STP-1915 (it may share its request shape) |
| Answers that report what was done, and summaries | 2.2, 2.3, 5, every write | V10 (partial) | STP-1478 |
| A safe path for bulk and unattended work | 4, 6 | per-call confirmation blocks it (K6) | to file; D3 |
| Anchor-point order documented, with a round-trip check | 4, 2.3 | undocumented (K10) | to file; sourced from the placement rules |
| SIDC syntax check (valid 2525C or 2525D passes) | 4, 2.1 | none | to file |
| Knowledge: phrase coverage, corpus gaps, deployment, doctrine, shape guidance | 1a, 1b, 1c, 2.1, 3, 8 | gaps | STP-1481, STP-1062; to file: 1c (D4), 8 (D5) |
| Monitoring conditions over the live context | 7 | events missing | after STP-1475 |
| Model-in-the-loop check of tool choice and answer quality | all | text-presence eval only | to file |

Engine gaps that every capability meets: STP-1473, STP-1475.

## 7. Decisions for the operator

- **D1.** Agree the catalog: scenarios, priorities, owners.
- **D2.** Ruled 2026-12-18: work by capability, architecture decision first (filed as STP-1915). The other
  capability stories are filed as their dependencies allow.
- **D3.** The safety model for unattended imports (K6). Recommended: a separate `STP_UNATTENDED=1`
  configuration for imports. It always runs a dry run first, logs every call, and is never enabled by a tool call.
  Interactive use keeps per-call confirmation.
- **D4.** For 1c, what is public (stp-docs) and what is private.
- **D5.** Which doctrinal sources scenario 8 may use and cite.

## 8. Against the ticket's "Done when"

| Criterion | State |
|---|---|
| Catalog reviewed and agreed, child stories filed | under review; STP-1915 filed; D1 |
| Knowledge-capture plan for 1c and sources for 8 agreed | section 5 drafted; D4, D5 |
| The eval covers every scenario, mixed ones included, and passes at its floor | 36/36 at floor 1.0 (`packages/live/test/tool-choice-eval.test.ts`). It checks that the steering text is present, not answer quality or audience fit (model-in-the-loop check, section 6) |
| No guideline for one scenario fails another's cases | K1-K5, K8, K9 resolved; K6, K7, K10, K11 open |
