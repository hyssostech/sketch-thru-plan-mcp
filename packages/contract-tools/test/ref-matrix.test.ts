import { execFile, execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * Ruling D714: one ref resolver for every mode of update-contract.mjs. The order is --ref, then the pin's
 * track, then refuse. It never uses HEAD and never falls back to main. This test generates the whole
 * matrix: every mode against every ref source. The sources are --ref given or not; a track that is valid,
 * empty, of the wrong type, a malformed name, or missing; pin.json unparsable; and, for --from-git, the
 * clone's HEAD on main, on the track, detached, or on another branch.
 *
 * The judge is the fixture: a real git repo with a different contract version on each branch. The test
 * computes the expected commit and content with git itself, never with the script's logic. GitHub is
 * served locally from that repo, so no network is used.
 */

const SCRIPT = fileURLToPath(new URL("../../../scripts/update-contract.mjs", import.meta.url));
const REPO = "hyssostech/sketch-thru-plan-sdk-js";
const CONTRACT = "json-api/sketch-thru-plan-api.json";
const RULES = "json-api/sketch-thru-plan-validations.json";
const SCHEMA = "json-api/sketch-thru-plan-validations.schema.json";
const LOCAL: Record<string, string> = {
  [CONTRACT]: "sketch-thru-plan-api.json",
  [RULES]: "sketch-thru-plan-validations.json",
  [SCHEMA]: "sketch-thru-plan-validations.schema.json",
};
const TRACK = "release/5.12";
const OTHER = "other"; // the --ref target: a branch only on the remote, never checked out

const root = mkdtempSync(join(tmpdir(), "stp-ref-matrix-"));
const git = (cwd: string, ...a: string[]) =>
  execFileSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...a], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();

/** Write the three files for one contract version, commit them, and return the commit. */
function commitVersion(dir: string, version: string): string {
  mkdirSync(join(dir, "json-api"), { recursive: true });
  writeFileSync(join(dir, CONTRACT), JSON.stringify({ openrpc: "1.3.2", info: { title: "t", version }, methods: [] }, null, 2) + "\n");
  writeFileSync(join(dir, RULES), JSON.stringify({ version: "1.0.0", contractVersion: version, methods: {} }, null, 2) + "\n");
  writeFileSync(join(dir, SCHEMA), JSON.stringify({ $comment: `schema for ${version}` }, null, 2) + "\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", `version ${version}`);
  return git(dir, "rev-parse", "HEAD");
}

// ---- the fixture: upstream branches main (9.0.0), release/5.12 (5.12.0) and other (7.0.0) ----------
const upstream = join(root, "upstream.git");
const seed = join(root, "seed");
git(root, "init", "-q", "--bare", "-b", "main", upstream);
git(root, "init", "-q", "-b", "main", seed);
commitVersion(seed, "1.0.0");
git(seed, "checkout", "-q", "-b", TRACK);
commitVersion(seed, "5.12.0");
git(seed, "checkout", "-q", "-b", OTHER, "main");
commitVersion(seed, "7.0.0");
git(seed, "checkout", "-q", "main");
commitVersion(seed, "9.0.0");
git(seed, "push", "-q", upstream, "main", TRACK, OTHER);

/** What a ref of the upstream holds, computed with git (the judge). */
function expected(name: string) {
  const at = (p: string) => git(upstream, "log", "-1", "--format=%H", name, "--", p);
  const show = (sha: string, p: string) => execFileSync("git", ["-C", upstream, "show", `${sha}:${p}`], { encoding: "utf8" });
  const c = at(CONTRACT);
  const r = at(RULES);
  const s = at(SCHEMA);
  return {
    contractSha: c,
    rulesSha: r,
    schemaSha: s,
    files: { [CONTRACT]: show(c, CONTRACT), [RULES]: show(r, RULES), [SCHEMA]: show(s, SCHEMA) },
    version: JSON.parse(show(c, CONTRACT)).info.version as string,
  };
}
const AT = { [TRACK]: expected(TRACK), [OTHER]: expected(OTHER), main: expected("main") };

// ---- clones, one per HEAD position --------------------------------------------------------------
const HEADS = ["on main", "on the track", "detached", "on another branch"] as const;
type Head = (typeof HEADS)[number];
const clones = {} as Record<Head, string>;
for (const head of HEADS) {
  const dir = join(root, `clone-${head.replace(/ /g, "-")}`);
  git(root, "clone", "-q", upstream, dir);
  if (head === "on the track") git(dir, "checkout", "-q", TRACK);
  if (head === "detached") {
    git(dir, "checkout", "-q", "--detach");
    commitVersion(dir, "6.0.0");
  }
  if (head === "on another branch") {
    git(dir, "checkout", "-q", "-b", "feature");
    commitVersion(dir, "8.0.0");
  }
  clones[head] = dir;
}

// ---- GitHub, served from the upstream repo -------------------------------------------------------
let server: Server;
let base = "";
beforeAll(async () => {
  server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    const tryGit = (...a: string[]) => {
      try {
        return git(upstream, ...a);
      } catch {
        return "";
      }
    };
    if (url.pathname === `/api/repos/${REPO}/commits`) {
      const path = url.searchParams.get("path");
      const sha = tryGit("log", "-1", "--format=%H", url.searchParams.get("sha") ?? "", ...(path ? ["--", path] : []));
      return res.end(JSON.stringify(sha ? [{ sha }] : []));
    }
    const raw = url.pathname.match(new RegExp(`^/raw/${REPO}/([0-9a-f]{40})/(.+)$`));
    if (raw) {
      try {
        return res.end(execFileSync("git", ["-C", upstream, "show", `${raw[1]}:${raw[2]}`], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }));
      } catch {
        return res.writeHead(404).end();
      }
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => {
  server?.close();
  rmSync(root, { recursive: true, force: true });
});

// ---- the ref sources -----------------------------------------------------------------------------
const PIN_STATES = {
  "track valid": { kind: "track", track: TRACK },
  "track empty": { kind: "bad track", track: "" },
  "track not a string": { kind: "bad track", track: 42 },
  "track a malformed name": { kind: "bad track", track: "release 5.12..x" },
  "track missing": { kind: "no track" },
  "pin.json unparsable": { kind: "unparsable" },
} as const;
type PinState = keyof typeof PIN_STATES;

/** A pin directory holding what a re-pin from the track would hold, with pin.json as the state says. */
function pinDir(state: PinState): string {
  const dir = mkdtempSync(join(root, "pins-"));
  const t = AT[TRACK];
  for (const [p, f] of Object.entries(LOCAL)) writeFileSync(join(dir, f), t.files[p]);
  const s = PIN_STATES[state];
  const pin: Record<string, unknown> = { repo: REPO, path: CONTRACT, ref: t.contractSha, version: t.version };
  if ("track" in s) pin.track = s.track;
  writeFileSync(join(dir, "pin.json"), s.kind === "unparsable" ? '{"repo": "x", ' : JSON.stringify(pin, null, 2) + "\n");
  writeFileSync(
    join(dir, "validations-pin.json"),
    JSON.stringify(
      { repo: REPO, path: RULES, schemaPath: SCHEMA, ref: t.rulesSha, schemaRef: t.schemaSha, version: "1.0.0", contractVersion: t.version },
      null,
      2,
    ) + "\n",
  );
  return dir;
}

type Result = { status: number | null; stdout: string; stderr: string };
function run(a: string[]): Promise<Result> {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [SCRIPT, ...a],
      { encoding: "utf8", env: { ...process.env, GITHUB_TOKEN: "" }, timeout: 60_000 },
      (e, stdout, stderr) => resolve({ status: e ? ((e as { code?: number }).code ?? null) : 0, stdout, stderr }),
    );
  });
}
const noStack = (r: Result) => {
  expect(r.stderr).not.toMatch(/^\s+at /m);
  expect(r.stderr).not.toMatch(/^\w*Error\b/m);
};

// ---- the modes -----------------------------------------------------------------------------------
type Mode = { name: string; check: boolean; reach?: true; git: boolean };
const MODES: Mode[] = [
  { name: "--check (GitHub)", check: true, git: false },
  { name: "re-pin (GitHub)", check: false, git: false },
  { name: "--check --from-git", check: true, git: true },
  { name: "re-pin --from-git", check: false, git: true },
  { name: "--check-reachable", check: true, reach: true, git: false },
];

function argsFor(mode: Mode, dir: string, head: Head | undefined, withRef: boolean): string[] {
  const a = ["--pin-dir", dir];
  if (mode.reach) a.unshift("--check-reachable", "--remote", upstream);
  else if (mode.git) a.unshift("--from-git", clones[head!]);
  else a.unshift("--api-base", `${base}/api`, "--raw-base", `${base}/raw`);
  if (mode.check && !mode.reach) a.unshift("--check");
  if (withRef) a.push("--ref", OTHER);
  return a;
}

describe("one ref resolver: --ref, then the pin's track, then refuse (D714)", () => {
  for (const mode of MODES) {
    for (const head of mode.git ? HEADS : [undefined]) {
      for (const state of Object.keys(PIN_STATES) as PinState[]) {
        for (const withRef of [false, true]) {
          const kind = PIN_STATES[state].kind;
          const label = `${mode.name}${head ? `, HEAD ${head}` : ""}, ${state}, ${withRef ? `--ref ${OTHER}` : "no --ref"}`;
          it(label, async () => {
            const dir = pinDir(state);
            const r = await run(argsFor(mode, dir, head, withRef));
            noStack(r);
            // Refusals come first, before any source is read, whatever --ref says.
            if (kind === "unparsable") {
              expect(r.stderr).toMatch(/^INVALID: .*pin\.json/);
              expect(r.status).toBe(1);
              return;
            }
            if (kind === "bad track") {
              expect(r.stderr).toMatch(/^INVALID: .*track/);
              expect(r.status).toBe(1);
              return;
            }
            if (kind === "no track" && !withRef) {
              expect(r.stderr).toMatch(/^REFUSED: .*--ref/);
              expect(r.status).toBe(1);
              return;
            }
            const want = withRef ? OTHER : TRACK;
            if (mode.reach) {
              // The pinned commits are the track's; the report names the resolved ref.
              expect(r.stderr).toBe("");
              expect(r.stdout).toMatch(new RegExp(withRef ? `not on .*\\b${OTHER}\\b` : `including the tracked branch ${TRACK}\\b`));
              expect(r.status).toBe(0);
              return;
            }
            if (mode.check) {
              // The pins hold the track's content, so the track is up to date and the other ref is drift.
              if (want === TRACK) {
                expect(r.stdout).toContain(`@${TRACK}`);
                expect(r.stdout).toContain("up to date");
                expect(r.status).toBe(0);
              } else {
                expect(r.stderr).toMatch(new RegExp(`DRIFT: .*@${OTHER}\\b`));
                expect(r.status).toBe(1);
              }
              return;
            }
            // A re-pin writes exactly what the resolved ref holds, and keeps the track it had.
            const e = AT[want];
            for (const [p, f] of Object.entries(LOCAL)) expect(readFileSync(join(dir, f), "utf8"), f).toBe(e.files[p]);
            expect(r.stderr).toBe("");
            expect(r.stdout).toContain(`@${want}`);
            const pin = JSON.parse(readFileSync(join(dir, "pin.json"), "utf8"));
            expect(pin).toMatchObject({ ref: e.contractSha, version: e.version });
            expect(pin.track).toBe(kind === "track" ? TRACK : undefined);
            expect(JSON.parse(readFileSync(join(dir, "validations-pin.json"), "utf8"))).toMatchObject({
              ref: e.rulesSha,
              schemaRef: e.schemaSha,
              contractVersion: e.version,
            });
            expect(r.status).toBe(0);
          });
        }
      }
    }
  }
});

describe("--from-git: a local branch that differs from origin is refused, never read silently", () => {
  const diverged = join(root, "clone-diverged");
  git(root, "clone", "-q", upstream, diverged);
  git(diverged, "checkout", "-q", TRACK);
  commitVersion(diverged, "5.12.99");
  git(diverged, "checkout", "-q", "main");

  for (const check of [true, false]) {
    it(`${check ? "--check" : "re-pin"}: refuses when local ${TRACK} and origin/${TRACK} differ`, async () => {
      const dir = pinDir("track valid");
      const before = readFileSync(join(dir, "sketch-thru-plan-api.json"), "utf8");
      const r = await run([...(check ? ["--check"] : []), "--from-git", diverged, "--pin-dir", dir]);
      noStack(r);
      expect(r.stderr).toMatch(new RegExp(`^REFUSED: .*${TRACK.replace(".", "\\.")}.*origin/${TRACK.replace(".", "\\.")}`));
      expect(r.status).toBe(1);
      expect(readFileSync(join(dir, "sketch-thru-plan-api.json"), "utf8")).toBe(before);
    });
  }

  it("--ref origin/<track> names the one meant, and is read at that commit", async () => {
    const r = await run(["--check", "--from-git", diverged, "--ref", `origin/${TRACK}`, "--pin-dir", pinDir("track valid")]);
    expect(r.stdout).toContain(`@origin/${TRACK} (${git(upstream, "rev-parse", TRACK).slice(0, 12)})`);
    expect(r.status).toBe(0);
  });

  it("--ref HEAD is refused: HEAD is never a ref source", async () => {
    const r = await run(["--check", "--from-git", clones["on the track"], "--ref", "HEAD", "--pin-dir", pinDir("track valid")]);
    noStack(r);
    expect(r.stderr).toMatch(/^REFUSED: .*HEAD/);
    expect(r.status).toBe(1);
  });
});
