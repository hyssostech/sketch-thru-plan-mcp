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
 * compare the pins with the branch they track (`track` in pin.json), never with main or HEAD; a re-pin
 * must keep the track; each file is read at its own last commit (the schema too); the pin records are
 * compared as well as the files; and a check that cannot reach its source, or times out, must say
 * UNCHECKED (exit 2), never pass for DRIFT (exit 1) with a stack trace. Bad arguments are refused in
 * one line. GitHub is served locally (--api-base, --raw-base), so no network is used. The full
 * mode-by-ref-source matrix is in ref-matrix.test.ts.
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
const committedPin = JSON.parse(readFileSync(join(PINNED, "pin.json"), "utf8"));
const committedRulesPin = JSON.parse(readFileSync(join(PINNED, "validations-pin.json"), "utf8"));
/** The commit a ref resolves to, and by default the last commit of each file: what the committed pins record. */
const TIP = "e".repeat(40);
const CONTRACT_SHA: string = committedPin.ref;
const RULES_SHA: string = committedRulesPin.ref;
const COMMITTED_SHAS = { [CONTRACT]: CONTRACT_SHA, [RULES]: RULES_SHA, [SCHEMA]: committedRulesPin.schemaRef as string };

/** What the fake GitHub serves, and what it was asked for. */
const upstream: {
  files: Record<string, string>;
  shas: Record<string, string>;
  commits: "ok" | "empty" | "gone" | 404;
  raw: "ok" | 500;
} = { files: {}, shas: {}, commits: "ok", raw: "ok" };
/** The refs resolved (commits without a path), the tips files were looked up at, and the raw reads. */
let asked: string[] = [];
let atTip: string[] = [];
let rawAsked: string[] = [];
function reset() {
  upstream.files = Object.fromEntries(Object.entries(LOCAL).map(([p, f]) => [p, readFileSync(join(PINNED, f), "utf8")]));
  upstream.shas = { ...COMMITTED_SHAS };
  upstream.commits = "ok";
  upstream.raw = "ok";
  asked = [];
  atTip = [];
  rawAsked = [];
}

let server: Server;
let base = "";
beforeAll(async () => {
  server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    // GitHub answers 404 for a ref it does not have, and 404 for a repo it does not have (STP-1879).
    if (url.pathname === `/api/repos/${REPO}`) return res.writeHead(upstream.commits === 404 ? 404 : 200).end("{}");
    const ref = url.pathname.match(new RegExp(`^/api/repos/${REPO}/git/ref/(heads|tags)/(.+)$`));
    if (ref) {
      if (upstream.commits === 404 || upstream.commits === "gone" || ref[1] === "tags") return res.writeHead(404).end('{"message":"Not Found"}');
      asked.push(decodeURIComponent(ref[2]));
      return res.end(JSON.stringify({ object: { sha: TIP, type: "commit" } }));
    }
    if (url.pathname === `/api/repos/${REPO}/commits`) {
      const path = url.searchParams.get("path");
      atTip.push(url.searchParams.get("sha") ?? "");
      if (upstream.commits === 404) return res.writeHead(404).end("{}");
      const sha = upstream.shas[path ?? ""];
      // "empty": the ref resolves, but no commit at it touches the files.
      return res.end(JSON.stringify((upstream.commits === "empty" && path !== null) || !sha ? [] : [{ sha }]));
    }
    const raw = url.pathname.match(new RegExp(`^/raw/${REPO}/([0-9a-f]{40})/(.+)$`));
    if (raw) rawAsked.push(`${raw[1]}:${raw[2]}`);
    // A file is served only at its own last commit, so a file read at another commit is caught.
    if (raw && upstream.raw === "ok" && raw[2] in upstream.files && upstream.shas[raw[2]] === raw[1]) {
      return res.end(upstream.files[raw[2]]);
    }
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
function pinDir(track: string | undefined, contractPin: object = {}, rulesPin: object = committedRulesPin): string {
  const dir = mkdtempSync(join(root, "pins-"));
  for (const f of Object.values(LOCAL)) copyFileSync(join(PINNED, f), join(dir, f));
  writeFileSync(join(dir, "validations-pin.json"), JSON.stringify(rulesPin, null, 2) + "\n");
  const { track: _drop, ...pin } = { ...committedPin, ...contractPin };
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
    expect(new Set(atTip)).toEqual(new Set([TIP]));
    expect(r.stdout).toContain(`match ${REPO}@${committedPin.track} (${TIP.slice(0, 12)})`);
    expect(r.status).toBe(0);
  });

  it("follows whatever branch a pin directory tracks", async () => {
    reset();
    const r = await run("--check", "--pin-dir", pinDir("release/9.99"));
    expect(new Set(asked)).toEqual(new Set(["release/9.99"]));
    expect(r.stdout).toContain(`match ${REPO}@release/9.99`);
    expect(r.status).toBe(0);
  });

  it("refuses, reading nothing, when the pin tracks nothing and no --ref is given (never main)", async () => {
    reset();
    const r = await run("--check", "--pin-dir", pinDir(undefined));
    expect(r.stderr).toMatch(/^REFUSED: no ref to read: .*--ref/);
    noStack(r.stderr);
    expect(asked).toEqual([]);
    expect(r.status).toBe(1);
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

describe("a ref the source does not have is INVALID, never UNCHECKED or DRIFT (N-T)", () => {
  for (const [what, extra] of [["the tracked branch", []], ["--ref", ["--ref", "release/9.99"]]] as const) {
    it(`when ${what} is gone from GitHub`, async () => {
      reset();
      upstream.commits = "gone";
      const r = await run("--check", "--pin-dir", pinDir("release/9.99"), ...extra);
      expect(r.stderr).toMatch(new RegExp(`^INVALID: (--ref|the tracked branch) release/9\\.99 is no branch(, tag or commit)? of ${REPO}`));
      expect(r.stderr.trim().split("\n")).toHaveLength(1);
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
      expect(r.stderr).toMatch(new RegExp(`^UNCHECKED: could not read ${REPO}@release/5\\.12( \\([0-9a-f]{12}\\))?: \\S`));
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

  /** A local clone with release/5.12 at the pinned files and main one commit past it. */
  function clone(): { dir: string; g: (...a: string[]) => string } {
    const dir = mkdtempSync(join(root, "clone-"));
    const g = (...a: string[]) =>
      execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...a], { encoding: "utf8" }).trim();
    g("init", "-q", "-b", "main");
    mkdirSync(join(dir, "json-api"));
    for (const [p, f] of Object.entries(LOCAL)) copyFileSync(join(PINNED, f), join(dir, p));
    g("add", "-A");
    g("commit", "-q", "-m", "files");
    g("branch", "release/5.12");
    writeFileSync(join(dir, CONTRACT), readFileSync(join(dir, CONTRACT), "utf8") + " ");
    g("commit", "-q", "-am", "moved on main only");
    return { dir, g };
  }

  it("--check --from-git compares the pins with the tracked branch of a local clone, never its HEAD", () => {
    const { dir: c, g } = clone();
    const pins = pinDir("release/5.12");
    const pin = spawnSync(process.execPath, [SCRIPT, "--from-git", c, "--pin-dir", pins], { encoding: "utf8" });
    expect(pin.stderr).toBe("");
    expect(readPinIn(pins)).toMatchObject({ ref: g("rev-parse", "release/5.12"), track: "release/5.12" });
    const check = (...a: string[]) =>
      spawnSync(process.execPath, [SCRIPT, "--check", "--from-git", c, "--pin-dir", pins, ...a], { encoding: "utf8" });
    // HEAD is on main, one commit past the track: the check still reads release/5.12.
    const green = check();
    expect(green.stdout).toContain(`match ${c}@release/5.12 (${g("rev-parse", "release/5.12").slice(0, 12)})`);
    expect(green.status).toBe(0);
    const red = check("--ref", "main");
    expect(red.stderr).toContain(`DRIFT: the pinned contract differs from ${c}@main`);
    expect(red.status).toBe(1);
    // A ref that is not there is a wrong name, not an unreadable source (N-T): INVALID, exit 1.
    const missing = check("--ref", "no-such-branch");
    expect(missing.stderr).toMatch(new RegExp(`^INVALID: --ref no-such-branch is no branch, tag or commit of ${c}; `));
    noStack(missing.stderr);
    expect(missing.status).toBe(1);
  });

  it("a re-pin from a local clone keeps the track too", () => {
    const { dir: c, g } = clone();
    const dir = pinDir("release/5.12");
    execFileSync(process.execPath, [SCRIPT, "--from-git", c, "--pin-dir", dir], { encoding: "utf8" });
    expect(readPinIn(dir)).toMatchObject({ ref: g("rev-parse", "release/5.12"), track: "release/5.12" });
  });
});

describe("each file is read at its own last commit, and the pin records say which (G5)", () => {
  it("reads the schema at the commit that last touched it, not at the rules' commit, and records it", async () => {
    reset();
    const [c, d, f] = ["c", "d", "f"].map((x) => x.repeat(40));
    upstream.shas = { [CONTRACT]: c, [RULES]: d, [SCHEMA]: f };
    const dir = pinDir("release/5.12");
    const r = await run("--pin-dir", dir);
    expect(r.stderr).toBe("");
    expect(rawAsked.sort()).toEqual([`${c}:${CONTRACT}`, `${d}:${RULES}`, `${f}:${SCHEMA}`].sort());
    expect(JSON.parse(readFileSync(join(dir, "validations-pin.json"), "utf8"))).toMatchObject({ ref: d, schemaRef: f });
    expect(readPinIn(dir)).toMatchObject({ ref: c });
    expect(r.status).toBe(0);
    const again = await run("--check", "--pin-dir", dir);
    expect(again.stdout).toMatch(/^up to date: /);
    expect(again.status).toBe(0);
  });
});

describe("--check compares the pin records, not only the pinned files (N1, N2, R9)", () => {
  const cases: [string, string, object, object][] = [
    ["pin.json", "ref", { ref: "a".repeat(40) }, {}],
    ["pin.json", "version", { version: "0.0.0" }, {}],
    ["pin.json", "path", { path: "elsewhere.json" }, {}],
    ["validations-pin.json", "ref", {}, { ref: "a".repeat(40) }],
    ["validations-pin.json", "schemaRef", {}, { schemaRef: "a".repeat(40) }],
    ["validations-pin.json", "contractVersion", {}, { contractVersion: "0.0.0" }],
    ["validations-pin.json", "version", {}, { version: "0.0.0" }],
  ];
  for (const [file, field, contractPin, rulesPin] of cases) {
    it(`reports DRIFT when ${file} records another ${field}`, async () => {
      reset();
      const r = await run("--check", "--pin-dir", pinDir("release/5.12", contractPin, { ...committedRulesPin, ...rulesPin }));
      expect(r.stderr).toMatch(new RegExp(`^DRIFT: \\S*${file.replace(".", "\\.")} records ${field} `, "m"));
      expect(r.stderr.match(/^DRIFT:/gm)).toHaveLength(1);
      noStack(r.stderr);
      expect(r.status).toBe(1);
    });
  }

  it("reports DRIFT when validations-pin.json records no schemaRef", async () => {
    reset();
    const { schemaRef: _drop, ...old } = committedRulesPin;
    const r = await run("--check", "--pin-dir", pinDir("release/5.12", {}, old));
    expect(r.stderr).toMatch(/^DRIFT: \S*validations-pin\.json records no schemaRef, but /m);
    expect(r.status).toBe(1);
  });
});

describe("a source whose rules and contract disagree is INVALID, in one line (G4)", () => {
  for (const mode of [["--check"], []]) {
    it(`${mode.length ? "--check" : "a re-pin"} refuses, changing nothing`, async () => {
      reset();
      upstream.files[RULES] = upstream.files[RULES].replace(/"contractVersion":\s*"[^"]*"/, '"contractVersion": "0.0.0"');
      const dir = pinDir("release/5.12");
      const before = Object.values(LOCAL).map((f) => readFileSync(join(dir, f), "utf8"));
      const r = await run(...mode, "--pin-dir", dir);
      expect(r.stderr).toMatch(/^INVALID: at .* the validation rules .* were checked against contract "0\.0\.0", but the contract .* is \S+; pin a ref where they agree\.\n$/);
      noStack(r.stderr);
      expect(Object.values(LOCAL).map((f) => readFileSync(join(dir, f), "utf8"))).toEqual(before);
      expect(r.status).toBe(1);
    });
  }
});

describe("bad arguments are refused in one line, before anything is read (N6, R12)", () => {
  const cases: [string, string[], RegExp][] = [
    ["an unknown argument", ["--chek"], /^REFUSED: unknown argument "--chek"/],
    ["a flag with no value at the end", ["--ref"], /^REFUSED: --ref needs a value\./],
    ["a flag followed by another flag", ["--ref", "--check"], /^REFUSED: --ref needs a value\./],
    ["a flag with an empty value", ["--ref", ""], /^REFUSED: --ref needs a value\./],
    ["a flag given twice", ["--ref", "main", "--ref", "main"], /^REFUSED: --ref is given twice\./],
    ["a timeout that is not a number", ["--timeout", "soon"], /^INVALID: --timeout "soon" is not a positive number/],
    ["a --track that is not a branch name", ["--track", "a..b"], /^INVALID: --track "a\.\.b" is not a valid branch name/],
    ["--ref HEAD", ["--ref", "HEAD"], /^REFUSED: --ref HEAD names whatever is checked out/],
    ["--ref main@{1}", ["--ref", "main@{1}"], /^REFUSED: --ref main@\{1\} names whatever is checked out/],
  ];
  for (const [name, args, want] of cases) {
    it(`refuses ${name}`, async () => {
      reset();
      const r = await run("--check", "--pin-dir", pinDir("release/5.12"), ...args);
      expect(r.stderr).toMatch(want);
      expect(r.stderr.trim().split("\n")).toHaveLength(1);
      noStack(r.stderr);
      expect(asked).toEqual([]);
      expect(r.stdout).toBe("");
      expect(r.status).toBe(1);
    });
  }
});

describe("a source that does not answer times out as UNCHECKED, never hangs", () => {
  it("--check with --timeout 1 against a host that never answers exits 2 within a few seconds", async () => {
    const sockets: import("node:net").Socket[] = [];
    const hang = createServer(() => {});
    hang.on("connection", (s) => sockets.push(s));
    await new Promise<void>((r) => hang.listen(0, "127.0.0.1", r));
    const at = `http://127.0.0.1:${(hang.address() as AddressInfo).port}`;
    try {
      const started = Date.now();
      const r = await run("--check", "--pin-dir", pinDir("release/5.12"), "--timeout", "1", "--api-base", `${at}/api`, "--raw-base", `${at}/raw`);
      expect(r.stderr).toMatch(new RegExp(`^UNCHECKED: could not read ${REPO}@release/5\\.12: .*timed out after 1 s`));
      noStack(r.stderr);
      expect(r.status).toBe(2);
      expect(Date.now() - started).toBeLessThan(15_000);
    } finally {
      for (const s of sockets) s.destroy();
      hang.close();
    }
  }, 30_000);
});
