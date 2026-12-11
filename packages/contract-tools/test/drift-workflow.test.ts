import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * Review r2 (R2-1): a failed step skips the steps after it, so a reachability check placed after the
 * drift check (`--check`) never ran while drift was red. The reachability step must be the first step
 * of the `check` job that runs a script, and nothing may make it conditional.
 */

const WORKFLOW = fileURLToPath(new URL("../../../.github/workflows/contract-drift.yml", import.meta.url));
const REACHABLE = "node scripts/update-contract.mjs --check-reachable";
const DRIFT = "node scripts/update-contract.mjs --check";

type Step = { run?: string; conditional: boolean };

/** The steps of one job, read line by line (the workflow uses plain block YAML; no YAML parser here). */
function steps(yaml: string, job: string): Step[] {
  const lines = yaml.split("\n");
  const start = lines.findIndex((l) => l === `  ${job}:`);
  if (start < 0) return [];
  const end = lines.findIndex((l, i) => i > start && /^ {2}\S/.test(l));
  const out: Step[] = [];
  for (const l of lines.slice(start + 1, end < 0 ? undefined : end)) {
    const m = /^ {6}- (.*)$/.exec(l);
    if (m) out.push({ conditional: false });
    const body = (m ? m[1] : /^ {8}(.*)$/.exec(l)?.[1]) ?? "";
    const step = out.at(-1);
    if (!step) continue;
    const run = /^run:\s*(.*)$/.exec(body);
    if (run) step.run = run[1].trim();
    if (/^(if|continue-on-error):/.test(body)) step.conditional = true;
  }
  return out;
}

function problems(yaml: string): string[] {
  const s = steps(yaml, "check");
  const runs = s.filter((x) => x.run !== undefined);
  const reach = s.find((x) => x.run === REACHABLE);
  const out: string[] = [];
  if (!reach) return [`no step in the check job runs "${REACHABLE}"`];
  if (runs[0] !== reach) out.push(`the first script step is "${runs[0]?.run}", not the reachability check`);
  if (reach.conditional) out.push("the reachability step has an if or continue-on-error");
  if (!runs.some((x) => x.run === DRIFT)) out.push(`no step in the check job runs "${DRIFT}"`);
  return out;
}

const yaml = readFileSync(WORKFLOW, "utf8");

describe("contract-drift workflow: the reachability check runs first", () => {
  it("the committed workflow runs --check-reachable before --check, unconditionally", () => {
    expect(steps(yaml, "check").length).toBeGreaterThanOrEqual(4);
    expect(problems(yaml)).toEqual([]);
  });

  // The check itself: each way of breaking the order is caught.
  const reachStep = (y: string) => {
    const lines = y.split("\n");
    const i = lines.findIndex((l) => l.includes(REACHABLE));
    let a = i;
    while (!/^ {6}- /.test(lines[a])) a--;
    let b = i + 1;
    while (b < lines.length && /^ {8}/.test(lines[b])) b++;
    return { lines, a, b };
  };
  const BREAKS: Record<string, (y: string) => string> = {
    "the step removed": (y) => {
      const { lines, a, b } = reachStep(y);
      return [...lines.slice(0, a), ...lines.slice(b)].join("\n");
    },
    "the step moved after --check": (y) => {
      const { lines, a, b } = reachStep(y);
      const step = lines.slice(a, b);
      const rest = [...lines.slice(0, a), ...lines.slice(b)];
      const d = rest.findIndex((l) => l.includes(`run: ${DRIFT}`) && !l.includes("reachable")) + 1;
      return [...rest.slice(0, d), ...step, ...rest.slice(d)].join("\n");
    },
    "an if added to the step": (y) => {
      const { lines, a } = reachStep(y);
      return [...lines.slice(0, a + 1), "        if: false", ...lines.slice(a + 1)].join("\n");
    },
    "continue-on-error on the step": (y) => {
      const { lines, a } = reachStep(y);
      return [...lines.slice(0, a + 1), "        continue-on-error: true", ...lines.slice(a + 1)].join("\n");
    },
    "the step moved to another job": (y) => {
      const { lines, a, b } = reachStep(y);
      const step = lines.slice(a, b);
      const rest = [...lines.slice(0, a), ...lines.slice(b)];
      return [...rest, ...step].join("\n"); // appended to the last job (docs)
    },
  };
  for (const [label, brk] of Object.entries(BREAKS)) {
    it(`catches ${label}`, () => {
      const broken = brk(yaml);
      expect(broken).not.toBe(yaml);
      expect(problems(broken).length).toBeGreaterThan(0);
    });
  }
});
