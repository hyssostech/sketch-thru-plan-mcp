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
// else the run is refused. HEAD is never read and main is never a default. One name rule covers --ref,
// --track and the pin's track: a track is a branch name; --ref is a branch, a tag or a full 40-character
// lowercase commit SHA. Symbolic refs (HEAD, @, *_HEAD, origin/HEAD, @{...}), qualified paths (refs/,
// heads/, tags/, remotes/) and abbreviated or upper-case SHAs are refused before anything is read. A name
// is looked up as exactly what it is, never by git's guessing: a name that is both a branch and a tag (or
// a SHA that is also a branch name) is refused, and a name that is missing is INVALID. The resolved commit
// is printed with what it is (the branch, the tag, the commit); in a clone, a local branch that differs
// from origin/<branch> is refused. Each file is then pinned to the last commit at or before it that
// touched the file, and the pin files record those commits: contract/pin.json for the contract,
// contract/validations-pin.json for the rules (`ref`) and their schema (`schemaRef`). A re-pin keeps the
// track; --track sets it. --check compares the pinned files and the pin records with the source.
//
// Exit codes: 0 up to date or pinned; 1 DRIFT, UNREACHABLE, INVALID (a bad pin, source, argument or a
// missing ref) or REFUSED (no ref, or a symbolic or ambiguous one); 2 UNCHECKED or NOT PINNED (the source
// could not be read, timed out, or is a shallow remote). After a re-pin, regenerate the tool snapshot
// (`npx vitest run -u`) and review its diff.
//
// Credential-free: both GitHub endpoints are public. GITHUB_TOKEN, when set, only raises the rate limit.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = "hyssostech/sketch-thru-plan-sdk-js";

/** A one-line verdict that ends the run. Thrown, never process.exit, so every `finally` runs (no temp left). */
class Stop {
  constructor(code, line) {
    this.code = code;
    this.line = line;
  }
}
/** A bad pin, source, argument or missing ref is INVALID; no ref, or a symbolic or ambiguous one, is REFUSED. */
const invalid = (why) => {
  throw new Stop(1, `INVALID: ${why}`);
};
const refused = (why) => {
  throw new Stop(1, `REFUSED: ${why}`);
};

/** A failure to read the source (HTTP error, refused connection, missing file, timeout): not drift. */
class Unreadable extends Error {}

const TimedOut = (e) => e.code === "ETIMEDOUT" || (e.signal && !e.status);

/**
 * The one ref-name rule, for --ref, --track and the pin's track alike (`kind` "track" or "ref").
 * Returns how the name is looked up: "branch" (a track), "name" (a --ref branch or tag) or "sha".
 */
function refName(n, kind, src, checkFormat) {
  const fix = src.flag ? "" : "; fix it, or re-pin with --track <branch>";
  const plain = src.flag ? `${src.flag} ${n}` : `the track in the contract pin (${src.file}), ${n},`;
  const quoted = src.flag ? `${src.flag} ${JSON.stringify(n)}` : `the track in the contract pin (${src.file}), ${JSON.stringify(n)},`;
  const what = kind === "track" ? "branch" : "ref";
  if (typeof n !== "string" || n === "" || n.startsWith("-")) invalid(`${quoted} is not a valid ${what} name${fix}.`);
  const components = n.split(/[~^:]/)[0].split("/");
  if (n === "@" || /^@[~^:{]/.test(n) || n.includes("@{") || components.some((c) => /^([a-z0-9]+_)*head$/i.test(c))) {
    refused(`${plain} names whatever is checked out or was last fetched, not a fixed ref; name a ${kind === "track" ? "branch" : "branch, tag or full commit SHA"}${fix}.`);
  }
  if (["refs", "heads", "tags", "remotes"].includes(components[0].toLowerCase()) && components.length > 1) {
    refused(`${plain} is a qualified ref path; name the ${kind === "track" ? "branch" : "branch or tag"} itself${fix}.`);
  }
  if (kind === "ref" && /^[0-9a-f]{40}$/.test(n)) return "sha";
  if (/^[0-9a-f]{4,}$/i.test(n)) {
    refused(
      kind === "track"
        ? `${plain} has the form of a commit SHA, not a branch name${fix}.`
        : `${plain} is an abbreviated or upper-case commit SHA, which can name another commit or a branch; name the full 40-character lowercase commit SHA.`,
    );
  }
  if (!checkFormat(n)) invalid(`${quoted} is not a valid ${what} name${fix}.`);
  return kind === "track" ? "branch" : "name";
}

/**
 * The one commit `src` names in a git repo (a clone, or the bare repo the reachability check fetches into),
 * looked up as exactly what it is: refs/heads/<n> and refs/remotes/origin/<n> for a branch, refs/tags/<n>
 * for a tag, refs/remotes/<n> for a remote-tracking branch, the object itself for a full SHA. Never git's
 * DWIM. Returns { sha, via }.
 */
function resolveIn(g, where, src) {
  const at = (r) => {
    try {
      return g("rev-parse", "--verify", "-q", `${r}^{commit}`).trim();
    } catch (e) {
      if (TimedOut(e)) throw e;
      return undefined;
    }
  };
  const n = src.name;
  if (src.kind === "sha") {
    const sha = at(n);
    return decide(src, where, {
      clashes: ["refs/heads/", "refs/remotes/origin/", "refs/tags/"].filter((p) => at(`${p}${n}`)).map((p) => `${p}${n}`),
      sha,
    });
  }
  const local = at(`refs/heads/${n}`);
  const origin = at(`refs/remotes/origin/${n}`);
  if (local && origin && local !== origin) {
    refused(
      `in ${where}, the local branch ${n} (${local.slice(0, 12)}) and origin/${n} (${origin.slice(0, 12)}) differ; ` +
        `update one, or name the one meant: --ref origin/${n}, or --ref ${local} for the local branch.`,
    );
  }
  return decide(src, where, {
    head: local ?? origin,
    tag: src.kind === "name" ? at(`refs/tags/${n}`) : undefined,
    tracking: src.kind === "name" && n.includes("/") ? at(`refs/remotes/${n}`) : undefined,
  });
}

/**
 * The one verdict on a name, shared by the clone and by GitHub (STP-1879): `p` is what the source holds
 * under that name, looked up as exactly what it is. { clashes, sha } for a full SHA (the ref paths that
 * also carry it, and the commit it names, if any); { head, tag, tracking } for a name (the commit of each).
 * A track is a branch: a tag does not count. A name that is more than one commit, or a SHA that is also a
 * ref name, is REFUSED; a name that is nothing is INVALID. Returns { sha, via }.
 */
function decide(src, where, p) {
  const n = src.name;
  const who = src.flag ? `${src.flag} ${n}` : `the tracked branch ${n}`;
  // Advice fits the source: a clone can be stale (fetch it), GitHub is the truth (check the name there).
  const stale = p.github ? `check the name on GitHub` : `fetch it first if ${where} is stale`;
  const pinFix = src.flag ? "" : `; it is the track in the contract pin (${src.file}): ${p.github ? "check the branch on GitHub" : "fetch it if the clone is stale"}, or re-pin with --track <branch>`;
  if (src.kind === "sha") {
    if (p.clashes.length) refused(`${who} is a commit SHA and also the name of ${p.clashes.join(" and ")} in ${where}; rename that ref, or name another commit.`);
    if (p.sha !== n) invalid(`${who} is no commit of ${where}; ${stale}.`);
    return { sha: p.sha, via: `the commit ${n}` };
  }
  const found = [];
  if (p.head) found.push({ sha: p.head, via: src.kind === "branch" ? `the tracked branch ${n}` : `the branch ${n}` });
  if (p.tag) found.push({ sha: p.tag, via: `the tag ${n}` });
  if (p.tracking) found.push({ sha: p.tracking, via: `the remote-tracking branch ${n}` });
  if (found.length === 0) {
    invalid(`${who} is no ${src.kind === "branch" ? "branch" : "branch, tag or commit"} of ${where}${pinFix || `; ${stale}`}.`);
  }
  if (new Set(found.map((f) => f.sha)).size > 1) {
    refused(`${who} names more than one commit in ${where}: ${found.map((f) => `${f.via.replace(/^the tracked /, "the ")} (${f.sha.slice(0, 12)})`).join(", ")}; name the full 40-character commit SHA.`);
  }
  return found[0];
}

async function main() {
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
  /** git itself decides what a well-formed ref name is, so that rule is not written twice. */
  const wellFormed = (n) => {
    try {
      runGit(["check-ref-format", `refs/heads/${n}`]);
      return true;
    } catch {
      return false;
    }
  };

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

  // The track (from --track, else the pin) and --ref go through the same rule, whichever is read.
  const trackSrc =
    opt["--track"] !== undefined ? { flag: "--track", name: opt["--track"] } : "track" in pinRecord ? { file: CONTRACT_PIN, name: pinRecord.track } : undefined;
  if (trackSrc) trackSrc.kind = refName(trackSrc.name, "track", trackSrc, wellFormed);
  const track = trackSrc?.name;
  const refArg = opt["--ref"];
  const refSrc = refArg === undefined ? undefined : { flag: "--ref", name: refArg };
  if (refSrc) refSrc.kind = refName(refArg, "ref", refSrc, wellFormed);
  const src = refSrc ?? trackSrc;
  const name = src?.name;
  // The reachability check reads only the pins, so its own refusals of a bad pin come first.
  if (name === undefined && !reachable) {
    refused(`no ref to read: pin.json tracks no branch and no --ref was given; pass --ref <branch|tag|sha>, or re-pin with --track <branch>.`);
  }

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
    try {
      bare("init", "-q", "--bare");
      try {
        // --update-shallow: from a shallow remote, git otherwise rejects every ref and still exits 0.
        bare("fetch", "-q", "--no-tags", "--update-shallow", "--filter=tree:0", remote, "+refs/heads/*:refs/remotes/origin/*", "+refs/tags/*:refs/tags/*");
      } catch (e) {
        throw new Stop(2, `UNCHECKED: could not fetch the branches and tags of ${remote}: ${String(TimedOut(e) ? e.message : (e.stderr || e.message)).trim()}`);
      }
      // A shallow remote lacks the history that says whether a commit is on a ref: undecidable, not unreachable.
      if (bare("rev-parse", "--is-shallow-repository").trim() === "true") {
        throw new Stop(2, `UNCHECKED: ${remote} is a shallow repository, so whether the pinned commits are on its branches and tags cannot be decided; check against a full clone.`);
      }
      let named;
      try {
        named = resolveIn(bare, remote, src);
      } catch (e) {
        if (e instanceof Stop) throw e;
        throw new Stop(2, `UNCHECKED: could not resolve ${name} in the refs fetched from ${remote}: ${String(e.message).trim().split("\n")[0]}`);
      }
      let failed = false;
      for (const p of pinned) {
        let on = [];
        try { on = bare("for-each-ref", "--contains", p.ref, "--format=%(refname:short)").split("\n").filter(Boolean); } catch { on = []; }
        if (on.length === 0) {
          failed = true;
          console.error(`UNREACHABLE: the pinned ${p.what} commit ${p.ref.slice(0, 12)} is on no branch or tag of ${remote}; push it, or re-pin to a pushed commit.`);
          continue;
        }
        // Say whether the commit is on the resolved ref: reachable from elsewhere only is worth knowing.
        let isOn = false;
        try { bare("merge-base", "--is-ancestor", p.ref, named.sha); isOn = true; } catch { isOn = false; }
        const where = isOn ? `including ${named.via}` : `e.g. ${on[0].replace(/^origin\//, "")}; not on ${named.via}`;
        console.log(`reachable: the pinned ${p.what} commit ${p.ref.slice(0, 12)} is on ${on.length} ref(s) of ${remote}, ${where}`);
      }
      return failed ? 1 : 0;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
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
    if (!res.ok) throw Object.assign(new Error(`${url}: HTTP ${res.status}`), { status: res.status });
    return res;
  }
  const git = (...a) => runGit(["-C", fromGit, ...a]);

  async function reading(what, read) {
    try {
      return await read();
    } catch (e) {
      if (e instanceof Unreadable || e instanceof Stop) throw e;
      const why = String((TimedOut(e) ? "" : e.stderr) || e.message).trim().split("\n")[0];
      throw new Unreadable(`${what}: ${why}${e.cause ? ` (${e.cause.code ?? e.cause.message})` : ""}`);
    }
  }

  /**
   * The one commit `src` names in the source, decided by the same rule as a clone's (decide()). On GitHub
   * the name is looked up as exactly what it is: git/ref/heads/<n> and git/ref/tags/<n> (a track is a head
   * only), commits/<sha> for a full SHA. GitHub answers 404 for a ref it does not have, and also for a repo
   * that does not exist or cannot be read: a 404 is a missing ref only once the repo itself answers.
   */
  function resolve() {
    return reading(`resolving ${name}`, async () => {
      if (fromGit) return resolveIn(git, fromGit, src);
      const json = async (path) => (await get(`${API}/repos/${REPO}/${path}`, "application/vnd.github+json")).json();
      const enc = (n) => n.split("/").map(encodeURIComponent).join("/");
      /** The object at `path`, or undefined for GitHub's "no such" (404, or 422 for a commit), once the repo answers. */
      const lookup = async (path, absent = [404]) => {
        try {
          return await json(path);
        } catch (e) {
          if (!absent.includes(e.status)) throw e;
          await get(`${API}/repos/${REPO}`, "application/vnd.github+json"); // no repo, no access: throws, UNCHECKED
          return undefined;
        }
      };
      /** A ref's commit: an annotated tag is followed to what it tags. */
      const commitOf = async (r) => {
        let o = r?.object;
        for (let i = 0; o && o.type === "tag" && i < 5; i++) o = (await lookup(`git/tags/${o.sha}`))?.object;
        return o?.type === "commit" ? o.sha : undefined;
      };
      const where = REPO;
      if (src.kind === "sha") {
        const clashes = [];
        for (const k of ["heads", "tags"]) if (await lookup(`git/ref/${k}/${enc(name)}`)) clashes.push(`refs/${k}/${name}`);
        const c = await lookup(`commits/${name}`, [404, 422]);
        return decide(src, where, { clashes, sha: c?.sha, github: true });
      }
      const head = await commitOf(await lookup(`git/ref/heads/${enc(name)}`));
      const tag = src.kind === "name" ? await commitOf(await lookup(`git/ref/tags/${enc(name)}`)) : undefined;
      return decide(src, where, { head, tag, github: true });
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
    throw new Stop(2, `${check ? "UNCHECKED" : "NOT PINNED"}: could not read ${SOURCE}: ${e.message}`);
  };
  const { sha: tip, via } = await resolve().catch(unread);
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
      return 0;
    }
    for (const d of drift) console.error(`DRIFT: ${d}`);
    console.error("Run `npm run contract:update`, then `npx vitest run -u`, and review the snapshot diff.");
    return 1;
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
  return 0;
}

main().then(
  (code) => {
    process.exitCode = code ?? 0;
  },
  (e) => {
    if (!(e instanceof Stop)) throw e;
    console.error(e.line);
    process.exitCode = e.code;
  },
);
