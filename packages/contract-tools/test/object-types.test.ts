import { describe, expect, it } from "vitest";
import { generateTools, loadContract } from "../src/index.js";

/**
 * STP-1473 class A: JSON Schema applies `properties` to objects only, so a node that has `properties`
 * but no `"type": "object"` accepts a string, and a string reaches the engine where an object belongs.
 * Every such node in every generated tool schema (and its $defs) must allow objects only.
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

const { tools } = generateTools(loadContract());

describe("object-typed schema nodes", () => {
  const withProperties = tools.flatMap((t) =>
    [...nodes(t.inputSchema, t.name)].filter(([, n]) => n.properties !== undefined && n.$ref === undefined),
  );

  it("are found in the generated tools (the walk sees nested and $defs nodes)", () => {
    // Each tool's inputSchema is one; the contract's component schemas add more under $defs.
    expect(withProperties.length).toBeGreaterThan(tools.length);
    expect(withProperties.some(([p]) => p.includes(".$defs."))).toBe(true);
  });

  it('every node with properties is "type": "object", so a string is refused', () => {
    const untyped = [...new Set(withProperties.filter(([, n]) => !objectOnly(n)).map(([p]) => p.replace(/^[^.]+/, "")))];
    expect(untyped).toEqual([]);
  });
});
