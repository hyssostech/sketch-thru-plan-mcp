import { execFileSync, spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

/**
 * The pins must name commits someone else can fetch. A pin made from a local clone (--from-git) can
 * name a commit that was never pushed (the cold review of STP-1473 found exactly that).
 * `update-contract.mjs --check-reachable` fetches the remote's branches and tags and fails when a
 * pinned commit is on none of them. It reports against the one resolved ref (--ref, else the pin's
 * track, else it refuses), and its fetch times out as UNCHECKED instead of hanging.
 */

const SCRIPT = fileURLToPath(new URL("../../../scripts/update-contract.mjs", import.meta.url));
const run = (...a: string[]) => spawnSync(process.execPath, [SCRIPT, "--check-reachable", ...a], { encoding: "utf8" });
/** The same, asynchronously, for a remote served from this process (spawnSync would block the server). */
const runAsync = (...a: string[]) =>
  new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve) => {
    const child = spawn(process.execPath, [SCRIPT, "--check-reachable", ...a], {
      env: { ...process.env, no_proxy: "127.0.0.1", NO_PROXY: "127.0.0.1" },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });

const root = mkdtempSync(join(tmpdir(), "stp-pin-test-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const git = (cwd: string, ...a: string[]) =>
  execFileSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...a], { encoding: "utf8" }).trim();

// A scratch "remote" with one pushed commit on a branch and one on a tag; a clone with one unpushed commit.
const remote = join(root, "remote.git");
const work = join(root, "work");
git(root, "init", "-q", "--bare", remote);
git(root, "init", "-q", work);
const commit = (msg: string) => (git(work, "commit", "-q", "--allow-empty", "-m", msg), git(work, "rev-parse", "HEAD"));
const onBranch = commit("on a branch");
git(work, "push", "-q", remote, "HEAD:refs/heads/some-branch");
const onTag = commit("on a tag only");
git(work, "push", "-q", remote, `${onTag}:refs/tags/v1`);
const unpushed = commit("never pushed");

function pins(contractRef: string, rulesRef: string, extra: { track?: string; schemaRef?: string } = { track: "some-branch" }): string {
  const dir = mkdtempSync(join(root, "pins-"));
  const { track, schemaRef } = extra;
  writeFileSync(join(dir, "pin.json"), JSON.stringify({ ref: contractRef, ...(track ? { track } : {}) }));
  writeFileSync(join(dir, "validations-pin.json"), JSON.stringify({ ref: rulesRef, ...(schemaRef ? { schemaRef } : {}) }));
  return dir;
}

describe("contract pins are reachable from a remote ref", () => {
  it("passes when each pinned commit is on a branch or a tag", () => {
    const r = run("--remote", remote, "--pin-dir", pins(onBranch, onTag));
    expect(r.stderr).toBe("");
    expect(r.stdout).toMatch(/contract commit \w+ is on 2 ref\(s\) .*, including the tracked branch some-branch\n/);
    expect(r.stdout).toMatch(/validation rules commit \w+ is on 1 ref\(s\).*v1/);
    expect(r.status).toBe(0);
  });

  it("fails, naming the pin, when a pinned commit was never pushed", () => {
    const r = run("--remote", remote, "--pin-dir", pins(onBranch, unpushed));
    expect(r.stderr).toContain(`UNREACHABLE: the pinned validation rules commit ${unpushed.slice(0, 12)} is on no branch or tag`);
    expect(r.status).toBe(1);
  });

  it("fails when a pinned commit does not exist anywhere", () => {
    const r = run("--remote", remote, "--pin-dir", pins("0".repeat(40), onBranch));
    expect(r.stderr).toContain("UNREACHABLE: the pinned contract commit 000000000000");
    expect(r.status).toBe(1);
  });

  it("checks the schema pin too, when the rules pin records one", () => {
    const r = run("--remote", remote, "--pin-dir", pins(onBranch, onBranch, { track: "some-branch", schemaRef: unpushed }));
    expect(r.stdout).toMatch(/validation rules commit \w+ is on/);
    expect(r.stderr).toContain(`UNREACHABLE: the pinned validation rules schema commit ${unpushed.slice(0, 12)} is on no branch or tag`);
    expect(r.status).toBe(1);
  });

  it("refuses when the pin tracks no branch and no --ref is given, and reports against --ref when it is", () => {
    const none = run("--remote", remote, "--pin-dir", pins(onBranch, onBranch, {}));
    expect(none.stderr).toMatch(/^REFUSED: no ref to report against: .*--ref/);
    expect(none.stdout).toBe("");
    expect(none.status).toBe(1);
    const given = run("--remote", remote, "--pin-dir", pins(onTag, onTag, {}), "--ref", "some-branch");
    expect(given.stdout).toMatch(/contract commit \w+ is on 1 ref\(s\) .*, e\.g\. v1; not on the branch some-branch\n/);
    expect(given.status).toBe(0);
    // A track the remote does not have is a stale pin, not a report: INVALID, exit 1 (N-T).
    const missing = run("--remote", remote, "--pin-dir", pins(onBranch, onBranch, { track: "release/9.99" }));
    expect(missing.stderr).toMatch(/^INVALID: the tracked branch release\/9\.99 is no branch of .*; it is the track in the contract pin \(.*\)/);
    expect(missing.stdout).toBe("");
    expect(missing.status).toBe(1);
  });

  it("says UNCHECKED, and exits 2 within the timeout, when the remote never answers", async () => {
    const sockets: Socket[] = [];
    const hang = createServer(() => {});
    hang.on("connection", (s) => sockets.push(s));
    await new Promise<void>((r) => hang.listen(0, "127.0.0.1", r));
    try {
      const started = Date.now();
      const url = `http://127.0.0.1:${(hang.address() as AddressInfo).port}/r.git`;
      const r = await runAsync("--remote", url, "--pin-dir", pins(onBranch, onBranch), "--timeout", "2");
      expect(r.stderr).toMatch(/^UNCHECKED: could not fetch the branches and tags of .*: git fetch timed out after 2 s\n$/);
      expect(r.status).toBe(2);
      expect(Date.now() - started).toBeLessThan(15_000);
    } finally {
      for (const s of sockets) s.destroy();
      hang.close();
    }
  }, 30_000);

  it("says it could not check, and exits 2, when the remote cannot be read", () => {
    const r = run("--remote", join(root, "no-such-remote.git"), "--pin-dir", pins(onBranch, onBranch));
    expect(r.stderr).toMatch(/^UNCHECKED: could not fetch/);
    expect(r.status).toBe(2);
  });

  // The contract is pinned from a release branch (release/5.12): a branch name with a slash counts, and
  // when pin.json tracks a branch, the report says whether the pinned commit is on it.
  describe("a release branch", () => {
    const rel = join(root, "rel.git");
    const relWork = join(root, "rel-work");
    git(root, "init", "-q", "--bare", rel);
    git(root, "init", "-q", relWork);
    const c = (msg: string) => (git(relWork, "commit", "-q", "--allow-empty", "-m", msg), git(relWork, "rev-parse", "HEAD"));
    const onBoth = c("on a-branch and release/5.12");
    git(relWork, "push", "-q", rel, "HEAD:refs/heads/a-branch");
    const onReleaseOnly = c("on release/5.12 only");
    git(relWork, "push", "-q", rel, "HEAD:refs/heads/release/5.12");
    git(relWork, "checkout", "-q", "-b", "side", onBoth);
    const onSideOnly = c("on a-branch only");
    git(relWork, "push", "-q", rel, "HEAD:refs/heads/a-branch");
    const tracked = (ref: string) => {
      const dir = pins(ref, ref);
      writeFileSync(join(dir, "pin.json"), JSON.stringify({ ref, track: "release/5.12" }));
      return dir;
    };

    it("accepts a commit that is only on release/5.12", () => {
      const r = run("--remote", rel, "--pin-dir", tracked(onReleaseOnly));
      expect(r.stderr).toBe("");
      expect(r.stdout).toMatch(/contract commit \w+ is on 1 ref\(s\) .*, including the tracked branch release\/5\.12\n/);
      expect(r.status).toBe(0);
    });

    it("names the tracked branch when the pinned commit is on it", () => {
      const r = run("--remote", rel, "--pin-dir", tracked(onBoth));
      expect(r.stderr).toBe("");
      expect(r.stdout).toMatch(/contract commit \w+ is on 2 ref\(s\) .*, including the tracked branch release\/5\.12\n/);
      expect(r.status).toBe(0);
    });

    it("says so when the pinned commit is reachable but not on the tracked branch", () => {
      const r = run("--remote", rel, "--pin-dir", tracked(onSideOnly));
      expect(r.stdout).toMatch(/contract commit \w+ is on 1 ref\(s\) .*, e\.g\. a-branch; not on the tracked branch release\/5\.12\n/);
      expect(r.status).toBe(0);
    });
  });

  // A pin that names no full commit SHA is refused with the reason, before any fetch: the remote here
  // cannot be read, so an exit of 2 (UNCHECKED) would mean the pin was not looked at first.
  const BAD_PINS: Array<[string, string | null]> = [
    ["no ref", JSON.stringify({ version: "0.9.11.1" })],
    ["a null ref", JSON.stringify({ ref: null })],
    ["a numeric ref", JSON.stringify({ ref: 42 })],
    ["a branch name", JSON.stringify({ ref: "main" })],
    ["a short SHA", JSON.stringify({ ref: onBranch.slice(0, 12) })],
    ["an option as the ref", JSON.stringify({ ref: "--upload-pack=touch /tmp/x" })],
    ["text that is not JSON", "ref: abc"],
    ["no pin file", null],
  ];
  for (const [label, text] of BAD_PINS) {
    for (const which of ["contract", "validation rules"] as const) {
      it(`refuses the ${which} pin with a reason when it has ${label}`, () => {
        const dir = mkdtempSync(join(root, "badpin-"));
        const good = JSON.stringify({ ref: onBranch, track: "some-branch" });
        const [bad, other] = which === "contract" ? ["pin.json", "validations-pin.json"] : ["validations-pin.json", "pin.json"];
        writeFileSync(join(dir, other), good);
        if (text !== null) writeFileSync(join(dir, bad), text);
        const r = run("--remote", join(root, "no-such-remote.git"), "--pin-dir", dir);
        expect(r.stderr).not.toMatch(/TypeError|SyntaxError|ENOENT|\n\s+at /);
        expect(r.stderr).toMatch(new RegExp(`^INVALID: the ${which} pin \\(.*${bad.replace(".", "\\.")}\\) `));
        expect(r.stderr).toMatch(/full 40-character commit SHA|cannot be read|is not JSON/);
        expect(r.status).toBe(1);
      });
    }
  }

  // The real pins against the real remote. Offline, this is skipped with the reason, never passed.
  const live = run();
  it.skipIf(live.status === 2)(`the committed pins are on a branch or tag of hyssostech/sketch-thru-plan-sdk-js${live.status === 2 ? ` (skipped: ${live.stderr.trim()})` : ""}`, () => {
    expect(live.stderr).toBe("");
    expect(live.stdout).toMatch(/contract commit \w+ .*, including the tracked branch release\/5\.12\n/);
    expect(live.status).toBe(0);
  });
});
