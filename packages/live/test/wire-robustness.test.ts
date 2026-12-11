import { afterEach, describe, expect, it } from "vitest";
import { exclusionReason, generateTools, loadContract } from "stp-mcp-contract-tools";
import { call, connectLive, FakeEngine } from "./fake-engine.js";

/**
 * STP-1474 and STP-1475 classes E, F and G (docs/handoff/stp-live-bugs.md). The judge is a stub engine:
 * the frames that reach its socket, and what each call answers.
 *
 *  E. N concurrent requests on one socket: each answered with its own result, each cookie used once,
 *     every frame well-formed JSON;
 *  F. reconnects: every connect registers with the session id (the configured one, or the one the engine
 *     gave first) and rejoins - the routing the engine uses, as the uuid header is not sent;
 *  G. an older engine: an empty refusal is explained (which version answers with a reason), and a request
 *     the engine never answers ends in a timeout error, never a hang or an empty success.
 */

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const contract = loadContract();
/** Read tools a client calls with no arguments, except the two that are part of connecting. */
const readTools = generateTools(contract)
  .tools.filter((t) => !exclusionReason(contract.methods.find((m) => m.name === t.name)!))
  .filter((t) => t.annotations?.readOnlyHint && !(t.inputSchema.required as string[] | undefined)?.length)
  .map((t) => t.name)
  .filter((n) => n !== "JoinScenarioSession" && n !== "HasActiveScenario");

describe("E: concurrent requests on one socket", () => {
  it.each([5, 25])("%i concurrent calls are each answered with their own result", async (n) => {
    const engine = await FakeEngine.start({
      GetPoidObject: (p) => ({ result: { poid: p.poid, fsTYPE: "unit" }, delayMs: Math.floor(Math.random() * 40) }),
    });
    cleanups.push(() => engine.close());
    const { client, close } = await connectLive({ url: engine.url });
    cleanups.push(close);
    await call(client, "live_status");

    const poids = Array.from({ length: n }, (_, i) => `id${i}`);
    const answers = await Promise.all(poids.map((poid) => call(client, "GetPoidObject", { poid })));
    expect(answers.map((a) => a.isError)).toEqual(poids.map(() => false));
    expect(answers.map((a) => a.body.answer.poid)).toEqual(poids);

    const sent = engine.received.filter((r) => r.method === "GetPoidObject");
    expect(sent).toHaveLength(n);
    expect(new Set(sent.map((r) => r.cookie)).size).toBe(n);
    expect(engine.malformed).toEqual([]);
  });
});

describe("F: reconnects keep the session routing", () => {
  it.each([
    ["a configured session", "LIVETEST01", "LIVETEST01"],
    ["the session the engine gave first", undefined, "FAKE-SESSION"],
  ])("three engine restarts: each connect registers with %s and rejoins", async (_label, session, expected) => {
    let engine = await FakeEngine.start();
    const port = engine.port;
    cleanups.push(() => engine.close());
    const { client, close } = await connectLive({ url: engine.url, ...(session ? { session } : {}) });
    cleanups.push(close);
    expect((await call(client, "HasActiveScenario")).isError).toBe(false);

    for (let i = 0; i < 3; i++) {
      await engine.close();
      await sleep(50);
      engine = await FakeEngine.start({}, port);
      expect((await call(client, "HasActiveScenario")).isError).toBe(false);
      expect(engine.methods().slice(0, 3)).toEqual(["Register", "JoinScenarioSession", "HasActiveScenario"]);
      expect(engine.received[0].params.sessionId).toBe(expected);
    }
    expect((await call(client, "live_status")).body.connects).toBe(4);
  });
});

describe("G: an older engine", () => {
  it("covers every argument-free read tool", () => {
    expect(readTools.length).toBeGreaterThanOrEqual(10);
  });

  // The server never learns the engine's version (no method in the contract reports it), so an empty
  // refusal must not blame one: it says no reason was given and what the caller can check, nothing more.
  const emptyReasons: Array<[string, unknown]> = [["empty string", ""], ["null", null]];
  it.each(readTools.flatMap((n) => emptyReasons.map(([label, r]) => [n, label, r] as const)))(
    "%s, %s reason: an empty refusal says no reason was given and guesses no engine version",
    async (name, _label, result) => {
      const engine = await FakeEngine.start({ [name]: { success: false, result } });
      cleanups.push(() => engine.close());
      const { client, close } = await connectLive({ url: engine.url });
      cleanups.push(close);
      const res = await call(client, name);
      expect(res.isError).toBe(true);
      expect(res.text).toContain(`STP refused ${name}: no reason given`);
      const refusal = res.text.split("\n")[0]; // the provenance line after it carries the engine's address
      expect(refusal).not.toMatch(/\d+\.\d+\.\d+|older|newer|engine version|later/i);
      expect(refusal).toMatch(/check the call's arguments/i);
    },
  );

  it("a refusal with a reason is passed on as given, with no hint added", async () => {
    const engine = await FakeEngine.start({ GetAllObjects: { success: false, result: "No active scenario" } });
    cleanups.push(() => engine.close());
    const { client, close } = await connectLive({ url: engine.url });
    cleanups.push(close);
    const res = await call(client, "GetAllObjects");
    expect(res.isError).toBe(true);
    expect(res.text).toContain("STP refused GetAllObjects: No active scenario");
    expect(res.text.split("\n")[0]).toBe("STP refused GetAllObjects: No active scenario");
  });

  it("a request the engine never answers ends in a timeout error", async () => {
    const engine = await FakeEngine.start({ GetAllObjects: { noAnswer: true } });
    cleanups.push(() => engine.close());
    const { client, close } = await connectLive({ url: engine.url, timeoutS: 0.3 });
    cleanups.push(close);
    const res = await call(client, "GetAllObjects");
    expect(res.isError).toBe(true);
    expect(res.text).toMatch(/GetAllObjects/);
    expect(res.text).toMatch(/0\.3 s|timed? ?out|no answer/i);
  });
});
