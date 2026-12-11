import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";
import type { JsonSchemaType } from "@modelcontextprotocol/sdk/validation";
import type { ElicitRequest } from "@modelcontextprotocol/sdk/types.js";
import { exclusionReason, generateTools, loadContract, type GeneratedTool } from "stp-mcp-contract-tools";
import { objectArgs } from "../src/args.js";
import { call, connectLive, FakeEngine } from "./fake-engine.js";

/**
 * Cold review of claude/stp-live-bugs (docs/review/stp-live-bugs-r1.md): the widened checks.
 *
 * The builder's string-for-object test finds positions with the same resolve/allOf logic as src/args.ts,
 * to depth 3, one position and three values at a time. This file does not share that logic: its walker
 * merges allOf with `required`, limits by depth (not by a seen-set) and also records the positions
 * args.ts leaves to the schema check (anyOf/oneOf members that are objects, additionalProperties objects,
 * a $ref that recurs along its own path). It then drives every position to depth 6 with 25 generated
 * values, through objectArgs alone and through the live server against the stub engine.
 *
 * The rule under test (CLAUDE.md "refuse or explain"): each call is either an isError naming the
 * position/reason with nothing for that method on the wire, or behaves exactly as the parsed value does.
 * Never an empty success.
 */

type Schema = Record<string, unknown>;
type Step = string | number;
interface Pos {
  tool: GeneratedTool;
  path: Step[];
  kind: "object" | "array";
}

const contract = loadContract();
const methodOf = (name: string) => contract.methods.find((m) => m.name === name)!;
const tools = generateTools(contract).tools.filter((t) => !exclusionReason(methodOf(t.name)));
const isPlain = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const defsOf = (t: GeneratedTool) => (t.inputSchema.$defs ?? {}) as Record<string, Schema>;

/** Independent resolution: $ref by name, allOf merged with properties AND required, siblings kept. */
function res(t: GeneratedTool, s: Schema | undefined, hops = 0): Schema | undefined {
  if (!isPlain(s) || hops > 20) return undefined;
  if (typeof s.$ref === "string") return res(t, defsOf(t)[s.$ref.split("/").pop()!], hops + 1);
  if (Array.isArray(s.allOf)) {
    const parts = [s, ...(s.allOf as Schema[]).map((p) => res(t, p, hops + 1) ?? {})];
    return {
      type: "object",
      properties: Object.assign({}, ...parts.map((p) => (p.properties as Schema) ?? {})),
      required: parts.flatMap((p) => (p.required as string[]) ?? []),
    };
  }
  return s;
}
const objectish = (s: Schema | undefined) => !!s && (s.type === "object" || (s.type === undefined && isPlain(s.properties)));

/** Every object/array position to `depth`; plus the object-accepting nodes args.ts does not walk. */
function walkTool(t: GeneratedTool, depth = 6) {
  const out: Pos[] = [];
  const unwalked: string[] = [];
  const go = (schema: Schema | undefined, path: Step[], refs: string[]) => {
    if (path.length > depth || !isPlain(schema)) return;
    const ref = typeof schema.$ref === "string" ? schema.$ref : undefined;
    if (ref && refs.includes(ref)) {
      unwalked.push(`${t.name} ${lab(path)}: ${ref} recurs along its own path`);
      return;
    }
    const nextRefs = ref ? [...refs, ref] : refs;
    const s = res(t, schema)!;
    for (const k of ["anyOf", "oneOf"] as const)
      if (Array.isArray(s[k]) && (s[k] as Schema[]).some((m) => objectish(res(t, m)) || res(t, m)?.type === "array"))
        unwalked.push(`${t.name} ${lab(path)}: ${k} with an object/array member`);
    if (Array.isArray(s.type) && (s.type as string[]).some((x) => x === "object" || x === "array"))
      unwalked.push(`${t.name} ${lab(path)}: type list ${JSON.stringify(s.type)}`);
    if (isPlain(s.additionalProperties) && objectish(res(t, s.additionalProperties as Schema)))
      unwalked.push(`${t.name} ${lab(path)}: additionalProperties object`);
    if (objectish(s)) {
      if (path.length > 0) out.push({ tool: t, path, kind: "object" });
      for (const [n, c] of Object.entries((s.properties as Record<string, Schema>) ?? {})) go(c, [...path, n], nextRefs);
    } else if (s.type === "array" && path.length > 0) {
      out.push({ tool: t, path, kind: "array" });
      go(s.items as Schema, [...path, 0], nextRefs);
    }
  };
  go(t.inputSchema as unknown as Schema, [], []);
  return { out, unwalked };
}
const lab = (path: Step[]) => path.map((s, i) => (typeof s === "number" ? `[${s}]` : i === 0 ? s : `.${s}`)).join("");

function sample(t: GeneratedTool, schema: Schema | undefined, d = 0): unknown {
  const s = res(t, schema) ?? {};
  if (Array.isArray(s.enum)) return s.enum[0];
  if (s.const !== undefined) return s.const;
  for (const k of ["oneOf", "anyOf"] as const) if (Array.isArray(s[k])) return sample(t, (s[k] as Schema[])[0], d);
  const ty = Array.isArray(s.type) ? (s.type as string[]).find((x) => x !== "null") : s.type;
  if (objectish({ ...s, type: ty })) {
    const o: Record<string, unknown> = {};
    for (const n of (s.required as string[]) ?? []) o[n] = sample(t, (s.properties as Record<string, Schema>)[n], d + 1);
    return o;
  }
  if (ty === "array") return d > 8 ? [] : [sample(t, s.items as Schema, d + 1)];
  if (ty === "string") return s.format === "date-time" ? "2026-01-01T00:00:00Z" : "x";
  if (ty === "integer" || ty === "number") return (s.minimum as number | undefined) ?? 1;
  if (ty === "boolean") return false;
  return "x";
}
function reaching(t: GeneratedTool, path: Step[]): Record<string, unknown> {
  const root = sample(t, t.inputSchema as unknown as Schema) as Record<string, unknown>;
  let holder: any = root;
  let schema: Schema = t.inputSchema as unknown as Schema;
  for (const step of path) {
    const s = res(t, schema)!;
    const child = (typeof step === "number" ? s.items : (s.properties as Record<string, Schema>)[step]) as Schema;
    if (typeof step === "number" && holder.length === 0) holder.push(sample(t, child));
    if (holder[step] === undefined) holder[step] = sample(t, child);
    holder = holder[step];
    schema = child;
  }
  return root;
}
const at = (a: unknown, p: Step[]) => p.reduce<any>((v, k) => v?.[k], a);
function put(a: Record<string, unknown>, p: Step[], v: unknown) {
  const c = structuredClone(a);
  at(c, p.slice(0, -1))[p.at(-1)!] = v;
  return c;
}
/** The first string leaf under `v` (a path relative to it), to carry unicode or a huge payload. */
function stringLeaf(v: unknown, p: Step[] = []): Step[] | undefined {
  if (typeof v === "string") return p;
  if (Array.isArray(v)) for (let i = 0; i < v.length; i++) { const r = stringLeaf(v[i], [...p, i]); if (r) return r; }
  if (isPlain(v)) for (const [k, x] of Object.entries(v)) { const r = stringLeaf(x, [...p, k]); if (r) return r; }
  return undefined;
}

const walked = tools.map((t) => walkTool(t));
const all = walked.flatMap((w) => w.out);
const unwalked = walked.flatMap((w) => w.unwalked);
const ajv = new AjvJsonSchemaValidator();
const validates = (p: Pos) => ajv.getValidator(p.tool.inputSchema as JsonSchemaType)(reaching(p.tool, p.path)).valid;
const usable = all.filter(validates);

/** A value for each class. `good` ones must behave as the parsed value; the rest must be refused. */
interface Variant {
  name: string;
  good: boolean;
  /** Not a string: left to the schema check, which must refuse it. */
  nonString?: boolean;
  make: (p: Pos, value: unknown, args: Record<string, unknown>) => { value: unknown; expect?: unknown } | undefined;
}
const other = (p: Pos) => (p.kind === "object" ? "[]" : "{}");
const VARIANTS: Variant[] = [
  { name: "not JSON", good: false, make: () => ({ value: "a description, not JSON" }) },
  { name: "empty string", good: false, make: () => ({ value: "" }) },
  { name: "unclosed brace", good: false, make: (p) => ({ value: p.kind === "object" ? "{" : "[" }) },
  { name: "single quotes", good: false, make: (p) => ({ value: p.kind === "object" ? "{'a': 1}" : "['a']" }) },
  { name: "trailing comma", good: false, make: (p, v) => ({ value: JSON.stringify(v).replace(/([}\]])$/, ",$1") }) },
  { name: "NaN", good: false, make: () => ({ value: "NaN" }) },
  { name: "BOM-prefixed", good: false, make: (p, v) => ({ value: `﻿${JSON.stringify(v)}` }) },
  { name: "double-encoded", good: false, make: (p, v) => ({ value: JSON.stringify(JSON.stringify(v)) }) },
  { name: "JSON string", good: false, make: () => ({ value: '"x"' }) },
  { name: "JSON number", good: false, make: () => ({ value: "42" }) },
  { name: "JSON true", good: false, make: () => ({ value: "true" }) },
  { name: "JSON null", good: false, make: () => ({ value: "null" }) },
  { name: "other kind", good: false, make: (p) => ({ value: other(p) }) },
  { name: "number", good: false, nonString: true, make: () => ({ value: 42 }) },
  { name: "boolean", good: false, nonString: true, make: () => ({ value: true }) },
  { name: "null", good: false, nonString: true, make: () => ({ value: null }) },
  { name: "other kind (value)", good: false, nonString: true, make: (p) => ({ value: p.kind === "object" ? [] : {} }) },
  { name: "JSON text", good: true, make: (p, v) => ({ value: JSON.stringify(v), expect: v }) },
  { name: "whitespace-padded", good: true, make: (p, v) => ({ value: `\n\t ${JSON.stringify(v, null, 2)} \r\n`, expect: v }) },
  {
    name: "\\u-escaped text",
    good: true,
    make: (p, v) => ({ value: JSON.stringify(v).replace(/"x"/g, '"\\u0078"'), expect: v }),
  },
  {
    name: "unicode, emoji, lone surrogate",
    good: true,
    make: (p, v) => {
      const leaf = stringLeaf(v);
      if (!leaf || leaf.length === 0) return undefined;
      const u = structuredClone(v) as Record<string, unknown>;
      const s = String(at(u, leaf));
      if (s !== "x") return undefined; // an enum or a date: leave it
      at(u, leaf.slice(0, -1))[leaf.at(-1)!] = "é — 漢字 😀 \uD800 \u0000";
      return { value: JSON.stringify(u), expect: u };
    },
  },
  {
    name: "JSON text inside JSON text",
    good: true,
    make: (p, v) => {
      // stringify the deepest nested object/array position under this one first
      const inner = all.filter((q) => q.tool === p.tool && q.path.length > p.path.length && lab(q.path).startsWith(lab(p.path)) && at({ r: v }, ["r", ...q.path.slice(p.path.length)]) !== undefined);
      if (inner.length === 0) return undefined;
      const q = inner.sort((a, b) => b.path.length - a.path.length)[0];
      const rel = q.path.slice(p.path.length);
      const u = structuredClone(v) as Record<string, unknown>;
      at(u, rel.slice(0, -1))[rel.at(-1)!] = JSON.stringify(at(v, rel));
      return { value: JSON.stringify(u), expect: v };
    },
  },
];

describe("contract reach (independent walker, depth 6)", () => {
  it("finds at least the builder's 30 positions, all with valid reaching samples", () => {
    const depths = all.reduce<Record<number, number>>((m, p) => ({ ...m, [p.path.length]: (m[p.path.length] ?? 0) + 1 }), {});
    console.log("[review] positions", all.length, "by depth", JSON.stringify(depths), "objects", all.filter((p) => p.kind === "object").length, "tools", new Set(all.map((p) => p.tool.name)).size);
    expect(all.length).toBeGreaterThanOrEqual(30);
    expect(all.filter((p) => !validates(p)).map((p) => `${p.tool.name} ${lab(p.path)}`)).toEqual([]);
  });
  it("no position args.ts leaves unwalked (anyOf/oneOf objects, type lists, additionalProperties, recursion)", () => {
    // Zero today. A contract change that adds one makes a JSON-text value there refused (by the schema),
    // not parsed: this fails first so the gap is a decision, not a surprise.
    expect(unwalked).toEqual([]);
  });
});

describe("objectArgs alone: every position x every variant", () => {
  const cases = usable.flatMap((p) => VARIANTS.map((v) => [`${p.tool.name} ${lab(p.path)} / ${v.name}`, p, v] as const));
  it(`${cases.length} cases: never throws; good ones parse to the value; bad strings name the position; non-strings untouched`, () => {
    const failures: string[] = [];
    let ran = 0;
    for (const [id, p, v] of cases) {
      const args = reaching(p.tool, p.path);
      const made = v.make(p, at(args, p.path), args);
      if (!made) continue;
      ran++;
      const given = put(args, p.path, made.value);
      let r: ReturnType<typeof objectArgs>;
      try {
        r = objectArgs(p.tool.inputSchema as unknown as Schema, given);
      } catch (e) {
        failures.push(`${id}: threw ${(e as Error).message}`);
        continue;
      }
      if (v.nonString) {
        if (r.problem || r.notes.length || JSON.stringify(r.args) !== JSON.stringify(given)) failures.push(`${id}: touched a non-string`);
      } else if (v.good) {
        if (r.problem) failures.push(`${id}: refused (${r.problem})`);
        else if (JSON.stringify(at(r.args, p.path)) !== JSON.stringify(made.expect)) failures.push(`${id}: parsed to ${JSON.stringify(at(r.args, p.path)).slice(0, 80)}`);
        else if (!r.notes.some((n) => n.startsWith(`${lab(p.path)} was JSON text`))) failures.push(`${id}: no note`);
        else if (JSON.stringify(given) === JSON.stringify(r.args)) failures.push(`${id}: input not copied`);
      } else if (!r.problem || !r.problem.includes(lab(p.path))) failures.push(`${id}: not refused by name (${r.problem})`);
    }
    expect(failures).toEqual([]);
    expect(ran).toBeGreaterThan(usable.length * 20);
  });

  it("__proto__ / constructor keys in JSON text do not pollute and do not break the walk", () => {
    for (const p of usable.filter((q) => q.kind === "object")) {
      const args = reaching(p.tool, p.path);
      const v = at(args, p.path) as Record<string, unknown>;
      const text = `{"__proto__": {"polluted": 1}, "constructor": {"prototype": {"polluted": 2}}${Object.keys(v).length ? "," : ""}${JSON.stringify(v).slice(1)}`;
      const r = objectArgs(p.tool.inputSchema as unknown as Schema, put(args, p.path, text));
      expect(r.problem).toBeUndefined();
      expect(({} as Record<string, unknown>).polluted).toBeUndefined();
      expect(Object.getPrototypeOf(at(r.args, p.path))).toBe(Object.prototype);
    }
  });

  it("does not mutate the caller's args", () => {
    for (const p of usable) {
      const args = put(reaching(p.tool, p.path), p.path, JSON.stringify(at(reaching(p.tool, p.path), p.path)));
      const before = JSON.stringify(args);
      objectArgs(p.tool.inputSchema as unknown as Schema, args);
      expect(JSON.stringify(args)).toBe(before);
    }
  });
});

let engine: FakeEngine;
let client: Awaited<ReturnType<typeof connectLive>>["client"];
let close: () => Promise<void>;
const elicited: ElicitRequest[] = [];
beforeAll(async () => {
  engine = await FakeEngine.start({ GetPoidObject: { result: null } });
  ({ client, close } = await connectLive(
    { url: engine.url, write: true, destructive: true, v10TimeoutS: 0.05 },
    { settleMs: 0 },
    { elicit: "accept", elicited },
  ));
});
afterAll(async () => {
  await close();
  await engine.close();
});

async function quiet() {
  for (let seen = -1; seen !== engine.received.length; ) {
    seen = engine.received.length;
    await new Promise((r) => setTimeout(r, 20));
  }
}
async function run(tool: string, args: Record<string, unknown>) {
  await quiet();
  const mark = engine.received.length;
  const r = await client.callTool({ name: tool, arguments: args });
  const text = (r.content as { text: string }[])[0]?.text ?? "";
  await quiet();
  const wire = engine.received.slice(mark).filter((x) => x.method === tool).map((x) => x.params);
  return { isError: r.isError === true, text, wire };
}

describe("live server: every position x every variant (read and write paths)", () => {
  it(
    "each call is an isError naming the reason with nothing on the wire, or the same as the parsed value; never an empty success",
    async () => {
      const failures: string[] = [];
      const tally = { cases: 0, refused: 0, parsed: 0, read: 0, write: 0, reachedEngine: 0 };
      for (const p of usable) {
        const args = reaching(p.tool, p.path);
        const value = at(args, p.path);
        const baseline = await run(p.tool.name, args);
        if (baseline.wire.length) tally.reachedEngine++;
        for (const v of VARIANTS) {
          const made = v.make(p, value, args);
          if (!made) continue;
          tally.cases++;
          tally[p.tool.annotations?.readOnlyHint ? "read" : "write"]++;
          const id = `${p.tool.name} ${lab(p.path)} / ${v.name}`;
          const r = await run(p.tool.name, put(args, p.path, made.value));
          if (!r.isError && r.text.trim() === "") failures.push(`${id}: empty success`);
          if (v.good) {
            tally.parsed++;
            const ref = await run(p.tool.name, put(args, p.path, made.expect));
            if (r.isError !== ref.isError) failures.push(`${id}: isError ${r.isError}, parsed value ${ref.isError}: ${r.text.slice(0, 120)}`);
            if (JSON.stringify(r.wire) !== JSON.stringify(ref.wire)) failures.push(`${id}: wire differs from the parsed value's`);
            if (!r.text.includes(`${lab(p.path)} was JSON text`)) failures.push(`${id}: no note in the answer`);
          } else {
            tally.refused++;
            if (!r.isError) failures.push(`${id}: success`);
            if (r.wire.length) failures.push(`${id}: reached the engine`);
            if (!v.nonString && !r.text.includes(lab(p.path))) failures.push(`${id}: position not named: ${r.text.slice(0, 120)}`);
            if (v.nonString && !/Invalid arguments/.test(r.text)) failures.push(`${id}: no reason: ${r.text.slice(0, 120)}`);
          }
        }
      }
      console.log("[review] live fuzz", JSON.stringify(tally));
      expect(failures).toEqual([]);
      expect(tally.cases).toBeGreaterThan(usable.length * 20);
      expect(tally.reachedEngine / usable.length).toBeGreaterThanOrEqual(0.5);
    },
    300_000,
  );

  it("huge JSON text (an array of 5000 items, a 1 MB string) behaves as the parsed value", async () => {
    const arr = usable.find((p) => p.kind === "array" && p.path.length === 1)!;
    const obj = usable.find((p) => p.kind === "object" && (stringLeaf(at(reaching(p.tool, p.path), p.path))?.length ?? 0) > 0)!;
    expect(arr && obj).toBeTruthy();
    const a1 = reaching(arr.tool, arr.path);
    const big = Array.from({ length: 5000 }, () => structuredClone((at(a1, arr.path) as unknown[])[0]));
    const o1 = reaching(obj.tool, obj.path);
    const ov = structuredClone(at(o1, obj.path)) as Record<string, unknown>;
    const leaf = stringLeaf(ov)!;
    at(ov, leaf.slice(0, -1))[leaf.at(-1)!] = "y".repeat(1_000_000);
    for (const [p, args, v] of [
      [arr, a1, big],
      [obj, o1, ov],
    ] as const) {
      const text = await run(p.tool.name, put(args, p.path, JSON.stringify(v)));
      const ref = await run(p.tool.name, put(args, p.path, v));
      expect(text.isError, text.text.slice(0, 200)).toBe(ref.isError);
      expect(JSON.stringify(text.wire)).toBe(JSON.stringify(ref.wire));
      expect(text.text.length).toBeGreaterThan(0);
    }
  }, 60_000);

  it("several positions in one call: all bad -> refused, nothing sent; all JSON text -> one note each, same wire", async () => {
    const byTool = new Map<GeneratedTool, Pos[]>();
    for (const p of usable.filter((q) => q.path.length === 1)) byTool.set(p.tool, [...(byTool.get(p.tool) ?? []), p]);
    const multi = [...byTool.entries()].filter(([, ps]) => ps.length >= 2);
    let checked = 0;
    for (const [tool, ps] of multi) {
      let args = reaching(tool, ps[0].path);
      for (const p of ps) if (args[p.path[0] as string] === undefined) args = { ...args, [p.path[0]]: at(reaching(tool, p.path), p.path) };
      let bad = args;
      let text = args;
      for (const p of ps) {
        bad = put(bad, p.path, "not json");
        text = put(text, p.path, JSON.stringify(at(args, p.path)));
      }
      const b = await run(tool.name, bad);
      expect(b.isError).toBe(true);
      expect(b.wire).toEqual([]);
      const t = await run(tool.name, text);
      const ref = await run(tool.name, args);
      expect(t.isError).toBe(ref.isError);
      expect(JSON.stringify(t.wire)).toBe(JSON.stringify(ref.wire));
      for (const p of ps) expect(t.text).toContain(`${lab(p.path)} was JSON text`);
      checked++;
    }
    console.log("[review] multi-position tools", checked);
    expect(checked).toBeGreaterThan(0);
  });

  it("a destructive call's confirmation shows the parsed arguments, not the JSON text", async () => {
    const destructive = usable.filter((p) => methodOf(p.tool.name)["x-stpSafety"] === "destructive");
    let shown = 0;
    for (const p of destructive) {
      const args = reaching(p.tool, p.path);
      elicited.length = 0;
      await run(p.tool.name, put(args, p.path, JSON.stringify(at(args, p.path))));
      if (elicited.length === 0) continue; // refused before the confirmation (a context check)
      const msg = String(elicited[0].params.message);
      const parsedArgs = JSON.stringify(args);
      expect(msg.includes(parsedArgs.slice(0, 600)) || msg.includes(parsedArgs), `${p.tool.name} ${lab(p.path)}: ${msg.slice(0, 300)}`).toBe(true);
      shown++;
    }
    console.log("[review] destructive positions", destructive.length, "confirmations seen", shown);
  });
});

describe("write mode off: JSON text at a write position is refused for the mode, before it is read", () => {
  it("every write/destructive position", async () => {
    const e2 = await FakeEngine.start();
    const c2 = await connectLive({ url: e2.url }, { settleMs: 0 });
    try {
      const writes = usable.filter((p) => !p.tool.annotations?.readOnlyHint);
      expect(writes.length).toBeGreaterThan(0);
      for (const p of writes) {
        const args = reaching(p.tool, p.path);
        const mark = e2.received.length;
        for (const value of [JSON.stringify(at(args, p.path)), "not json"]) {
          const r = await call(c2.client, p.tool.name, put(args, p.path, value));
          expect(r.isError, `${p.tool.name}: ${r.text}`).toBe(true);
          expect(r.text).not.toContain("was JSON text");
          expect(r.text.trim().length).toBeGreaterThan(0);
        }
        await new Promise((r) => setTimeout(r, 20));
        expect(e2.received.slice(mark).filter((x) => x.method === p.tool.name)).toEqual([]);
      }
    } finally {
      await c2.close();
      await e2.close();
    }
  }, 60_000);
});

describe("STP-1474 widened: concurrency and reconnects", () => {
  it("100 concurrent requests and 30 concurrent informs: each frame well-formed, each cookie once, each answer its own", async () => {
    const e3 = await FakeEngine.start({
      GetPoidObject: (p) => ({ result: { poid: p.poid }, delayMs: Math.floor(Math.random() * 30) }),
    });
    const c3 = await connectLive({ url: e3.url, write: true }, { settleMs: 0 });
    try {
      await call(c3.client, "live_status");
      // an inform write tool from the contract with no required params beyond what a sample gives
      const inform = tools.find((t) => methodOf(t.name)["x-stpInform"] && methodOf(t.name)["x-stpSafety"] === "write");
      const poids = Array.from({ length: 100 }, (_, i) => `p${i}-${"é😀".repeat(i % 5)}`);
      const reads = poids.map((poid) => call(c3.client, "GetPoidObject", { poid }));
      const informs = inform
        ? Array.from({ length: 30 }, (_, i) => {
            // every top-level property sampled (the rules need some the schema leaves optional, e.g. location)
            const root = res(inform, inform.inputSchema as unknown as Schema)!;
            const a: Record<string, unknown> = {};
            for (const [n, c] of Object.entries(root.properties as Record<string, Schema>)) a[n] = sample(inform, c);
            // half of them as JSON text, so the parse runs under concurrency too
            for (const [n, v] of Object.entries(a)) if (i % 2 && isPlain(v)) a[n] = JSON.stringify(v);
            return c3.client.callTool({ name: inform.name, arguments: a });
          })
        : [];
      const answers = await Promise.all(reads);
      const informResults = await Promise.all(informs);
      expect(answers.every((a) => !a.isError)).toBe(true);
      expect(answers.map((a) => a.body.answer.poid)).toEqual(poids);
      for (const r of informResults) expect((r.content as { text: string }[])[0].text.trim().length).toBeGreaterThan(0);
      if (inform) expect(informResults.filter((r) => r.isError).map((r) => (r.content as { text: string }[])[0].text.slice(0, 200))).toEqual([]);
      await new Promise((r) => setTimeout(r, 100));
      expect(e3.malformed).toEqual([]);
      const reqs = e3.received.filter((r) => r.wire === "request");
      expect(new Set(reqs.map((r) => r.cookie)).size).toBe(reqs.length);
      if (inform) expect(e3.received.filter((r) => r.method === inform.name)).toHaveLength(30);
      console.log("[review] concurrency", { requests: reqs.length, informsOnWire: e3.received.filter((r) => r.wire === "inform").length, inform: inform?.name });
    } finally {
      await c3.close();
      await e3.close();
    }
  }, 60_000);

  it("connection dropped with 40 requests in flight: every call ends in an answer or an isError with a reason", async () => {
    const e4 = await FakeEngine.start({ GetPoidObject: (p) => ({ result: { poid: p.poid }, delayMs: 200 }) });
    const c4 = await connectLive({ url: e4.url, timeoutS: 2 }, { settleMs: 0 });
    try {
      await call(c4.client, "live_status");
      const inflight = Array.from({ length: 40 }, (_, i) => call(c4.client, "GetPoidObject", { poid: `d${i}` }));
      await new Promise((r) => setTimeout(r, 50));
      e4.dropConnections();
      const done = await Promise.all(inflight);
      for (const d of done) {
        expect(d.text.trim().length).toBeGreaterThan(0);
        if (!d.isError) expect(d.body.answer).toBeTruthy();
      }
      const after = await call(c4.client, "GetPoidObject", { poid: "after" });
      expect(after.isError, after.text).toBe(false);
      const regs = e4.received.filter((r) => r.method === "Register");
      expect(regs.length).toBeGreaterThanOrEqual(2);
      expect(regs.at(-1)!.params.sessionId).toBe(regs[0].params.sessionId ?? "FAKE-SESSION");
      console.log("[review] drop", { errors: done.filter((d) => d.isError).length, answered: done.filter((d) => !d.isError).length, registers: regs.length });
    } finally {
      await c4.close();
      await e4.close();
    }
  }, 30_000);
});
