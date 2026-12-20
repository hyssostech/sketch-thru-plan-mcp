import { execFile, execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { githubFake } from "./github-fake.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * STP-1879: GitHub mode gives the verdict and exit code clone mode gives, for a missing ref, a missing
 * track, a name that is both a branch and a tag, a tag given as a track, a branch, a tag as --ref, a full
 * SHA, and a repo that cannot be reached. The expected verdicts are clone mode's (--from-git on the same
 * upstream), the reference. The fake answers the way GitHub's REST API documents it: 404 for a ref it does
 * not have (git/ref/...) and for a repo it does not have, 422 only for commits/<sha> of an unknown commit
 * (INFERRED from https://docs.github.com/en/rest/git/refs#get-a-reference and
 * https://docs.github.com/en/rest/commits/commits#get-a-commit; gh was refused for the real repo here).
 */
const SCRIPT = fileURLToPath(new URL("../../../scripts/update-contract.mjs", import.meta.url));
const REPO = "hyssostech/sketch-thru-plan-sdk-js";
const CONTRACT = "json-api/sketch-thru-plan-api.json";
const RULES = "json-api/sketch-thru-plan-validations.json";
const SCHEMA = "json-api/sketch-thru-plan-validations.schema.json";
const LOCAL: Record<string, string> = { [CONTRACT]: "sketch-thru-plan-api.json", [RULES]: "sketch-thru-plan-validations.json", [SCHEMA]: "sketch-thru-plan-validations.schema.json" };
const TRACK = "release/5.12";

const root = mkdtempSync(join(tmpdir(), "stp-gh-refs-"));
const git = (cwd: string, ...a: string[]) =>
  execFileSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...a], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
function commitVersion(dir: string, version: string): string {
  mkdirSync(join(dir, "json-api"), { recursive: true });
  writeFileSync(join(dir, CONTRACT), JSON.stringify({ openrpc: "1.3.2", info: { title: "t", version }, methods: [] }) + "\n");
  writeFileSync(join(dir, RULES), JSON.stringify({ version: "1.0.0", contractVersion: version, methods: {} }) + "\n");
  writeFileSync(join(dir, SCHEMA), JSON.stringify({ $comment: version }) + "\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", version);
  return git(dir, "rev-parse", "HEAD");
}
// main 1.0.0; release/5.12; branch "dup" (6.0.0) and tag "dup" (7.0.0); tag v-tag; annotated tag v-ann.
const upstream = join(root, "upstream.git");
const seed = join(root, "seed");
git(root, "init", "-q", "--bare", "-b", "main", upstream);
git(root, "init", "-q", "-b", "main", seed);
const mainTip = commitVersion(seed, "1.0.0");
git(seed, "checkout", "-q", "-b", TRACK);
const trackTip = commitVersion(seed, "5.12.0");
git(seed, "checkout", "-q", "-b", "dup", "main");
commitVersion(seed, "6.0.0");
git(seed, "checkout", "-q", "-b", "tagged", "main");
const tagged = commitVersion(seed, "7.0.0");
git(seed, "tag", "dup", tagged);
git(seed, "tag", "v-tag", tagged);
git(seed, "tag", "-a", "-m", "annotated", "v-ann", tagged);
git(seed, "push", "-q", upstream, ...["main", TRACK, "dup"].map((b) => `refs/heads/${b}:refs/heads/${b}`), "refs/tags/*:refs/tags/*");
const clone = join(root, "clone");
git(root, "clone", "-q", upstream, clone);

// GitHub's answers. `repoUp` false: the repo does not exist or cannot be read (404 on every path).
let repoUp = true;
let server: Server;
let base = "";
beforeAll(async () => {
  server = createServer(githubFake(upstream, REPO, () => repoUp));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => { server?.close(); rmSync(root, { recursive: true, force: true }); });

function pinDir(track: string | undefined = TRACK): string {
  const dir = mkdtempSync(join(root, "pins-"));
  for (const [path, f] of Object.entries(LOCAL)) writeFileSync(join(dir, f), git(upstream, "show", `${git(upstream, "log", "-1", "--format=%H", TRACK, "--", path)}:${path}`) + "\n");
  writeFileSync(join(dir, "pin.json"), JSON.stringify({ repo: REPO, path: CONTRACT, ref: git(upstream, "log", "-1", "--format=%H", TRACK, "--", CONTRACT), version: "5.12.0", ...(track ? { track } : {}) }));
  writeFileSync(join(dir, "validations-pin.json"), JSON.stringify({ ref: git(upstream, "log", "-1", "--format=%H", TRACK, "--", RULES), schemaRef: git(upstream, "log", "-1", "--format=%H", TRACK, "--", SCHEMA) }));
  return dir;
}
type R = { status: number | null; stdout: string; stderr: string };
const run = (a: string[]) => new Promise<R>((resolve) =>
  execFile(process.execPath, [SCRIPT, ...a], { encoding: "utf8", env: { ...process.env, GITHUB_TOKEN: "" }, timeout: 60_000 },
    (e, stdout, stderr) => resolve({ status: e ? ((e as { code?: number }).code ?? null) : 0, stdout, stderr })));
const viaGit = (extra: string[], track?: string) => run(["--from-git", clone, "--pin-dir", pinDir(track), ...extra]);
const viaGitHub = (extra: string[], track?: string) => run(["--api-base", `${base}/api`, "--raw-base", `${base}/raw`, "--pin-dir", pinDir(track), ...extra]);
const verdict = (r: R) => ({ status: r.status, word: (r.stderr.match(/^(\w+): /) ?? r.stdout.match(/^(\w+)/) ?? [])[1] ?? "" });

const ROWS: Array<{ form: string; extra: string[]; track?: string; word: string; status: number }> = [
  { form: "a missing --ref", extra: ["--ref", "gone"], word: "INVALID", status: 1 },
  { form: "a missing track", extra: [], track: "gone", word: "INVALID", status: 1 },
  { form: "a name that is both a branch and a tag (--ref)", extra: ["--ref", "dup"], word: "REFUSED", status: 1 },
  { form: "a tag given as a track", extra: [], track: "v-tag", word: "INVALID", status: 1 },
  { form: "an existing branch (--ref)", extra: ["--ref", TRACK], word: "pinned", status: 0 },
  { form: "an existing branch as the pin's track", extra: [], word: "pinned", status: 0 },
  { form: "a tag as --ref", extra: ["--ref", "v-tag"], word: "pinned", status: 0 },
  { form: "an annotated tag as --ref", extra: ["--ref", "v-ann"], word: "pinned", status: 0 },
  { form: "a full SHA", extra: ["--ref", trackTip], word: "pinned", status: 0 },
  { form: "a full SHA that is no commit", extra: ["--ref", "0".repeat(40)], word: "INVALID", status: 1 },
];

describe("GitHub mode gives clone mode's verdict (STP-1879)", () => {
  for (const row of ROWS) {
    it.concurrent(`${row.form}`, async () => {
      const ref = verdict(await viaGit(row.extra, row.track));
      const gh = await viaGitHub(row.extra, row.track);
      expect(ref).toEqual({ status: row.status, word: row.word }); // the reference is what the row says
      expect(verdict(gh)).toEqual(ref);
      expect(gh.stderr).not.toMatch(/^\s+at /m);
    });
  }
  it("the INVALID advice in GitHub mode names GitHub, not a clone", async () => {
    for (const [extra, track] of [[["--ref", "gone"], undefined], [[], "gone"], [["--ref", "0".repeat(40)], undefined]] as Array<[string[], string | undefined]>) {
      const gh = await viaGitHub(extra, track);
      expect(gh.stderr).toMatch(/^INVALID: /);
      expect(gh.stderr).not.toMatch(/fetch|clone|stale/i);
      expect(gh.stderr).toMatch(/GitHub/);
    }
    expect((await viaGit(["--ref", "gone"])).stderr).toMatch(/fetch it first if .* is stale/); // clone mode's text is unchanged
  });
  it("a repo that does not exist or cannot be reached stays UNCHECKED, exit 2", async () => {
    repoUp = false;
    try {
      for (const extra of [["--ref", "gone"], ["--ref", TRACK], []]) {
        const gh = await run(["--check", "--api-base", `${base}/api`, "--raw-base", `${base}/raw`, "--pin-dir", pinDir(), ...extra]);
        expect(gh.stderr).toMatch(/^UNCHECKED: /);
        expect(gh.status).toBe(2);
      }
    } finally { repoUp = true; }
  });
  it("the pin the repo keeps still reads green in GitHub mode", async () => {
    const dir = pinDir();
    const r = await run(["--api-base", `${base}/api`, "--raw-base", `${base}/raw`, "--pin-dir", dir]);
    expect(r.status).toBe(0);
    expect(JSON.parse(readFileSync(join(dir, "pin.json"), "utf8")).track).toBe(TRACK); // the pin this run used
  });
});
