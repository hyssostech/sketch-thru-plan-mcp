#!/usr/bin/env node
// Re-pin the STP OpenRPC contract and the call-validation rules from hyssostech/sketch-thru-plan-sdk-js.
//
//   node scripts/update-contract.mjs [--ref <ref>] [--track <branch>]          re-pin from GitHub
//   node scripts/update-contract.mjs --check [--ref <ref>]                     exit 1 if a pin differs from the source
//   node scripts/update-contract.mjs --from-git <clone> [--check] [--ref <ref>] the same, read from a local clone
//   node scripts/update-contract.mjs --check-reachable [--remote <url>]        exit 1 if a pinned commit is on no
//                                                                              branch or tag of the remote
//   Common: [--pin-dir <dir>] [--timeout <seconds>, default 120]
//
// Which ref is read (one rule for every mode): --ref, else pin.json's `track` (--track stands in for it),
// else the run is refused. HEAD is never read and main is never a default. The ref is first resolved to
// one commit, which is printed; in a clone, a local branch that differs from origin/<branch> is refused.
// Each file is then pinned to the last commit at or before it that touched the file, and the pin files
// record those commits: contract/pin.json for the contract, contract/validations-pin.json for the rules
// (`ref`) and their schema (`schemaRef`). A re-pin keeps the track; --track sets it. --check compares the
// pinned files and the pin records with the source.
//
// Exit codes: 0 up to date or pinned; 1 DRIFT, UNREACHABLE, INVALID (a bad pin, source or argument) or
// REFUSED (no ref, or an ambiguous one); 2 UNCHECKED or NOT PINNED (the source could not be read or timed out).
// After a re-pin, regenerate the tool snapshot (`npx vitest run -u`) and review its diff.
//
// Credential-free: both GitHub endpoints are public. GITHUB_TOKEN, when set, only raises the rate limit.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = "hyssostech/sketch-thru-plan-sdk-js";

/** One-line refusals: a bad pin, source or argument is INVALID, a missing or ambiguous ref is REFUSED. */
const invalid = (why) => {
  console.error(`INVALID: ${why}`);
  process.exit(1);
};
const refused = (why) => {
  console.error(`REFUSED: ${why}`);
  process.exit(1);
};

// ---- arguments: every flag is known, every value present, none repeated --------------------------
const VALUED = ["--pin-dir", "--from-git", "--track", "--ref", "--remote", "--api-base", "--raw-base", "--timeout"];
const SWITCHES = ["--check", "--check-reachable"];
const opt = {};
for (let i = 2; i < process.argv.length; i++) {
  const a = process.argv[i];
  if (!VALUED.includes(a) && !SWITCHES.includes(a)) refused(`unknown argument ${JSON.stringify(a)}; see the header of scripts/update-contract.mjs.`);
  if (a in opt) refused(`${a} is given twice.`);
  if (SWITCHES.includes(a)) opt[a] = true;
  else {
    const v = process.argv[++i];
    if (v === undefined || v === "" || v.startsWith("--")) refused(`${a} needs a value.`);
    opt[a] = v;
  }
}
const check = opt["--check"] === true;
const reachable = opt["--check-reachable"] === true;
const fromGit = opt["--from-git"];
const seconds = opt["--timeout"] === undefined ? 120 : Number(opt["--timeout"]);
if (!(seconds > 0)) invalid(`--timeout ${JSON.stringify(opt["--timeout"])} is not a positive number of seconds.`);
const TIMEOUT = seconds * 1000;

// --pin-dir reads and writes the pins and pinned files in another directory (tests use it).
const pinDir = opt["--pin-dir"];
const here = (p) => (pinDir ? join(pinDir, p) : fileURLToPath(new URL(`../packages/contract-tools/contract/${p}`, import.meta.url)));

/** What is pinned: each source path, where its copy goes, and which pin file records it. */
const CONTRACT = { path: "json-api/sketch-thru-plan-api.json", file: here("sketch-thru-plan-api.json") };
const RULES = { path: "json-api/sketch-thru-plan-validations.json", file: here("sketch-thru-plan-validations.json") };
const RULES_SCHEMA = { path: "json-api/sketch-thru-plan-validations.schema.json", file: here("sketch-thru-plan-validations.schema.json") };
const CONTRACT_PIN = here("pin.json");
const RULES_PIN = here("validations-pin.json");

/** Run git with a timeout; a timeout is reported as such, never as a hang. */
const TimedOut = (e) => e.code === "ETIMEDOUT" || (e.signal && !e.status);
function runGit(argv, opts = {}) {
  try {
    return execFileSync("git", argv, {
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
      timeout: TIMEOUT,
      killSignal: "SIGKILL",
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_NO_LAZY_FETCH: "1" },
      ...opts,
    });
  } catch (e) {
    if (TimedOut(e)) e.message = `git ${argv.find((a, i) => i > 0 && argv[i - 1] !== "-C" && !a.startsWith("-"))} timed out after ${seconds} s`;
    throw e;
  }
}

/** A branch name git accepts (git itself decides, so the rule is not written twice). */
function branchName(name) {
  if (typeof name !== "string" || name === "" || name.startsWith("-")) return false;
  try {
    runGit(["check-ref-format", `refs/heads/${name}`]);
    return true;
  } catch {
    return false;
  }
}

// ---- the one ref rule: --ref, else the pin's track (--track stands in for it), else refuse ----------
/** pin.json as an object; absent is {} (it tracks nothing); unreadable, unparsable or not an object is INVALID. */
const pinRecord = (() => {
  let text;
  try {
    text = readFileSync(CONTRACT_PIN, "utf8");
  } catch (e) {
    if (e.code === "ENOENT") return {};
    invalid(`the contract pin (${CONTRACT_PIN}) cannot be read (${e.code ?? "unreadable"}).`);
  }
  let pin;
  try {
    pin = JSON.parse(text);
  } catch {
    invalid(`the contract pin (${CONTRACT_PIN}) is not JSON; fix it, or remove it and re-pin with --track <branch>.`);
  }
  if (!pin || typeof pin !== "object" || Array.isArray(pin)) invalid(`the contract pin (${CONTRACT_PIN}) is not a JSON object; fix it, or remove it and re-pin with --track <branch>.`);
  return pin;
})();

const track = (() => {
  if (opt["--track"] !== undefined) {
    if (!branchName(opt["--track"])) invalid(`--track ${JSON.stringify(opt["--track"])} is not a valid branch name.`);
    return opt["--track"];
  }
  if (!("track" in pinRecord)) return undefined;
  const t = pinRecord.track;
  if (!branchName(t)) invalid(`the track in the contract pin (${CONTRACT_PIN}) is ${JSON.stringify(t)}, not a valid branch name; fix it, or re-pin with --track <branch>.`);
  return t;
})();

const refArg = opt["--ref"];
if (refArg !== undefined && (refArg.startsWith("-") || /^(HEAD|@)([~^@:]|$)/.test(refArg) || refArg.includes("@{"))) {
  refused(`--ref ${refArg} names whatever is checked out, not a fixed ref; name a branch, tag or commit.`);
}
const name = refArg ?? track;
// The reachability check reads only the pins, so its own refusals of a bad pin come first.
if (name === undefined && !reachable) {
  refused(`no ref to read: pin.json tracks no branch and no --ref was given; pass --ref <branch|tag|sha>, or re-pin with --track <branch>.`);
}
const via = refArg !== undefined ? `the ref ${name}` : `the tracked branch ${name}`;

// ---- --check-reachable: every pinned commit is on a branch or tag of the remote --------------------
// A pin made with --from-git can name a commit that was never pushed; then nobody else can fetch what
// the tools were generated from. This fetches the remote's branches and tags (commits only, no trees
// or blobs) into a throwaway bare repo and asks git which of them contain each pinned commit.

if (reachable) {
  const remote = opt["--remote"] ?? `https://github.com/${REPO}.git`;
  // Each pin must name full commit SHAs, checked before anything is fetched; a pin that does not is
  // refused with the reason (exit 1), never a stack trace.
  const readPin = (what, file, keys) => {
    const refuse = (why) => invalid(`the ${what} pin (${file}) ${why}; re-pin with npm run contract:update.`);
    let text;
    try { text = readFileSync(file, "utf8"); }
    catch (e) { refuse(`cannot be read (${e.code === "ENOENT" ? "no such file" : (e.code ?? "unreadable")})`); }
    let pin;
    try { pin = JSON.parse(text); } catch { refuse("is not JSON"); }
    return keys.filter((k) => k === "ref" || (pin && typeof pin === "object" && k in pin)).map((k) => {
      const ref = pin && typeof pin === "object" ? pin[k] : undefined;
      if (typeof ref !== "string" || !/^[0-9a-f]{40}$/.test(ref)) {
        refuse(`has ${ref === undefined ? `no ${k}` : `${k} ${JSON.stringify(ref)}`}, not a full 40-character commit SHA`);
      }
      return { what: k === "schemaRef" ? `${what} schema` : what, ref };
    });
  };
  const pinned = [...readPin("contract", CONTRACT_PIN, ["ref"]), ...readPin("validation rules", RULES_PIN, ["ref", "schemaRef"])];
  if (name === undefined) {
    refused(`no ref to report against: pin.json tracks no branch and no --ref was given; pass --ref <branch|tag>, or re-pin with --track <branch>.`);
  }
  const dir = mkdtempSync(join(tmpdir(), "stp-pin-"));
  const bare = (...a) => runGit(["-C", dir, ...a]);
  let failed = false;
  try {
    bare("init", "-q", "--bare");
    try {
      bare("fetch", "-q", "--no-tags", "--filter=tree:0", remote, "+refs/heads/*:refs/remotes/origin/*", "+refs/tags/*:refs/tags/*");
    } catch (e) {
      console.error(`UNCHECKED: could not fetch the branches and tags of ${remote}: ${String(TimedOut(e) ? e.message : (e.stderr || e.message)).trim()}`);
      process.exit(2);
    }
    const exists = (r) => {
      try { bare("rev-parse", "--verify", "-q", `${r}^{commit}`); return true; } catch { return false; }
    };
    const named = [`origin/${name}`, name].find((r) => exists(r));
    for (const p of pinned) {
      const on = exists(p.ref) ? bare("for-each-ref", "--contains", p.ref, "--format=%(refname:short)").split("\n").filter(Boolean) : [];
      if (on.length === 0) {
        failed = true;
        console.error(`UNREACHABLE: the pinned ${p.what} commit ${p.ref.slice(0, 12)} is on no branch or tag of ${remote}; push it, or re-pin to a pushed commit.`);
        continue;
      }
      // Say whether the commit is on the resolved ref: reachable from elsewhere only is worth knowing.
      let isOn = false;
      if (named) {
        try { bare("merge-base", "--is-ancestor", p.ref, named); isOn = true; } catch { isOn = false; }
      }
      const eg = `e.g. ${on[0].replace(/^origin\//, "")}`;
      const where = !named
        ? `${eg}; ${via} is no branch, tag or commit of the remote`
        : isOn ? `including ${via}` : `${eg}; not on ${via}`;
      console.log(`reachable: the pinned ${p.what} commit ${p.ref.slice(0, 12)} is on ${on.length} ref(s) of ${remote}, ${where}`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  process.exit(failed ? 1 : 0);
}

// ---- sources: GitHub, or a local clone through git -----------------------------------------------

// --api-base and --raw-base stand in for the two GitHub hosts (tests serve them locally).
const API = opt["--api-base"] ?? "https://api.github.com";
const RAW = opt["--raw-base"] ?? "https://raw.githubusercontent.com";
const headers = process.env.GITHUB_TOKEN ? { authorization: `Bearer ${process.env.GITHUB_TOKEN}` } : {};
async function get(url, accept) {
  let res;
  try {
    res = await fetch(url, { headers: { ...headers, accept }, signal: AbortSignal.timeout(TIMEOUT) });
  } catch (e) {
    if (e.name === "TimeoutError") throw new Error(`${url}: timed out after ${seconds} s`);
    throw e;
  }
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return res;
}
const git = (...a) => runGit(["-C", fromGit, ...a]);

/** A failure to read the source (HTTP error, refused connection, missing commit, timeout): not drift. */
class Unreadable extends Error {}
async function reading(what, read) {
  try {
    return await read();
  } catch (e) {
    if (e instanceof Unreadable) throw e;
    const why = String((TimedOut(e) ? "" : e.stderr) || e.message).trim().split("\n")[0];
    throw new Unreadable(`${what}: ${why}${e.cause ? ` (${e.cause.code ?? e.cause.message})` : ""}`);
  }
}

/** The one commit `name` names in the source. In a clone, a local branch that differs from origin's is refused. */
function resolve() {
  return reading(`resolving ${name}`, async () => {
    if (!fromGit) {
      const sha = (await (await get(`${API}/repos/${REPO}/commits?sha=${encodeURIComponent(name)}&per_page=1`, "application/vnd.github+json")).json())?.[0]?.sha;
      if (!sha) throw new Unreadable(`${name} names no commit of ${REPO}`);
      return sha;
    }
    const at = (r) => {
      try {
        return git("rev-parse", "--verify", "-q", `${r}^{commit}`).trim();
      } catch (e) {
        if (TimedOut(e)) throw e;
        return undefined;
      }
    };
    const local = at(`refs/heads/${name}`);
    const origin = at(`refs/remotes/origin/${name}`);
    if (local && origin && local !== origin) {
      refused(
        `in ${fromGit}, the local branch ${name} (${local.slice(0, 12)}) and origin/${name} (${origin.slice(0, 12)}) differ; ` +
          `update one, or name the one meant: --ref origin/${name}, or --ref ${local.slice(0, 12)} for the local branch.`,
      );
    }
    const sha = local ?? origin ?? at(name);
    if (!sha) throw new Unreadable(`${name} is no branch, tag or commit of ${fromGit}, nor origin/${name}; fetch it first`);
    return sha;
  });
}

/** The last commit at or before `tip` that touched `path`. */
function lastCommit(tip, path) {
  return reading(`the last commit touching ${path}`, async () => {
    const sha = fromGit
      ? git("log", "-1", "--format=%H", tip, "--", path).trim()
      : (await (
          await get(`${API}/repos/${REPO}/commits?sha=${tip}&path=${path}&per_page=1`, "application/vnd.github+json")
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

// ---- read ----------------------------------------------------------------------------------------

// A source that cannot be read is UNCHECKED (exit 2), with the reason and no stack: it is not drift.
let SOURCE = `${fromGit ?? REPO}@${name}`;
const unread = (e) => {
  if (!(e instanceof Unreadable)) throw e;
  console.error(`${check ? "UNCHECKED" : "NOT PINNED"}: could not read ${SOURCE}: ${e.message}`);
  process.exit(2);
};
const tip = await resolve().catch(unread);
SOURCE = `${fromGit ?? REPO}@${name} (${tip.slice(0, 12)})`;
// Each file at its own last commit: the schema is not assumed to move with the rules.
const [contractSha, rulesSha, schemaSha] = await Promise.all([CONTRACT, RULES, RULES_SCHEMA].map((f) => lastCommit(tip, f.path))).catch(unread);
const [contractText, rulesText, schemaText] = await Promise.all([
  content(contractSha, CONTRACT.path),
  content(rulesSha, RULES.path),
  content(schemaSha, RULES_SCHEMA.path),
]).catch(unread);

const parsed = (what, sha, text) => {
  try {
    return JSON.parse(text);
  } catch {
    invalid(`the ${what} at ${SOURCE}, commit ${sha.slice(0, 12)}, is not JSON.`);
  }
};
const contract = parsed("contract", contractSha, contractText);
const rules = parsed("validation rules", rulesSha, rulesText);
parsed("validation rules schema", schemaSha, schemaText);
const version = contract?.info?.version;
if (typeof version !== "string" || !version) invalid(`the contract at ${SOURCE}, commit ${contractSha.slice(0, 12)}, has no info.version.`);
if (rules?.contractVersion !== version) {
  invalid(
    `at ${SOURCE}, the validation rules (${rulesSha.slice(0, 12)}) were checked against contract ${JSON.stringify(rules?.contractVersion)}, ` +
      `but the contract (${contractSha.slice(0, 12)}) is ${version}; pin a ref where they agree.`,
  );
}

const pins = [
  { what: "contract", file: CONTRACT.file, text: contractText, sha: contractSha, label: `version ${version}` },
  { what: "validation rules", file: RULES.file, text: rulesText, sha: rulesSha, label: `version ${rules.version}` },
  { what: "validation rules schema", file: RULES_SCHEMA.file, text: schemaText, sha: schemaSha, label: "" },
];
/** What the pin records must hold for this source. */
const records = [
  { file: CONTRACT_PIN, want: { repo: REPO, path: CONTRACT.path, ref: contractSha, version } },
  {
    file: RULES_PIN,
    want: { repo: REPO, path: RULES.path, schemaPath: RULES_SCHEMA.path, ref: rulesSha, schemaRef: schemaSha, version: rules.version, contractVersion: rules.contractVersion },
  },
];

// ---- check: the pinned files and the pin records against the source ------------------------------

if (check) {
  const drift = [];
  for (const p of pins) {
    let text;
    try { text = readFileSync(p.file, "utf8"); } catch { text = undefined; }
    if (text !== p.text) drift.push(`the pinned ${p.what} differs from ${SOURCE} (${p.sha.slice(0, 12)}${p.label ? `, ${p.label}` : ""})`);
  }
  for (const r of records) {
    let have;
    try { have = JSON.parse(readFileSync(r.file, "utf8")); } catch { have = undefined; }
    if (!have || typeof have !== "object") {
      drift.push(`${r.file} is missing or not JSON, so it records nothing of ${SOURCE}`);
      continue;
    }
    for (const [k, v] of Object.entries(r.want)) {
      if (have[k] !== v) drift.push(`${r.file} records ${k in have ? `${k} ${JSON.stringify(have[k])}` : `no ${k}`}, but ${SOURCE} has ${JSON.stringify(v)}`);
    }
  }
  if (drift.length === 0) {
    console.log(`up to date: the pinned contract, validation rules, schema and their pin records match ${SOURCE}, ${via}`);
    process.exit(0);
  }
  for (const d of drift) console.error(`DRIFT: ${d}`);
  console.error("Run `npm run contract:update`, then `npx vitest run -u`, and review the snapshot diff.");
  process.exit(1);
}

// ---- re-pin --------------------------------------------------------------------------------------

for (const p of pins) writeFileSync(p.file, p.text);
const [contractRecord, rulesRecord] = records.map((r) => r.want);
writeFileSync(CONTRACT_PIN, JSON.stringify({ ...contractRecord, ...(track ? { track } : {}) }, null, 2) + "\n");
writeFileSync(RULES_PIN, JSON.stringify(rulesRecord, null, 2) + "\n");
console.log(
  `pinned ${REPO} from ${SOURCE}, ${via}: contract ${contractSha.slice(0, 12)} (version ${version}), validation rules ${rulesSha.slice(0, 12)} ` +
    `(version ${rules.version}), schema ${schemaSha.slice(0, 12)}${track ? `, tracking ${track}` : ""}. Now run \`npx vitest run -u\` and review the snapshot diff.`,
);
if (track && refArg !== undefined && refArg !== track && refArg !== `origin/${track}`) {
  console.log(`note: pinned at --ref ${refArg}, but pin.json still tracks ${track}, so --check without --ref compares with ${track}.`);
}
