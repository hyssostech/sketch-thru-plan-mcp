import { execFile, execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * The contract is pinned from a release branch (release/5.12), not from main, so the drift check must
 * compare the pins with the branch they track (`track` in pin.json), not with main; a re-pin must keep
 * the track; and a check that cannot reach its source must say UNCHECKED (exit 2), never pass for DRIFT
 * (exit 1) with a stack trace. GitHub is served locally (--api-base, --raw-base), so no network is used.
 */

const SCRIPT = fileURLToPath(new URL("../../../scripts/update-contract.mjs", import.meta.url));
const PINNED = fileURLToPath(new URL("../contract/", import.meta.url));
const REPO = "hyssostech/sketch-thru-plan-sdk-js";
const CONTRACT = "json-api/sketch-thru-plan-api.json";
const RULES = "json-api/sketch-thru-plan-validations.json";
const SCHEMA = "json-api/sketch-thru-plan-validations.schema.json";
const LOCAL: Record<string, string> = {
  [CONTRACT]: "sketch-thru-plan-api.json",
  [RULES]: "sketch-thru-plan-validations.json",
  [SCHEMA]: "sketch-thru-plan-validations.schema.json",
};
const CONTRACT_SHA = "c".repeat(40);
const RULES_SHA = "d".repeat(40);
const committedPin = JSON.parse(readFileSync(join(PINNED, "pin.json"), "utf8"));

/** What the fake GitHub serves, and what it was asked for. */
const upstream: { files: Record<string, string>; commits: "ok" | "empty" | 404; raw: "ok" | 500 } = {
  files: {},
  commits: "ok",
  raw: "ok",
};
let asked: string[] = [];
function reset() {
  upstream.files = Object.fromEntries(Object.entries(LOCAL).map(([p, f]) => [p, readFileSync(join(PINNED, f), "utf8")]));
  upstream.commits = "ok";
  upstream.raw = "ok";
  asked = [];
}

let server: Server;
let base = "";
beforeAll(async () => {
  server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    if (url.pathname === `/api/repos/${REPO}/commits`) {
      asked.push(url.searchParams.get("sha") ?? "");
      if (upstream.commits === 404) return res.writeHead(404).end("{}");
      const sha = url.searchParams.get("path") === CONTRACT ? CONTRACT_SHA : RULES_SHA;
      return res.end(JSON.stringify(upstream.commits === "empty" ? [] : [{ sha }]));
    }
    const raw = url.pathname.match(new RegExp(`^/raw/${REPO}/([0-9a-f]{40})/(.+)$`));
    if (raw && upstream.raw === "ok" && raw[2] in upstream.files) return res.end(upstream.files[raw[2]]);
    res.writeHead(raw ? 500 : 404).end();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

const root = mkdtempSync(join(tmpdir(), "stp-drift-test-"));
afterAll(() => {
  server?.close();
  rmSync(root, { recursive: true, force: true });
});

/** A pin directory holding copies of the committed pinned files, with pin.json's track as given. */
function pinDir(track: string | undefined): string {
  const dir = mkdtempSync(join(root, "pins-"));
  for (const f of Object.values(LOCAL)) copyFileSync(join(PINNED, f), join(dir, f));
  copyFileSync(join(PINNED, "validations-pin.json"), join(dir, "validations-pin.json"));
  const { track: _drop, ...pin } = committedPin;
  writeFileSync(join(dir, "pin.json"), JSON.stringify(track === undefined ? pin : { ...pin, track }, null, 2) + "\n");
  return dir;
}
const readPinIn = (dir: string) => JSON.parse(readFileSync(join(dir, "pin.json"), "utf8"));

function run(...a: string[]): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [SCRIPT, ...(a.includes("--api-base") ? [] : ["--api-base", `${base}/api`, "--raw-base", `${base}/raw`]), ...a],
      { encoding: "utf8", env: { ...process.env, GITHUB_TOKEN: "" } },
      (e, stdout, stderr) => resolve({ status: e ? ((e as { code?: number }).code ?? null) : 0, stdout, stderr }),
    );
  });
}
const noStack = (stderr: string) => {
  expect(stderr).not.toMatch(/^\s+at /m);
  expect(stderr).not.toMatch(/^\w*Error\b/m);
};

describe("the drift check compares the pins with the branch they track", () => {
  it("the committed contract pin tracks release/5.12", () => {
    expect(committedPin.track).toBe("release/5.12");
  });

  it("checks the committed pins against their tracked branch when no --ref is given", async () => {
    reset();
    const r = await run("--check");
    expect(r.stderr).toBe("");
    expect(asked.length).toBeGreaterThan(0);
    expect(new Set(asked)).toEqual(new Set([committedPin.track]));
    expect(r.stdout).toContain(`match ${REPO}@${committedPin.track}`);
    expect(r.status).toBe(0);
  });

  it("follows whatever branch a pin directory tracks", async () => {
    reset();
    const r = await run("--check", "--pin-dir", pinDir("release/9.99"));
    expect(new Set(asked)).toEqual(new Set(["release/9.99"]));
    expect(r.stdout).toContain(`match ${REPO}@release/9.99`);
    expect(r.status).toBe(0);
  });

  it("compares with main when the pin tracks nothing", async () => {
    reset();
    const r = await run("--check", "--pin-dir", pinDir(undefined));
    expect(new Set(asked)).toEqual(new Set(["main"]));
    expect(r.status).toBe(0);
  });

  it("lets --ref override the track", async () => {
    reset();
    const r = await run("--check", "--ref", "main", "--pin-dir", pinDir("release/5.12"));
    expect(new Set(asked)).toEqual(new Set(["main"]));
    expect(r.stdout).toContain(`match ${REPO}@main`);
    expect(r.status).toBe(0);
  });

  for (const [what, path] of [
    ["contract", CONTRACT],
    ["validation rules", RULES],
    ["validation rules schema", SCHEMA],
  ] as const) {
    it(`reports DRIFT against the tracked branch when the ${what} moved`, async () => {
      reset();
      upstream.files[path] = upstream.files[path].replace(/\n$/, " \n");
      const r = await run("--check", "--pin-dir", pinDir("release/5.12"));
      expect(r.stderr).toContain(`DRIFT: the pinned ${what} differs from ${REPO}@release/5.12`);
      noStack(r.stderr);
      expect(r.status).toBe(1);
    });
  }
});

describe("a drift check that cannot read its source says UNCHECKED, never DRIFT", () => {
  const cases: [string, () => void, string[]][] = [
    ["the commits API answers 404", () => (upstream.commits = 404), []],
    ["the ref has no commit touching the files", () => (upstream.commits = "empty"), []],
    ["a pinned file cannot be downloaded", () => (upstream.raw = 500), []],
    ["the host refuses the connection", () => {}, ["--api-base", "http://127.0.0.1:1", "--raw-base", "http://127.0.0.1:1"]],
  ];
  for (const [name, setUp, extra] of cases) {
    it(`when ${name}`, async () => {
      reset();
      setUp();
      const r = await run("--check", "--pin-dir", pinDir("release/5.12"), ...extra);
      expect(r.stderr).toMatch(new RegExp(`^UNCHECKED: could not read ${REPO}@release/5\\.12: \\S`));
      noStack(r.stderr);
      expect(r.status).toBe(2);
    });
  }
});

describe("a re-pin keeps the branch the pin tracks", () => {
  it("re-pins from the tracked branch and keeps the track", async () => {
    reset();
    const dir = pinDir("release/5.12");
    const r = await run("--pin-dir", dir);
    expect(r.stderr).toBe("");
    expect(new Set(asked)).toEqual(new Set(["release/5.12"]));
    expect(readPinIn(dir)).toMatchObject({ ref: CONTRACT_SHA, track: "release/5.12" });
    expect(r.status).toBe(0);
  });

  it("--track sets the branch to re-pin from and to track", async () => {
    reset();
    const dir = pinDir("release/5.12");
    const r = await run("--pin-dir", dir, "--track", "release/5.13");
    expect(new Set(asked)).toEqual(new Set(["release/5.13"]));
    expect(readPinIn(dir)).toMatchObject({ ref: CONTRACT_SHA, track: "release/5.13" });
    expect(r.status).toBe(0);
  });

  it("--check --from-git compares the pins with a branch of a local clone", () => {
    const clone = mkdtempSync(join(root, "clone-"));
    const g = (...a: string[]) =>
      execFileSync("git", ["-C", clone, "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...a], { encoding: "utf8" }).trim();
    g("init", "-q");
    mkdirSync(join(clone, "json-api"));
    for (const [p, f] of Object.entries(LOCAL)) copyFileSync(join(PINNED, f), join(clone, p));
    g("add", "-A");
    g("commit", "-q", "-m", "files");
    g("branch", "release/5.12");
    writeFileSync(join(clone, CONTRACT), readFileSync(join(clone, CONTRACT), "utf8") + " ");
    g("commit", "-q", "-am", "moved on HEAD only");
    const check = (...a: string[]) => spawnSync(process.execPath, [SCRIPT, "--check", "--from-git", clone, ...a], { encoding: "utf8" });
    const green = check("--ref", "release/5.12");
    expect(green.stdout).toContain(`match ${clone}@release/5.12`);
    expect(green.status).toBe(0);
    const red = check();
    expect(red.stderr).toContain(`DRIFT: the pinned contract differs from ${clone}@HEAD`);
    expect(red.status).toBe(1);
    const missing = check("--ref", "no-such-branch");
    expect(missing.stderr).toMatch(new RegExp(`^UNCHECKED: could not read ${clone}@no-such-branch: \\S`));
    noStack(missing.stderr);
    expect(missing.status).toBe(2);
  });

  it("a re-pin from a local clone keeps the track too", () => {
    const clone = mkdtempSync(join(root, "clone-"));
    const g = (...a: string[]) =>
      execFileSync("git", ["-C", clone, "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...a], { encoding: "utf8" }).trim();
    g("init", "-q");
    mkdirSync(join(clone, "json-api"));
    for (const [p, f] of Object.entries(LOCAL)) copyFileSync(join(PINNED, f), join(clone, p));
    g("add", "-A");
    g("commit", "-q", "-m", "files");
    const dir = pinDir("release/5.12");
    execFileSync(process.execPath, [SCRIPT, "--from-git", clone, "--pin-dir", dir], { encoding: "utf8" });
    expect(readPinIn(dir)).toMatchObject({ ref: g("rev-parse", "HEAD"), track: "release/5.12" });
  });
});
