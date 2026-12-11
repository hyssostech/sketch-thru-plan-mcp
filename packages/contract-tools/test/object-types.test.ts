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
 *
 * Review r4: `unevaluatedProperties` and `dependentSchemas` are object keywords too; the tool walk now
 * reaches every subschema position; and a `$ref` beside object keywords passes only when its local target
 * is `"type": "object"`. Still out of scope by design: a param of an undispatched method (no tool exists).
 */

type Node = Record<string, unknown>;

/**
 * Review r4: the walk descended into a few keywords only, so an object-shaped node under `if`/`then`/`else`,
 * `prefixItems`, `contains`, `dependentSchemas`, `contentSchema` and the like went unseen. It now descends
 * into every JSON Schema 2020-12 keyword that holds a subschema (and draft-07 `definitions`/`additionalItems`).
 */
const SUBSCHEMA_MAPS = ["properties", "patternProperties", "dependentSchemas", "$defs", "definitions"];
const SUBSCHEMAS = [
  "items", "prefixItems", "additionalItems", "contains", "unevaluatedItems",
  "additionalProperties", "unevaluatedProperties", "propertyNames",
  "allOf", "anyOf", "oneOf", "not", "if", "then", "else", "contentSchema",
];

function* nodes(schema: unknown, path: string): Generator<[string, Node]> {
  if (Array.isArray(schema)) {
    for (const [i, s] of schema.entries()) yield* nodes(s, `${path}[${i}]`);
    return;
  }
  if (schema === null || typeof schema !== "object") return;
  const node = schema as Node;
  yield [path, node];
  for (const [key, value] of Object.entries(node)) {
    if (SUBSCHEMA_MAPS.includes(key) && isMap(value)) {
      for (const [name, s] of Object.entries(value as Record<string, unknown>)) yield* nodes(s, `${path}.${key}.${name}`);
    } else if (SUBSCHEMAS.includes(key)) {
      yield* nodes(value, `${path}.${key}`);
    }
  }
}

const isMap = (v: unknown) => v !== null && typeof v === "object" && !Array.isArray(v);
const isSchema = (v: unknown) => typeof v === "boolean" || isMap(v);

/** The node a local `#/...` JSON pointer names in `root`, or undefined. */
function target(root: unknown, ref: string): unknown {
  if (!ref.startsWith("#/")) return undefined;
  let at: unknown = root;
  for (const raw of ref.slice(2).split("/")) {
    const key = decodeURIComponent(raw).replace(/~1/g, "/").replace(/~0/g, "~");
    if (!isMap(at)) return undefined;
    at = (at as Node)[key];
  }
  return at;
}

/**
 * The node allows objects only: it says `"type": "object"`, or (review r4) it has a local `$ref` whose
 * target, followed through further refs, says so. In 2020-12 a `$ref` applies alongside its siblings, so
 * `{ $ref, properties }` refuses a string exactly when the target does. An unresolvable ref is not enough.
 */
function objectOnly(n: Node, root: unknown): boolean {
  const seen = new Set<unknown>();
  for (let at: unknown = n; isMap(at) && !seen.has(at); ) {
    seen.add(at);
    const node = at as Node;
    if (node.type === "object") return true;
    if (typeof node.$ref !== "string") return false;
    at = target(root, node.$ref);
  }
  return false;
}

/** A node that uses a keyword JSON Schema applies to objects only. */
const objectShaped = (n: Node) =>
  isMap(n.properties) ||
  isMap(n.patternProperties) ||
  isMap(n.dependentRequired) ||
  isMap(n.dependentSchemas) ||
  Array.isArray(n.required) ||
  isSchema(n.additionalProperties) ||
  isSchema(n.unevaluatedProperties) ||
  isSchema(n.propertyNames) ||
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
    [...anyObjectShaped(region, name)]
      .filter(([, n]) => !objectOnly(n, c))
      .map(([p, n]) => `${p} (type: ${JSON.stringify(n.type)})`),
  );

/** The object-shaped nodes of every generated tool's input schema that allow more than objects. */
const toolNotObject = (ts: Array<{ name: string; inputSchema: unknown }>) =>
  ts.flatMap((t) => [...nodes(t.inputSchema, t.name)].filter(([, n]) => objectShaped(n) && !objectOnly(n, t.inputSchema)));

const contract = loadContract();
const { tools } = generateTools(contract);

describe("object-typed schema nodes", () => {
  const shaped = tools.flatMap((t) => [...nodes(t.inputSchema, t.name)].filter(([, n]) => objectShaped(n)));

  it("are found in the generated tools (the walk sees nested and $defs nodes)", () => {
    // Each tool's inputSchema is one; the contract's component schemas add more under $defs.
    expect(shaped.length).toBeGreaterThan(tools.length);
    expect(shaped.some(([p]) => p.includes(".$defs."))).toBe(true);
  });

  it('every object-shaped node is "type": "object" (or a $ref to one), so a string is refused', () => {
    expect([...new Set(toolNotObject(tools).map(([p]) => p.replace(/^[^.]+/, "")))]).toEqual([]);
  });
});

describe("object-typed schema nodes in the contract's components, results and events", () => {
  it("each region is there and holds schemas", () => {
    expect(contract.methods.filter((m) => m.result !== undefined).length).toBeGreaterThan(20);
    expect(contract["x-stpEvents"]?.length ?? 0).toBeGreaterThan(20);
    expect([...anyObjectShaped(regions(contract).components, "components")].length).toBeGreaterThan(10);
  });

  it('every object-shaped node is "type": "object" (or a $ref to one)', () => {
    expect(notObject(contract)).toEqual([]);
  });

  // The guard itself: each object keyword with a missing or wrong type, planted in each region and in
  // a tool input, at every subschema position, is caught.
  const BAD_TYPES: unknown[] = [undefined, "string", "array", ["object", "null"], ["string", "null"], "Object"];
  const SHAPES: Record<string, Node> = {
    properties: { properties: { a: { type: "string" } } },
    required: { required: ["a"] },
    "additionalProperties (schema)": { additionalProperties: { type: "string" } },
    "additionalProperties: false": { additionalProperties: false },
    "unevaluatedProperties: false": { unevaluatedProperties: false },
    "unevaluatedProperties (schema)": { unevaluatedProperties: { type: "string" } },
    patternProperties: { patternProperties: { "^a": { type: "string" } } },
    propertyNames: { propertyNames: { pattern: "^a" } },
    minProperties: { minProperties: 1 },
    maxProperties: { maxProperties: 3 },
    dependentRequired: { dependentRequired: { a: ["b"] } },
    dependentSchemas: { dependentSchemas: { a: { required: ["b"], type: "object" } } },
  };
  // Where the bad node sits. Each wrapper is itself well typed, so the planted node is the one finding.
  const str = { type: "string" };
  const PLACES: Record<string, (s: Node) => Node> = {
    "the top": (s) => s,
    properties: (s) => ({ type: "object", properties: { x: s } }),
    patternProperties: (s) => ({ type: "object", patternProperties: { "^x": s } }),
    additionalProperties: (s) => ({ type: "object", additionalProperties: s }),
    unevaluatedProperties: (s) => ({ type: "object", unevaluatedProperties: s }),
    dependentSchemas: (s) => ({ type: "object", dependentSchemas: { x: s } }),
    propertyNames: (s) => ({ type: "object", propertyNames: s }),
    $defs: (s) => ({ ...str, $defs: { x: s } }),
    definitions: (s) => ({ ...str, definitions: { x: s } }),
    items: (s) => ({ type: "array", items: s }),
    prefixItems: (s) => ({ type: "array", prefixItems: [str, s] }),
    "additionalItems (draft-07)": (s) => ({ type: "array", items: [str], additionalItems: s }),
    contains: (s) => ({ type: "array", contains: s }),
    unevaluatedItems: (s) => ({ type: "array", unevaluatedItems: s }),
    allOf: (s) => ({ allOf: [str, s] }),
    anyOf: (s) => ({ anyOf: [str, s] }),
    oneOf: (s) => ({ oneOf: [str, s] }),
    not: (s) => ({ not: s }),
    if: (s) => ({ if: s }),
    then: (s) => ({ if: str, then: s }),
    else: (s) => ({ if: str, else: s }),
    contentSchema: (s) => ({ ...str, contentMediaType: "application/json", contentSchema: s }),
    "three levels down": (s) => ({ type: "array", items: { anyOf: [{ if: str, then: { type: "object", properties: { x: s } } }] } }),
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
  /** The findings once `schema` is planted in `where` (plus any extra component schemas). */
  const findings = (where: string, schema: Node, extra: Record<string, Node> = {}) => {
    const copy = JSON.parse(JSON.stringify(contract));
    Object.assign(copy.components.schemas, extra);
    PLANT[where](copy, schema);
    return where === "tool input"
      ? toolNotObject(generateTools(copy).tools).filter(([p]) => p.includes(".planted"))
      : notObject(copy);
  };

  for (const where of Object.keys(PLANT)) {
    for (const [shape, base] of Object.entries(SHAPES)) {
      for (const type of BAD_TYPES) {
        it(`catches ${shape} with a ${type === undefined ? "missing" : JSON.stringify(type)} type planted in ${where}`, () => {
          const planted: Node = structuredClone(base);
          if (type !== undefined) planted.type = type;
          expect(findings(where, planted).length).toBe(1);
        });
      }
      for (const [place, wrap] of Object.entries(PLACES)) {
        it(`catches an untyped ${shape} under ${place} in ${where}`, () => {
          expect(findings(where, wrap(structuredClone(base))).length).toBe(1);
        });
      }
    }

    // $ref beside object keywords (review r4): the target's type decides. Tool inputs see `#/$defs/`,
    // the raw contract `#/components/schemas/`; the generator rewrites one into the other.
    const ref = (name: string) => `#/components/schemas/${name}`;
    const extra = { __obj: { type: "object" }, __str: { type: "string" }, __via: { $ref: ref("__obj") } };
    const REFS: Array<[string, Node, Record<string, Node>, number]> = [
      ["a $ref to a non-object beside properties is caught", { $ref: ref("__str"), properties: { a: str } }, extra, 1],
      ["a $ref to an object beside properties passes", { $ref: ref("__obj"), properties: { a: str } }, extra, 0],
      ["a $ref through a $ref to an object beside required passes", { $ref: ref("__via"), required: ["a"] }, extra, 0],
      ["a $ref to a non-object beside unevaluatedProperties is caught", { $ref: ref("__str"), unevaluatedProperties: false }, extra, 1],
      ["a $ref cycle beside properties is caught", { $ref: ref("__a"), properties: { a: str } }, { __a: { $ref: ref("__b") }, __b: { $ref: ref("__a") } }, 1],
    ];
    for (const [title, schema, defs, n] of REFS) {
      it(`${title} in ${where}`, () => {
        const found = findings(where, structuredClone(schema), defs);
        expect(found.length).toBe(n);
      });
    }
  }
});
