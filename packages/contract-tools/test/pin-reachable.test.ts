import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

/**
 * The pins must name commits someone else can fetch. A pin made from a local clone (--from-git) can
 * name a commit that was never pushed (the cold review of STP-1473 found exactly that).
 * `update-contract.mjs --check-reachable` fetches the remote's branches and tags and fails when a
 * pinned commit is on none of them.
 */

const SCRIPT = fileURLToPath(new URL("../../../scripts/update-contract.mjs", import.meta.url));
const run = (...a: string[]) => spawnSync(process.execPath, [SCRIPT, "--check-reachable", ...a], { encoding: "utf8" });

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

function pins(contractRef: string, rulesRef: string): string {
  const dir = mkdtempSync(join(root, "pins-"));
  writeFileSync(join(dir, "pin.json"), JSON.stringify({ ref: contractRef }));
  writeFileSync(join(dir, "validations-pin.json"), JSON.stringify({ ref: rulesRef }));
  return dir;
}

describe("contract pins are reachable from a remote ref", () => {
  it("passes when each pinned commit is on a branch or a tag", () => {
    const r = run("--remote", remote, "--pin-dir", pins(onBranch, onTag));
    expect(r.stderr).toBe("");
    expect(r.stdout).toMatch(/contract commit \w+ is on 2 ref\(s\)/);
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

  it("says it could not check, and exits 2, when the remote cannot be read", () => {
    const r = run("--remote", join(root, "no-such-remote.git"), "--pin-dir", pins(onBranch, onBranch));
    expect(r.stderr).toMatch(/^UNCHECKED: could not fetch/);
    expect(r.status).toBe(2);
  });

  // The real pins against the real remote. Offline, this is skipped with the reason, never passed.
  const live = run();
  it.skipIf(live.status === 2)(`the committed pins are on a branch or tag of hyssostech/sketch-thru-plan-sdk-js${live.status === 2 ? ` (skipped: ${live.stderr.trim()})` : ""}`, () => {
    expect(live.stderr).toBe("");
    expect(live.status).toBe(0);
  });
});
