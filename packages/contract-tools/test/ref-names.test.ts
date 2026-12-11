import { execFile, execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * Ruling D714, F1 of the fifth review: a ref name is validated once, by one rule, whether it comes from
 * --ref, --track or the pin's track, and in every mode. A track is a branch name; --ref may also be a
 * tag or a full 40-character commit SHA. Symbolic refs (HEAD, @, *_HEAD, origin/HEAD), qualified ref
 * paths (refs/..., heads/..., tags/..., remotes/...), abbreviated or uppercase SHAs, and a SHA used as a
 * track are refused before anything is read; a name that is missing (N-T) is INVALID, and a name that
 * names more than one commit is refused, never silently resolved.
 *
 * This test generates the matrix: every special form x every source x every mode. The judge is the
 * fixture (git itself computes what each ref holds), never the script's logic. It also covers the
 * temp-dir leak (N-L: no stp-pin-* left behind, whatever the outcome) and a shallow remote (N-S).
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

const root = mkdtempSync(join(tmpdir(), "stp-ref-names-"));
const git = (cwd: string, ...a: string[]) =>
  execFileSync("git", ["-C", cwd, "-c", "advice.objectNameWarning=false", "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...a], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();

function commitVersion(dir: string, version: string): string {
  mkdirSync(join(dir, "json-api"), { recursive: true });
  writeFileSync(join(dir, CONTRACT), JSON.stringify({ openrpc: "1.3.2", info: { title: "t", version }, methods: [] }, null, 2) + "\n");
  writeFileSync(join(dir, RULES), JSON.stringify({ version: "1.0.0", contractVersion: version, methods: {} }, null, 2) + "\n");
  writeFileSync(join(dir, SCHEMA), JSON.stringify({ $comment: `schema for ${version}` }, null, 2) + "\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", `version ${version}`);
  return git(dir, "rev-parse", "HEAD");
}

// ---- the fixture ---------------------------------------------------------------------------------
// main (9.0.0, the default branch, so HEAD and origin/HEAD read it), release/5.12 (5.12.0), a branch
// "dup" (6.0.0) and a tag "dup" (7.0.0), a tag v-tag (7.0.0), a branch named like main's 12-character
// SHA prefix (pointing at the track), and a branch named exactly like the full SHA of "clash" (8.0.0).
const upstream = join(root, "upstream.git");
const seed = join(root, "seed");
git(root, "init", "-q", "--bare", "-b", "main", upstream);
git(root, "init", "-q", "-b", "main", seed);
commitVersion(seed, "1.0.0");
git(seed, "checkout", "-q", "-b", TRACK);
const trackTip = commitVersion(seed, "5.12.0");
git(seed, "checkout", "-q", "-b", "dup", "main");
commitVersion(seed, "6.0.0");
git(seed, "checkout", "-q", "-b", "tagged", "main");
const tagged = commitVersion(seed, "7.0.0");
git(seed, "tag", "dup", tagged);
git(seed, "tag", "v-tag", tagged);
git(seed, "checkout", "-q", "-b", "clash", "main");
const clashTip = commitVersion(seed, "8.0.0");
git(seed, "checkout", "-q", "main");
const mainTip = commitVersion(seed, "9.0.0");
const PREFIX = mainTip.slice(0, 12);
git(seed, "update-ref", `refs/heads/${PREFIX}`, trackTip);
git(seed, "update-ref", `refs/heads/${clashTip}`, mainTip);
git(seed, "push", "-q", upstream, ...["main", TRACK, "dup", "clash", PREFIX, clashTip].map((b) => `refs/heads/${b}:refs/heads/${b}`), "refs/tags/*:refs/tags/*");

/** What a commit-ish of the upstream holds, computed with git (the judge). */
function expected(rev: string) {
  const at = (p: string) => git(upstream, "log", "-1", "--format=%H", rev, "--", p);
  const show = (sha: string, p: string) => execFileSync("git", ["-C", upstream, "show", `${sha}:${p}`], { encoding: "utf8" });
  const c = at(CONTRACT);
  return { contractSha: c, version: JSON.parse(show(c, CONTRACT)).info.version as string, files: Object.fromEntries([CONTRACT, RULES, SCHEMA].map((p) => [p, show(at(p), p)])) };
}

// A clone on main, with every upstream branch as origin/<branch> and the tags.
const clone = join(root, "clone");
git(root, "clone", "-q", upstream, clone);

// GitHub, served from the upstream repo. Its name resolution is git's own (`git log <name>`); what the
// real API does with these names is INFERRED, which is why every form is refused before any request.
let server: Server;
let base = "";
let requests = 0;
beforeAll(async () => {
  server = createServer((req, res) => {
    requests++;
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
      if (!sha && !path) return res.writeHead(422).end(JSON.stringify({ message: "No commit found for SHA" }));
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

/** A pin directory holding the track's content, with pin.json tracking `track` (or nothing). */
function pinDir(track: unknown = TRACK): string {
  const dir = mkdtempSync(join(root, "pins-"));
  const t = expected(TRACK);
  for (const [p, f] of Object.entries(LOCAL)) writeFileSync(join(dir, f), t.files[p]);
  writeFileSync(join(dir, "pin.json"), JSON.stringify({ repo: REPO, path: CONTRACT, ref: t.contractSha, version: t.version, ...(track === undefined ? {} : { track }) }));
  writeFileSync(join(dir, "validations-pin.json"), JSON.stringify({ ref: git(upstream, "log", "-1", "--format=%H", TRACK, "--", RULES), schemaRef: git(upstream, "log", "-1", "--format=%H", TRACK, "--", SCHEMA) }));
  return dir;
}
const snapshot = (dir: string) => Object.fromEntries(readdirSync(dir).map((f) => [f, readFileSync(join(dir, f), "utf8")]));

type Result = { status: number | null; stdout: string; stderr: string };
function run(a: string[], env: Record<string, string> = {}): Promise<Result> {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [SCRIPT, ...a],
      { encoding: "utf8", env: { ...process.env, GITHUB_TOKEN: "", ...env }, timeout: 60_000 },
      (e, stdout, stderr) => resolve({ status: e ? ((e as { code?: number }).code ?? null) : 0, stdout, stderr }),
    );
  });
}

// ---- the modes and the sources -------------------------------------------------------------------
type Mode = { name: string; kind: "github" | "git" | "reach"; args: (dir: string) => string[] };
const MODES: Mode[] = [
  { name: "--check (GitHub)", kind: "github", args: (d) => ["--check", "--api-base", `${base}/api`, "--raw-base", `${base}/raw`, "--pin-dir", d] },
  { name: "re-pin (GitHub)", kind: "github", args: (d) => ["--api-base", `${base}/api`, "--raw-base", `${base}/raw`, "--pin-dir", d] },
  { name: "--check --from-git", kind: "git", args: (d) => ["--check", "--from-git", clone, "--pin-dir", d] },
  { name: "re-pin --from-git", kind: "git", args: (d) => ["--from-git", clone, "--pin-dir", d] },
  { name: "--check-reachable", kind: "reach", args: (d) => ["--check-reachable", "--remote", upstream, "--pin-dir", d] },
];
const SOURCES = ["--ref", "--track", "the pin's track"] as const;
type Source = (typeof SOURCES)[number];
/** The arguments and pin directory that give `name` through `source`. */
function given(source: Source, name: string): { extra: string[]; dir: string; says: RegExp } {
  if (source === "the pin's track") return { extra: [], dir: pinDir(name), says: /track in the contract pin/ };
  return { extra: [source, name], dir: pinDir(), says: new RegExp(`^\\w+: ${source} `) };
}

// ---- the special forms ---------------------------------------------------------------------------
// Each is refused (REFUSED) or rejected (INVALID) in every mode and from every source, with nothing
// read or written. `sources` narrows a row where the form is legitimate from another source (a full SHA
// is a valid --ref); `modes` narrows a row whose ambiguity only a clone or a fetched remote can show.
type Row = { form: string; name: string; verdict: "REFUSED" | "INVALID"; sources?: readonly Source[]; modes?: Mode["kind"][] };
const ROWS: Row[] = [
  { form: "HEAD", name: "HEAD", verdict: "REFUSED" },
  { form: "@ (HEAD's shorthand)", name: "@", verdict: "REFUSED" },
  { form: "head, lower case (HEAD on a case-insensitive file system)", name: "head", verdict: "REFUSED" },
  { form: "FETCH_HEAD", name: "FETCH_HEAD", verdict: "REFUSED" },
  { form: "ORIG_HEAD", name: "ORIG_HEAD", verdict: "REFUSED" },
  { form: "MERGE_HEAD", name: "MERGE_HEAD", verdict: "REFUSED" },
  { form: "origin/HEAD (the remote's default branch)", name: "origin/HEAD", verdict: "REFUSED" },
  { form: "HEAD~0", name: "HEAD~0", verdict: "REFUSED" },
  { form: "HEAD^", name: "HEAD^", verdict: "REFUSED" },
  { form: "@{u} (the upstream)", name: "@{u}", verdict: "REFUSED" },
  { form: "@{-1} (the previous checkout)", name: "@{-1}", verdict: "REFUSED" },
  { form: "main@{1} (a reflog entry)", name: "main@{1}", verdict: "REFUSED" },
  { form: "refs/heads/<track>", name: `refs/heads/${TRACK}`, verdict: "REFUSED" },
  { form: "refs/tags/<tag>", name: "refs/tags/v-tag", verdict: "REFUSED" },
  { form: "heads/<track>", name: `heads/${TRACK}`, verdict: "REFUSED" },
  { form: "tags/<tag>", name: "tags/v-tag", verdict: "REFUSED" },
  { form: "remotes/origin/<track>", name: `remotes/origin/${TRACK}`, verdict: "REFUSED" },
  { form: "a 4-character SHA", name: trackTip.slice(0, 4), verdict: "REFUSED" },
  { form: "a 12-character SHA", name: trackTip.slice(0, 12), verdict: "REFUSED" },
  { form: "an upper-case 40-character SHA", name: trackTip.toUpperCase(), verdict: "REFUSED" },
  { form: "a SHA prefix that is also a branch", name: PREFIX, verdict: "REFUSED" },
  { form: "a full SHA used as a track", name: trackTip, verdict: "REFUSED", sources: ["--track", "the pin's track"] },
  { form: "a full SHA that is also a branch name", name: clashTip, verdict: "REFUSED", sources: ["--ref"], modes: ["git", "reach"] },
  { form: "a name that is both a branch and a tag, at different commits", name: "dup", verdict: "REFUSED", sources: ["--ref"], modes: ["git", "reach"] },
  { form: "a name starting with -", name: "-main", verdict: "INVALID" },
  { form: "a branch that does not exist (a deleted track, N-T)", name: "gone", verdict: "INVALID" },
];

describe("one ref-name rule for --ref, --track and the pin's track, in every mode (F1)", () => {
  for (const row of ROWS) {
    for (const source of row.sources ?? SOURCES) {
      for (const mode of MODES.filter((m) => !row.modes || row.modes.includes(m.kind))) {
        it.concurrent(`${row.form}, from ${source}, ${mode.name}: ${row.verdict}`, async () => {
          const { extra, dir, says } = given(source, row.name);
          const before = snapshot(dir);
          const tmp = mkdtempSync(join(root, "tmp-"));
          const r = await run([...mode.args(dir), ...extra], { TMPDIR: tmp });
          expect(r.stderr).not.toMatch(/^\s+at |^\w*Error\b/m);
          expect(r.stderr).toMatch(new RegExp(`^${row.verdict}: `));
          expect(r.stderr).toMatch(says);
          expect(r.stderr.trim().split("\n")).toHaveLength(1);
          expect(r.stdout).toBe("");
          expect(r.status).toBe(1);
          expect(snapshot(dir)).toEqual(before);
          expect(readdirSync(tmp)).toEqual([]); // N-L: no temp dir left, whatever the outcome
        });
      }
    }
  }
});

// The rule refuses forms, not names: the plain ones still read exactly what git says they hold, and the
// report says what kind of ref was read (N-A).
describe("the forms a ref may take are read as what they are", () => {
  const ok: Array<{ form: string; name: string; source: Source; rev: string; kind: RegExp; github?: RegExp; modes: Mode["kind"][] }> = [
    // GitHub's commits API resolves a name without saying whether it is a branch or a tag: "the ref".
    { form: "a full lowercase SHA", name: clashTip, source: "--ref", rev: clashTip, kind: new RegExp(`the commit ${clashTip}`), modes: ["github"] },
    { form: "a full lowercase SHA", name: trackTip, source: "--ref", rev: trackTip, kind: new RegExp(`the commit ${trackTip}`), modes: ["github", "git", "reach"] },
    { form: "a tag", name: "v-tag", source: "--ref", rev: "v-tag", kind: /the tag v-tag/, github: /the ref v-tag/, modes: ["github", "git", "reach"] },
    { form: "a branch", name: "dup", source: "--track", rev: "refs/heads/dup", kind: /the tracked branch dup/, modes: ["git", "reach"] },
    { form: "a remote-tracking branch", name: `origin/${TRACK}`, source: "--ref", rev: TRACK, kind: new RegExp(`the remote-tracking branch origin/${TRACK}`), modes: ["git"] },
  ];
  for (const o of ok) {
    for (const mode of MODES.filter((m) => o.modes.includes(m.kind) && (m.kind === "reach" || !m.args("").includes("--check")))) {
      it.concurrent(`${o.form} (${o.name}) from ${o.source}, ${mode.name}`, async () => {
        const { extra, dir } = given(o.source, o.name);
        const r = await run([...mode.args(dir), ...extra]);
        expect(r.stderr).toBe("");
        expect(r.status).toBe(0);
        if (mode.kind === "reach") {
          expect(r.stdout).toMatch(o.kind);
          return;
        }
        const e = expected(o.rev);
        expect(r.stdout).toMatch(mode.kind === "github" ? (o.github ?? o.kind) : o.kind);
        for (const [p, f] of Object.entries(LOCAL)) expect(readFileSync(join(dir, f), "utf8"), f).toBe(e.files[p]);
        expect(JSON.parse(readFileSync(join(dir, "pin.json"), "utf8"))).toMatchObject({ ref: e.contractSha, version: e.version });
      });
    }
  }
});

describe("--check-reachable: a shallow remote, and the temp dir on every exit (N-S, N-L)", () => {
  const shallow = join(root, "shallow.git");
  git(root, "clone", "-q", "--bare", "--depth", "1", "--no-single-branch", `file://${upstream}`, shallow);

  it("says UNCHECKED, not UNREACHABLE, when the remote is shallow", async () => {
    const tmp = mkdtempSync(join(root, "tmp-"));
    const r = await run(["--check-reachable", "--remote", `file://${shallow}`, "--pin-dir", pinDir()], { TMPDIR: tmp });
    expect(r.stderr).toMatch(/^UNCHECKED: .*shallow/);
    expect(r.stderr).not.toMatch(/UNREACHABLE/);
    expect(r.status).toBe(2);
    expect(readdirSync(tmp)).toEqual([]);
  });

  it("leaves no temp dir when the fetch fails", async () => {
    const tmp = mkdtempSync(join(root, "tmp-"));
    const r = await run(["--check-reachable", "--remote", join(root, "no-such.git"), "--pin-dir", pinDir()], { TMPDIR: tmp });
    expect(r.stderr).toMatch(/^UNCHECKED: could not fetch/);
    expect(r.status).toBe(2);
    expect(readdirSync(tmp)).toEqual([]);
  });

  it("a track deleted from the remote fails the check (N-T)", async () => {
    const tmp = mkdtempSync(join(root, "tmp-"));
    const r = await run(["--check-reachable", "--remote", upstream, "--pin-dir", pinDir("gone")], { TMPDIR: tmp });
    expect(r.stderr).toMatch(/^INVALID: the tracked branch gone is no branch of /);
    expect(r.stdout).toBe("");
    expect(r.status).toBe(1);
    expect(readdirSync(tmp)).toEqual([]);
  });

  it("sends no request to GitHub for a refused name", async () => {
    const was = requests;
    const r = await run(["--check", "--api-base", `${base}/api`, "--raw-base", `${base}/raw`, "--pin-dir", pinDir(), "--ref", "HEAD"]);
    expect(r.status).toBe(1);
    expect(requests).toBe(was);
  });
});
