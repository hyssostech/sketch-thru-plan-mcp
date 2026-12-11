/**
 * STP-1473. A model often passes an object as its JSON text: `"location": "{\"lat\": 1, ...}"`. The engine
 * reads these params as objects; a string there is not applied, and an inform carries no answer to say so
 * (the report in STP-1473). So a string where the contract puts an object or an array is never sent as it is. Before the schema check, each such string is
 *  - parsed, when it is JSON text of the kind that goes there (an object, or an array), and the answer says so;
 *  - refused, naming the position, when it is not JSON or is the other kind.
 *
 * The positions come from the tool's own input schema ($ref into its $defs, allOf, properties, items). A node
 * with properties but no type is read as an object, so a contract pin from before the fix is covered too.
 * Only a position that is an object or an array and nothing else is touched: a node that also allows a
 * string (anyOf / oneOf, a type list) is left to the schema check. Nor are an additionalProperties object
 * or a $ref that recurs along its own path walked. None of these reaches an object today, and
 * test/review-stp-live-bugs.test.ts ("no position args.ts leaves unwalked") fails when a re-pin adds one.
 */

type Schema = Record<string, unknown>;
type Step = string | number;

export interface ObjectArgs {
  /** The args, with JSON text parsed where an object or array goes (a copy when anything changed). */
  args: Record<string, unknown>;
  /** One line per parsed position: `<label> was JSON text; parsed to an object`. */
  notes: string[];
  /** Why the args are refused: a string that is not JSON, or JSON of the other kind. */
  problem?: string;
}

const label = (path: Step[]) => path.map((s, i) => (typeof s === "number" ? `[${s}]` : i === 0 ? s : `.${s}`)).join("");
const isPlainObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

export function objectArgs(inputSchema: Schema, args: Record<string, unknown>): ObjectArgs {
  const defs = (inputSchema.$defs ?? {}) as Record<string, Schema>;
  const notes: string[] = [];
  let problem: string | undefined;

  const resolve = (s: Schema | undefined, seen: Set<string>): Schema | undefined => {
    if (!isPlainObject(s)) return undefined;
    const ref = s.$ref;
    if (typeof ref === "string") {
      if (seen.has(ref) || !ref.startsWith("#/$defs/")) return undefined;
      seen.add(ref);
      return resolve(defs[ref.slice("#/$defs/".length)], seen);
    }
    if (Array.isArray(s.allOf)) {
      const parts = s.allOf.map((p) => resolve(p as Schema, new Set(seen))).filter((p): p is Schema => p !== undefined);
      if (parts.some(kindOfIsObject)) {
        return { type: "object", properties: Object.assign({}, ...parts.map((p) => (p.properties as Schema) ?? {})) };
      }
    }
    return s;
  };
  const kindOfIsObject = (s: Schema) => s.type === "object" || (s.type === undefined && isPlainObject(s.properties));
  const kindOf = (s: Schema | undefined): "object" | "array" | undefined => {
    if (s === undefined || s.anyOf !== undefined || s.oneOf !== undefined) return undefined;
    if (kindOfIsObject(s)) return "object";
    if (s.type === "array") return "array";
    return undefined;
  };

  /** The value at `path` checked against `schema`; returns the (possibly parsed) value. */
  const walk = (schema: Schema | undefined, value: unknown, path: Step[], seen: Set<string>): unknown => {
    if (problem !== undefined) return value;
    const s = resolve(schema, seen);
    const kind = kindOf(s);
    if (s === undefined || kind === undefined) return value;
    let v = value;
    if (typeof v === "string" && path.length > 0) {
      const where = label(path);
      const wanted = kind === "object" ? "a JSON object" : "a JSON array";
      let parsed: unknown;
      try {
        parsed = JSON.parse(v);
      } catch {
        problem = `${where} must be ${wanted}, not a string (it is not JSON text). Nothing was sent to STP; pass the ${kind} itself.`;
        return value;
      }
      if (kind === "object" ? !isPlainObject(parsed) : !Array.isArray(parsed)) {
        problem = `${where} must be ${wanted}, not a string holding ${Array.isArray(parsed) ? "an array" : typeof parsed === "object" ? "an object" : `a JSON ${parsed === null ? "null" : typeof parsed}`}. Nothing was sent to STP.`;
        return value;
      }
      notes.push(`${where} was JSON text; parsed to an ${kind === "object" ? "object" : "array"} before the call.`);
      v = parsed;
    }
    if (kind === "object" && isPlainObject(v)) {
      const props = (s.properties ?? {}) as Record<string, Schema>;
      let out = v;
      for (const [name, child] of Object.entries(v)) {
        if (!(name in props)) continue;
        const next = walk(props[name], child, [...path, name], new Set(seen));
        if (next !== child) out = out === v ? { ...v, [name]: next } : Object.assign(out, { [name]: next });
      }
      return out;
    }
    if (kind === "array" && Array.isArray(v) && isPlainObject(s.items)) {
      let out = v;
      v.forEach((item, i) => {
        const next = walk(s.items as Schema, item, [...path, i], new Set(seen));
        if (next !== item) {
          if (out === v) out = [...v];
          out[i] = next;
        }
      });
      return out;
    }
    return v;
  };

  const out = walk(inputSchema, args, [], new Set()) as Record<string, unknown>;
  return { args: out, notes, ...(problem !== undefined ? { problem } : {}) };
}
