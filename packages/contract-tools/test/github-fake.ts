import { execFileSync } from "node:child_process";
import type { IncomingMessage, ServerResponse } from "node:http";

/**
 * A fake GitHub served from a bare git repo, answering the way GitHub's REST API documents it (STP-1879,
 * Q573: never invent another component's answer): 404 for a ref it does not have (git/ref/heads|tags/...),
 * 404 for everything when the repo does not exist or cannot be read, 422 only for commits/<sha> of an
 * unknown commit. INFERRED from https://docs.github.com/en/rest/git/refs#get-a-reference and
 * https://docs.github.com/en/rest/commits/commits#get-a-commit; no real recording (gh was refused here).
 */
export function githubFake(upstream: string, repo: string, repoUp: () => boolean = () => true) {
  const tryGit = (...a: string[]) => {
    try {
      return execFileSync("git", ["-C", upstream, ...a], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
    } catch {
      return "";
    }
  };
  return (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? "/", "http://x");
    const send = (code: number, body: object = { message: "Not Found" }) => res.writeHead(code).end(JSON.stringify(body));
    const p = url.pathname;
    const prefix = `/api/repos/${repo}`;
    if (!repoUp() && p.startsWith("/api/")) return send(404);
    if (p === prefix) return send(200, { full_name: repo });
    const ref = p.match(new RegExp(`^${prefix}/git/ref/(heads|tags)/(.+)$`));
    if (ref) {
      const full = `refs/${ref[1]}/${decodeURIComponent(ref[2])}`;
      const sha = tryGit("rev-parse", "--verify", "-q", full);
      if (!sha) return send(404);
      return send(200, { ref: full, object: { sha, type: tryGit("cat-file", "-t", sha) } });
    }
    const tagObj = p.match(new RegExp(`^${prefix}/git/tags/([0-9a-f]{40})$`));
    if (tagObj) return send(200, { object: { sha: tryGit("rev-parse", `${tagObj[1]}^{commit}`), type: "commit" } });
    const one = p.match(new RegExp(`^${prefix}/commits/(.+)$`));
    if (one) {
      const sha = /^[0-9a-f]{40}$/.test(one[1]) ? tryGit("rev-parse", "--verify", "-q", `${one[1]}^{commit}`) : "";
      return sha ? send(200, { sha }) : send(422, { message: `No commit found for SHA: ${one[1]}` });
    }
    if (p === `${prefix}/commits`) {
      const path = url.searchParams.get("path");
      const sha = tryGit("log", "-1", "--format=%H", url.searchParams.get("sha") ?? "", ...(path ? ["--", path] : []));
      if (!sha && !path) return send(404); // a name that is no ref: 404, not 422 (STP-1879 N-T)
      return send(200, sha ? [{ sha }] : []);
    }
    const raw = p.match(new RegExp(`^/raw/${repo}/([0-9a-f]{40})/(.+)$`));
    if (raw) {
      const t = tryGit("show", `${raw[1]}:${raw[2]}`);
      return t ? res.end(t + "\n") : send(404);
    }
    send(404);
  };
}
