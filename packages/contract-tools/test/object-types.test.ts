import { describe, expect, it } from "vitest";
import { generateTools, loadContract } from "../src/index.js";
import type { Contract } from "../src/index.js";

/**
 * STP-1473 class A: JSON Schema applies `properties` to objects only, so a node that has `properties`
 * but no `"type": "object"` accepts a string, and a string reaches the engine where an object belongs.
 * Every such node in every generated tool schema (and its $defs) must allow objects only, and so must
 * every such node in the pinned contract's components, method results and x-stpEvents payloads, which
 * no tool input carries but which describe what the engine sends back. A missing type and a wrong type
 * (a string, an array, a type list) both fail.
 *
 * Review r2 (R2-3): `properties` is not the only keyword that applies to objects alone. A node with
 * `required` (a list of names), `additionalProperties`, `patternProperties`, `propertyNames`,
 * `minProperties`, `maxProperties` or `dependentRequired` and no object type also accepts a string, so
 * any of them makes a node object-shaped. (`required: true` on an OpenRPC param is not a schema keyword.)
 */

type Node = Record<string, unknown>;

function* nodes(schema: unknown, path: string): Generator<[string, Node]> {
  if (Array.isArray(schema)) {
    for (const [i, s] of schema.entries()) yield* nodes(s, `${path}[${i}]`);
    return;
  }
  if (schema === null || typeof schema !== "object") return;
  const node = schema as Node;
  yield [path, node];
  for (const [key, value] of Object.entries(node)) {
    if (key === "properties" || key === "$defs") {
      for (const [name, s] of Object.entries(value as Record<string, unknown>)) yield* nodes(s, `${path}.${key}.${name}`);
    } else if (["items", "anyOf", "oneOf", "allOf", "additionalProperties", "not"].includes(key)) {
      yield* nodes(value, `${path}.${key}`);
    }
  }
}

const objectOnly = (n: Node) => n.type === "object";

const isMap = (v: unknown) => v !== null && typeof v === "object" && !Array.isArray(v);
/** A node that uses a keyword JSON Schema applies to objects only. */
const objectShaped = (n: Node) =>
  isMap(n.properties) ||
  isMap(n.patternProperties) ||
  isMap(n.dependentRequired) ||
  Array.isArray(n.required) ||
  (n.additionalProperties !== undefined && (typeof n.additionalProperties === "boolean" || isMap(n.additionalProperties))) ||
  isMap(n.propertyNames) ||
  typeof n.minProperties === "number" ||
  typeof n.maxProperties === "number";

/** Every object-shaped node in a raw contract region, wherever it sits. */
function* anyObjectShaped(node: unknown, path: string): Generator<[string, Node]> {
  if (Array.isArray(node)) {
    for (const [i, s] of node.entries()) yield* anyObjectShaped(s, `${path}[${i}]`);
    return;
  }
  if (node === null || typeof node !== "object") return;
  const n = node as Node;
  if (objectShaped(n)) yield [path, n];
  for (const [key, value] of Object.entries(n)) yield* anyObjectShaped(value, `${path}.${key}`);
}

/** The contract regions no generated tool input covers. Each is walked on its own. */
function regions(c: Contract): Record<string, unknown> {
  return {
    components: c.components,
    "methods.result": c.methods.filter((m) => m.result !== undefined).map((m) => m.result),
    "x-stpEvents": c["x-stpEvents"],
  };
}

const notObject = (c: Contract) =>
  Object.entries(regions(c)).flatMap(([name, region]) =>
    [...anyObjectShaped(region, name)].filter(([, n]) => !objectOnly(n)).map(([p, n]) => `${p} (type: ${JSON.stringify(n.type)})`),
  );

/** The object-shaped nodes of every generated tool's input schema ($ref nodes take their target's type). */
const toolObjectNodes = (ts: Array<{ name: string; inputSchema: unknown }>) =>
  ts.flatMap((t) => [...nodes(t.inputSchema, t.name)].filter(([, n]) => objectShaped(n) && n.$ref === undefined));

const contract = loadContract();
const { tools } = generateTools(contract);

describe("object-typed schema nodes", () => {
  const withProperties = toolObjectNodes(tools);

  it("are found in the generated tools (the walk sees nested and $defs nodes)", () => {
    // Each tool's inputSchema is one; the contract's component schemas add more under $defs.
    expect(withProperties.length).toBeGreaterThan(tools.length);
    expect(withProperties.some(([p]) => p.includes(".$defs."))).toBe(true);
  });

  it('every object-shaped node is "type": "object", so a string is refused', () => {
    const untyped = [...new Set(withProperties.filter(([, n]) => !objectOnly(n)).map(([p]) => p.replace(/^[^.]+/, "")))];
    expect(untyped).toEqual([]);
  });
});

describe("object-typed schema nodes in the contract's components, results and events", () => {
  it("each region is there and holds schemas", () => {
    expect(contract.methods.filter((m) => m.result !== undefined).length).toBeGreaterThan(20);
    expect(contract["x-stpEvents"]?.length ?? 0).toBeGreaterThan(20);
    expect([...anyObjectShaped(regions(contract).components, "components")].length).toBeGreaterThan(10);
  });

  it('every object-shaped node is "type": "object"', () => {
    expect(notObject(contract)).toEqual([]);
  });

  // The guard itself: each object keyword with a missing or wrong type, planted in each region and in
  // a tool input, is caught.
  const BAD_TYPES: unknown[] = [undefined, "string", "array", ["object", "null"], ["string", "null"], "Object"];
  const SHAPES: Record<string, Node> = {
    properties: { properties: { a: { type: "string" } } },
    required: { required: ["a"] },
    "additionalProperties (schema)": { additionalProperties: { type: "string" } },
    "additionalProperties: false": { additionalProperties: false },
    patternProperties: { patternProperties: { "^a": { type: "string" } } },
    propertyNames: { propertyNames: { pattern: "^a" } },
    minProperties: { minProperties: 1 },
    maxProperties: { maxProperties: 3 },
    dependentRequired: { dependentRequired: { a: ["b"] } },
  };
  const PLANT: Record<string, (c: Contract & Record<string, any>, s: Node) => void> = {
    components: (c, s) => { (c.components as any).schemas.__planted = s; },
    "methods.result": (c, s) => { (c.methods.find((m) => m.result) as any).result.schema = s; },
    "x-stpEvents": (c, s) => { (c["x-stpEvents"] as any)[0].params = [{ name: "planted", schema: s }]; },
    "tool input": (c, s) => {
      const m = c.methods.find((x) => (x as any).params?.length && !(x as any)["x-engineDispatch"]) as any;
      m.params = [...m.params, { name: "planted", schema: s }];
    },
  };
  for (const [where, plant] of Object.entries(PLANT)) {
    for (const [shape, base] of Object.entries(SHAPES)) {
      for (const type of BAD_TYPES) {
        it(`catches ${shape} with a ${type === undefined ? "missing" : JSON.stringify(type)} type planted in ${where}`, () => {
          const copy = JSON.parse(JSON.stringify(contract));
          const planted: Node = structuredClone(base);
          if (type !== undefined) planted.type = type;
          plant(copy, planted);
          const found =
            where === "tool input"
              ? toolObjectNodes(generateTools(copy).tools).filter(([p, n]) => p.endsWith(".planted") && !objectOnly(n))
              : notObject(copy);
          expect(found.length).toBe(1);
        });
      }
    }
  }
});
