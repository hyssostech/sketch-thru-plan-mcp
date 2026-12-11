#!/usr/bin/env node
// Re-pin the STP OpenRPC contract and the call-validation rules from hyssostech/sketch-thru-plan-sdk-js.
//
//   node scripts/update-contract.mjs [--ref <branch|tag|sha>]                re-pin from GitHub (default: main)
//   node scripts/update-contract.mjs --check [--ref <ref>]                   exit 1 if a pin is behind <ref>
//   node scripts/update-contract.mjs --from-git <sdk-js clone> [--ref <ref>] re-pin from a local clone, with git
//                                                                            (no network; default ref: HEAD)
//   node scripts/update-contract.mjs --check-reachable [--remote <url>]      exit 1 if a pinned commit is on no
//                                     [--pin-dir <dir>]                      branch or tag of the remote; 2 if the
//                                                                            remote cannot be read; 1 if a pin
//                                                                            names no full commit SHA
//
// Each file is pinned to the last commit that touched it, and the pin files record that commit:
// contract/pin.json for the contract, contract/validations-pin.json for the rules and their schema.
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
const here = (p) => fileURLToPath(new URL(`../packages/contract-tools/contract/${p}`, import.meta.url));

/** What is pinned: each source path, where its copy goes, and which pin file records it. */
const CONTRACT = { path: "json-api/sketch-thru-plan-api.json", file: here("sketch-thru-plan-api.json") };
const RULES = { path: "json-api/sketch-thru-plan-validations.json", file: here("sketch-thru-plan-validations.json") };
const RULES_SCHEMA = { path: "json-api/sketch-thru-plan-validations.schema.json", file: here("sketch-thru-plan-validations.schema.json") };
const CONTRACT_PIN = here("pin.json");
const RULES_PIN = here("validations-pin.json");

const args = process.argv.slice(2);
const valueOf = (flag) => {
  const i = args.indexOf(flag);
  if (i === -1) return undefined;
  if (!args[i + 1] || args[i + 1].startsWith("--")) throw new Error(`${flag} needs a value`);
  return args[i + 1];
};
const check = args.includes("--check");
const fromGit = valueOf("--from-git");
const ref = valueOf("--ref") ?? (fromGit ? "HEAD" : "main");
if (check && fromGit) throw new Error("--check compares with GitHub; it does not combine with --from-git");

// ---- --check-reachable: every pinned commit is on a branch or tag of the remote --------------------
// A pin made with --from-git can name a commit that was never pushed; then nobody else can fetch what
// the tools were generated from. This fetches the remote's branches and tags (commits only, no trees
// or blobs) into a throwaway bare repo and asks git which of them contain each pinned commit.

if (args.includes("--check-reachable")) {
  const remote = valueOf("--remote") ?? `https://github.com/${REPO}.git`;
  const pinDir = valueOf("--pin-dir");
  const pinFile = (f, name) => (pinDir ? join(pinDir, name) : f);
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
    readPin("contract", pinFile(CONTRACT_PIN, "pin.json")),
    readPin("validation rules", pinFile(RULES_PIN, "validations-pin.json")),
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
        console.log(`reachable: the pinned ${p.what} commit ${p.ref.slice(0, 12)} is on ${on.length} ref(s) of ${remote}, e.g. ${on[0].replace(/^origin\//, "")}`);
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  process.exit(failed ? 1 : 0);
}

// ---- sources: GitHub, or a local clone through git -----------------------------------------------

const headers = process.env.GITHUB_TOKEN ? { authorization: `Bearer ${process.env.GITHUB_TOKEN}` } : {};
async function get(url, accept) {
  const res = await fetch(url, { headers: { ...headers, accept } });
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return res;
}
const git = (...a) => execFileSync("git", ["-C", fromGit, ...a], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });

/** The last commit at or before `ref` that touched `path`. */
async function lastCommit(path) {
  if (fromGit) {
    const sha = git("log", "-1", "--format=%H", ref, "--", path).trim();
    if (!sha) throw new Error(`${fromGit}@${ref}: no commit touches ${path}`);
    return sha;
  }
  const commits = await (
    await get(`https://api.github.com/repos/${REPO}/commits?sha=${encodeURIComponent(ref)}&path=${path}&per_page=1`, "application/vnd.github+json")
  ).json();
  if (!Array.isArray(commits) || commits.length === 0) throw new Error(`${REPO}@${ref}: no commit touches ${path}`);
  return commits[0].sha;
}

async function content(sha, path) {
  if (fromGit) return git("show", `${sha}:${path}`);
  return (await get(`https://raw.githubusercontent.com/${REPO}/${sha}/${path}`, "application/json")).text();
}

// ---- pin -----------------------------------------------------------------------------------------

const contractSha = await lastCommit(CONTRACT.path);
const contractText = await content(contractSha, CONTRACT.path);
const version = JSON.parse(contractText).info?.version;
if (!version) throw new Error(`${REPO}@${contractSha}: contract has no info.version`);

const rulesSha = await lastCommit(RULES.path);
const rulesText = await content(rulesSha, RULES.path);
const schemaText = await content(rulesSha, RULES_SCHEMA.path);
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
    console.log(`up to date: the pinned contract and validation rules match ${REPO}@${ref}`);
    process.exit(0);
  }
  for (const p of drift) console.error(`DRIFT: the pinned ${p.what} differs from ${REPO}@${ref} (${p.sha.slice(0, 12)}${p.label ? `, ${p.label}` : ""})`);
  console.error("Run `npm run contract:update`, then `npx vitest run -u`, and review the snapshot diff.");
  process.exit(1);
}

for (const p of pins) writeFileSync(p.file, p.text);
const source = fromGit ? `${REPO} (local clone ${fromGit})` : REPO;
writeFileSync(CONTRACT_PIN, JSON.stringify({ repo: REPO, path: CONTRACT.path, ref: contractSha, version }, null, 2) + "\n");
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
    `(version ${rules.version}). Now run \`npx vitest run -u\` and review the snapshot diff.`,
);
