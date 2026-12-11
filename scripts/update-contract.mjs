#!/usr/bin/env node
// Re-pin the STP OpenRPC contract and the call-validation rules from hyssostech/sketch-thru-plan-sdk-js.
//
//   node scripts/update-contract.mjs [--ref <branch|tag|sha>]                re-pin from GitHub (default: the
//                                    [--track <branch>]                      tracked branch, else main)
//   node scripts/update-contract.mjs --check [--ref <ref>]                   exit 1 if a pin differs from <ref>
//                                                                            (default: the tracked branch, else
//                                                                            main); 2 if the source cannot be read
//   node scripts/update-contract.mjs --from-git <sdk-js clone> [--ref <ref>] re-pin from a local clone, with git
//                                    [--check] [--track <branch>]            (no network; default ref: HEAD)
//   node scripts/update-contract.mjs --check-reachable [--remote <url>]      exit 1 if a pinned commit is on no
//                                     [--pin-dir <dir>]                      branch or tag of the remote; 2 if the
//                                                                            remote cannot be read; 1 if a pin
//                                                                            names no full commit SHA
//
// Each file is pinned to the last commit that touched it, and the pin files record that commit:
// contract/pin.json for the contract, contract/validations-pin.json for the rules and their schema.
// pin.json's `track` names the branch the pins follow (release/5.12: STP 5.12 ships contract 0.9.11.x,
// not main's line). --check and a GitHub re-pin default to it, a re-pin keeps it, and --track sets it.
// After a re-pin, regenerate the tool snapshot (`npx vitest run -u`) and review its diff: that diff is
// what agents will see change.
//
// Credential-free: both GitHub endpoints are public. GITHUB_TOKEN, when set, only raises the rate limit.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = "hyssostech/sketch-thru-plan-sdk-js";

const args = process.argv.slice(2);
const valueOf = (flag) => {
  const i = args.indexOf(flag);
  if (i === -1) return undefined;
  if (!args[i + 1] || args[i + 1].startsWith("--")) throw new Error(`${flag} needs a value`);
  return args[i + 1];
};
// --pin-dir reads and writes the pins and pinned files in another directory (tests use it).
const pinDir = valueOf("--pin-dir");
const here = (p) => (pinDir ? join(pinDir, p) : fileURLToPath(new URL(`../packages/contract-tools/contract/${p}`, import.meta.url)));

/** What is pinned: each source path, where its copy goes, and which pin file records it. */
const CONTRACT = { path: "json-api/sketch-thru-plan-api.json", file: here("sketch-thru-plan-api.json") };
const RULES = { path: "json-api/sketch-thru-plan-validations.json", file: here("sketch-thru-plan-validations.json") };
const RULES_SCHEMA = { path: "json-api/sketch-thru-plan-validations.schema.json", file: here("sketch-thru-plan-validations.schema.json") };
const CONTRACT_PIN = here("pin.json");
const RULES_PIN = here("validations-pin.json");

const check = args.includes("--check");
const fromGit = valueOf("--from-git");
/** The branch the pins follow: --track, else pin.json's track (absent: main). */
const track = valueOf("--track") ?? (() => {
  try {
    const t = JSON.parse(readFileSync(CONTRACT_PIN, "utf8")).track;
    return typeof t === "string" && t ? t : undefined;
  } catch {
    return undefined;
  }
})();
const ref = valueOf("--ref") ?? (fromGit ? "HEAD" : (track ?? "main"));

// ---- --check-reachable: every pinned commit is on a branch or tag of the remote --------------------
// A pin made with --from-git can name a commit that was never pushed; then nobody else can fetch what
// the tools were generated from. This fetches the remote's branches and tags (commits only, no trees
// or blobs) into a throwaway bare repo and asks git which of them contain each pinned commit.

if (args.includes("--check-reachable")) {
  const remote = valueOf("--remote") ?? `https://github.com/${REPO}.git`;
  // Each pin must name a full commit SHA, checked before anything is fetched; a pin that does not is
  // refused with the reason (exit 1), never a stack trace.
  const readPin = (what, file) => {
    const refuse = (why) => {
      console.error(`INVALID: the ${what} pin (${file}) ${why}; re-pin with npm run contract:update.`);
      process.exit(1);
    };
    let text;
    try { text = readFileSync(file, "utf8"); }
    catch (e) { refuse(`cannot be read (${e.code === "ENOENT" ? "no such file" : (e.code ?? "unreadable")})`); }
    let pin;
    try { pin = JSON.parse(text); } catch { refuse("is not JSON"); }
    const ref = pin && typeof pin === "object" ? pin.ref : undefined;
    if (typeof ref !== "string" || !/^[0-9a-f]{40}$/.test(ref)) {
      refuse(`has ${ref === undefined ? "no ref" : `ref ${JSON.stringify(ref)}`}, not a full 40-character commit SHA`);
    }
    return { what, ref };
  };
  const pinned = [
    readPin("contract", CONTRACT_PIN),
    readPin("validation rules", RULES_PIN),
  ];
  const dir = mkdtempSync(join(tmpdir(), "stp-pin-"));
  const bare = (...a) => execFileSync("git", ["-C", dir, ...a], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  let failed = false;
  try {
    bare("init", "-q", "--bare");
    try {
      bare("fetch", "-q", "--filter=tree:0", remote, "+refs/heads/*:refs/remotes/origin/*", "+refs/tags/*:refs/tags/*");
    } catch (e) {
      console.error(`UNCHECKED: could not fetch the branches and tags of ${remote}: ${String(e.stderr ?? e.message).trim()}`);
      process.exit(2);
    }
    for (const p of pinned) {
      const on = (() => {
        try {
          bare("cat-file", "-e", `${p.ref}^{commit}`);
        } catch {
          return [];
        }
        return bare("for-each-ref", "--contains", p.ref, "--format=%(refname:short)").split("\n").filter(Boolean);
      })();
      if (on.length === 0) {
        failed = true;
        console.error(`UNREACHABLE: the pinned ${p.what} commit ${p.ref.slice(0, 12)} is on no branch or tag of ${remote}; push it, or re-pin to a pushed commit.`);
      } else {
        // Name the tracked branch when the commit is on it; say so when it is reachable but not on it.
        const where = !track
          ? `e.g. ${on[0].replace(/^origin\//, "")}`
          : on.includes(`origin/${track}`)
            ? `including the tracked branch ${track}`
            : `e.g. ${on[0].replace(/^origin\//, "")}; not on the tracked branch ${track}`;
        console.log(`reachable: the pinned ${p.what} commit ${p.ref.slice(0, 12)} is on ${on.length} ref(s) of ${remote}, ${where}`);
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  process.exit(failed ? 1 : 0);
}

// ---- sources: GitHub, or a local clone through git -----------------------------------------------

// --api-base and --raw-base stand in for the two GitHub hosts (tests serve them locally).
const API = valueOf("--api-base") ?? "https://api.github.com";
const RAW = valueOf("--raw-base") ?? "https://raw.githubusercontent.com";
const headers = process.env.GITHUB_TOKEN ? { authorization: `Bearer ${process.env.GITHUB_TOKEN}` } : {};
async function get(url, accept) {
  const res = await fetch(url, { headers: { ...headers, accept } });
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return res;
}
const git = (...a) =>
  execFileSync("git", ["-C", fromGit, ...a], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
const SOURCE = `${fromGit ?? REPO}@${ref}`;

/** A failure to read the source (HTTP error, refused connection, missing commit): not drift. */
class Unreadable extends Error {}
async function reading(what, read) {
  try {
    return await read();
  } catch (e) {
    if (e instanceof Unreadable) throw e;
    const why = String(e.stderr || e.message).trim().split("\n")[0];
    throw new Unreadable(`${what}: ${why}${e.cause ? ` (${e.cause.code ?? e.cause.message})` : ""}`);
  }
}

/** The last commit at or before `ref` that touched `path`. */
function lastCommit(path) {
  return reading(`the last commit touching ${path}`, async () => {
    const sha = fromGit
      ? git("log", "-1", "--format=%H", ref, "--", path).trim()
      : (await (
          await get(`${API}/repos/${REPO}/commits?sha=${encodeURIComponent(ref)}&path=${path}&per_page=1`, "application/vnd.github+json")
        ).json())?.[0]?.sha;
    if (!sha) throw new Unreadable(`no commit touches ${path}`);
    return sha;
  });
}

function content(sha, path) {
  return reading(`${path} at ${sha.slice(0, 12)}`, async () =>
    fromGit ? git("show", `${sha}:${path}`) : (await get(`${RAW}/${REPO}/${sha}/${path}`, "application/json")).text(),
  );
}

// ---- pin -----------------------------------------------------------------------------------------

// A source that cannot be read is UNCHECKED (exit 2), with the reason and no stack: it is not drift.
const [contractSha, rulesSha, contractText, rulesText, schemaText] = await (async () => {
  try {
    const contractSha = await lastCommit(CONTRACT.path);
    const rulesSha = await lastCommit(RULES.path);
    return [contractSha, rulesSha, await content(contractSha, CONTRACT.path), await content(rulesSha, RULES.path), await content(rulesSha, RULES_SCHEMA.path)];
  } catch (e) {
    if (!(e instanceof Unreadable)) throw e;
    console.error(`${check ? "UNCHECKED" : "NOT PINNED"}: could not read ${SOURCE}: ${e.message}`);
    process.exit(2);
  }
})();
const version = JSON.parse(contractText).info?.version;
if (!version) throw new Error(`${REPO}@${contractSha}: contract has no info.version`);
const rules = JSON.parse(rulesText);
if (rules.contractVersion !== version) {
  throw new Error(
    `${REPO}@${rulesSha.slice(0, 12)}: the validation rules were checked against contract ${rules.contractVersion}, ` +
      `but the contract at ${contractSha.slice(0, 12)} is ${version}; pin a ref where they agree.`,
  );
}

const pins = [
  { what: "contract", file: CONTRACT.file, text: contractText, sha: contractSha, label: `version ${version}` },
  { what: "validation rules", file: RULES.file, text: rulesText, sha: rulesSha, label: `version ${rules.version}` },
  { what: "validation rules schema", file: RULES_SCHEMA.file, text: schemaText, sha: rulesSha, label: "" },
];

if (check) {
  const drift = pins.filter((p) => readFileSync(p.file, "utf8") !== p.text);
  if (drift.length === 0) {
    console.log(`up to date: the pinned contract and validation rules match ${SOURCE}`);
    process.exit(0);
  }
  for (const p of drift) console.error(`DRIFT: the pinned ${p.what} differs from ${SOURCE} (${p.sha.slice(0, 12)}${p.label ? `, ${p.label}` : ""})`);
  console.error("Run `npm run contract:update`, then `npx vitest run -u`, and review the snapshot diff.");
  process.exit(1);
}

for (const p of pins) writeFileSync(p.file, p.text);
const source = fromGit ? `${REPO} (local clone ${fromGit}@${ref})` : SOURCE;
writeFileSync(CONTRACT_PIN, JSON.stringify({ repo: REPO, path: CONTRACT.path, ref: contractSha, version, ...(track ? { track } : {}) }, null, 2) + "\n");
writeFileSync(
  RULES_PIN,
  JSON.stringify(
    { repo: REPO, path: RULES.path, schemaPath: RULES_SCHEMA.path, ref: rulesSha, version: rules.version, contractVersion: rules.contractVersion },
    null,
    2,
  ) + "\n",
);
console.log(
  `pinned ${source}: contract ${contractSha.slice(0, 12)} (version ${version}), validation rules ${rulesSha.slice(0, 12)} ` +
    `(version ${rules.version})${track ? `, tracking ${track}` : ""}. Now run \`npx vitest run -u\` and review the snapshot diff.`,
);
