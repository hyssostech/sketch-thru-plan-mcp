import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";
import type { JsonSchemaType } from "@modelcontextprotocol/sdk/validation";
import { exclusionReason, generateTools, loadContract, type GeneratedTool } from "stp-mcp-contract-tools";
import { connectLive, FakeEngine } from "./fake-engine.js";

/**
 * STP-1473 classes B, C and D: a string where the contract puts an object, or an array of objects.
 * Every such position - a top-level param, a property nested in one, an array item - is generated from
 * the contract's own schemas, so a param added upstream is covered without an edit here. The judge is a
 * stub engine: what reaches its socket, and the same call made with the parsed value.
 *
 *  B. a string that is not JSON: refused, the position named, and nothing for that method reaches the engine;
 *  C. JSON text of the expected kind: the same outcome and the same params on the wire as the parsed value,
 *     and the answer says it parsed the text;
 *  D. JSON text of the other kind (an array where an object goes, or the reverse): refused like B.
 */

type Schema = Record<string, unknown>;
type Step = string | number;
interface Position {
  tool: GeneratedTool;
  path: Step[];
  kind: "object" | "array";
}

const contract = loadContract();
const tools = generateTools(contract).tools.filter((t) => !exclusionReason(contract.methods.find((m) => m.name === t.name)!));

const resolve = (tool: GeneratedTool, s: Schema | undefined): Schema | undefined => {
  if (s === undefined) return undefined;
  const ref = s.$ref as string | undefined;
  if (ref) return resolve(tool, (tool.inputSchema.$defs as Record<string, Schema>)[ref.replace("#/$defs/", "")]);
  const all = s.allOf as Schema[] | undefined;
  if (all) {
    const parts = all.map((p) => resolve(tool, p)!);
    return {
      type: "object",
      properties: Object.assign({}, ...parts.map((p) => p.properties ?? {})),
      required: parts.flatMap((p) => (p.required as string[]) ?? []),
    };
  }
  return s;
};
/** The contract's object nodes: typed object, or (in a contract still missing the type) with properties. */
const isObject = (s: Schema | undefined) => s !== undefined && (s.type === "object" || s.properties !== undefined);
const isArrayOfObjects = (tool: GeneratedTool, s: Schema | undefined) =>
  s !== undefined && s.type === "array" && isObject(resolve(tool, s.items as Schema));

/** A value valid against `s`, with every required property; `extra` adds optional ones on the way to a position. */
function sample(tool: GeneratedTool, schema: Schema | undefined, depth = 0): unknown {
  const s = resolve(tool, schema) ?? {};
  if (s.enum) return (s.enum as unknown[])[0];
  if (s.oneOf) return sample(tool, (s.oneOf as Schema[])[0], depth);
  if (isObject(s)) {
    const out: Record<string, unknown> = {};
    for (const name of (s.required as string[] | undefined) ?? []) out[name] = sample(tool, (s.properties as Record<string, Schema>)[name], depth + 1);
    return out;
  }
  if (s.type === "array") return depth > 4 ? [] : [sample(tool, s.items as Schema, depth + 1)];
  if (s.type === "string") return s.format === "date-time" ? "2026-01-01T00:00:00Z" : "x";
  if (s.type === "integer" || s.type === "number") return (s.minimum as number | undefined) ?? 1;
  if (s.type === "boolean") return false;
  return "x";
}

/** Every object or array-of-object position in a tool's params, to `maxDepth` levels. */
function positions(tool: GeneratedTool, maxDepth = 3): Position[] {
  const out: Position[] = [];
  const walk = (schema: Schema | undefined, path: Step[], seen: Set<string>) => {
    if (path.length > maxDepth || schema === undefined) return;
    const ref = schema.$ref as string | undefined;
    if (ref && seen.has(ref)) return;
    const next = ref ? new Set([...seen, ref]) : seen;
    const s = resolve(tool, schema)!;
    if (isObject(s)) {
      if (path.length > 0) out.push({ tool, path, kind: "object" });
      for (const [name, p] of Object.entries((s.properties as Record<string, Schema>) ?? {})) walk(p, [...path, name], next);
    } else if (isArrayOfObjects(tool, s)) {
      out.push({ tool, path, kind: "array" });
      walk(s.items as Schema, [...path, 0], next);
    }
  };
  walk(tool.inputSchema as unknown as Schema, [], new Set());
  return out;
}

/** The tool's args with every required param, plus the chain of values down to `path` (each a sample). */
function argsReaching(tool: GeneratedTool, path: Step[]): Record<string, unknown> {
  const root = sample(tool, tool.inputSchema as unknown as Schema) as Record<string, unknown>;
  let holder: Record<string | number, unknown> = root;
  let schema: Schema = tool.inputSchema as unknown as Schema;
  for (const step of path) {
    const s = resolve(tool, schema)!;
    const child = (typeof step === "number" ? s.items : (s.properties as Record<string, Schema>)[step]) as Schema;
    if (holder[step] === undefined) holder[step] = sample(tool, child);
    if (typeof step === "number" && (holder as unknown as unknown[]).length === 0) (holder as unknown as unknown[]).push(sample(tool, child));
    holder = holder[step] as Record<string | number, unknown>;
    schema = child;
  }
  return root;
}

const at = (args: Record<string, unknown>, path: Step[]) => path.reduce<unknown>((v, k) => (v as Record<string | number, unknown>)[k], args);
function withValue(args: Record<string, unknown>, path: Step[], value: unknown): Record<string, unknown> {
  const copy = structuredClone(args);
  const parent = path.slice(0, -1).reduce<unknown>((v, k) => (v as Record<string | number, unknown>)[k], copy) as Record<string | number, unknown>;
  parent[path.at(-1)!] = value;
  return copy;
}
const label = (path: Step[]) => path.map((s, i) => (typeof s === "number" ? `[${s}]` : i === 0 ? s : `.${s}`)).join("");

const all = tools.flatMap((t) => positions(t));
const ajv = new AjvJsonSchemaValidator();

let engine: FakeEngine;
let client: Awaited<ReturnType<typeof connectLive>>["client"];
let close: () => Promise<void>;
beforeAll(async () => {
  engine = await FakeEngine.start({ GetPoidObject: { result: null } });
  ({ client, close } = await connectLive(
    { url: engine.url, write: true, destructive: true, v10TimeoutS: 0.05 },
    { settleMs: 0 },
    { elicit: "accept" },
  ));
});
afterAll(async () => {
  await close();
  await engine.close();
});

async function run(tool: string, args: Record<string, unknown>) {
  const mark = engine.received.length;
  const res = await client.callTool({ name: tool, arguments: args });
  const text = (res.content as { text: string }[])[0].text;
  // An inform has no answer, so its frame can reach the stub after the call returns: wait until the socket is quiet.
  for (let seen = -1; seen !== engine.received.length; ) {
    seen = engine.received.length;
    await new Promise((r) => setTimeout(r, 25));
  }
  const wire = engine.received.slice(mark).filter((r) => r.method === tool).map((r) => r.params);
  return { isError: res.isError === true, text, wire };
}

describe("positions generated from the contract", () => {
  it("cover top-level objects, nested objects and arrays of objects", () => {
    expect(all.filter((p) => p.path.length === 1 && p.kind === "object").length).toBeGreaterThanOrEqual(15);
    expect(all.filter((p) => p.path.length === 1 && p.kind === "array").length).toBeGreaterThanOrEqual(5);
    expect(all.filter((p) => p.path.length > 1).length).toBeGreaterThanOrEqual(10);
  });

  it("each reaching sample is valid against the tool's own schema (the harness builds real calls)", () => {
    const invalid = all
      .map((p) => ({ p, check: ajv.getValidator(p.tool.inputSchema as JsonSchemaType)(argsReaching(p.tool, p.path)) }))
      .filter((x) => !x.check.valid)
      .map((x) => `${x.p.tool.name} ${label(x.p.path)}: ${x.check.errorMessage}`);
    expect(invalid).toEqual([]);
  });
});

describe("a string where an object or an array of objects goes", () => {
  it.each(all.map((p) => [`${p.tool.name} ${label(p.path)} (${p.kind})`, p] as const))("%s", async (_, p) => {
    const args = argsReaching(p.tool, p.path);
    const value = at(args, p.path);
    const name = p.tool.name;

    // B: not JSON at all
    const plain = await run(name, withValue(args, p.path, "a description, not JSON"));
    expect(plain.isError, plain.text).toBe(true);
    expect(plain.text).toContain(label(p.path));
    expect(plain.wire).toEqual([]);

    // D: JSON text of the other kind
    const other = await run(name, withValue(args, p.path, p.kind === "object" ? "[]" : "{}"));
    expect(other.isError, other.text).toBe(true);
    expect(other.text).toContain(label(p.path));
    expect(other.wire).toEqual([]);

    // C: JSON text of the expected kind behaves as the parsed value, and says so
    const parsed = await run(name, args);
    const text = await run(name, withValue(args, p.path, JSON.stringify(value)));
    expect(text.isError, text.text).toBe(parsed.isError);
    expect(text.wire).toEqual(parsed.wire);
    expect(text.text).toMatch(new RegExp(`${label(p.path).replace(/[[\].]/g, "\\$&")} was JSON text`));
  });

  it("the parsed-value calls reach the engine for most positions (the comparison has teeth)", async () => {
    let reached = 0;
    for (const p of all) if ((await run(p.tool.name, argsReaching(p.tool, p.path))).wire.length > 0) reached++;
    expect(reached / all.length).toBeGreaterThanOrEqual(0.5);
  });
});
