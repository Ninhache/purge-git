import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Config } from "./config";
import { PurgeError } from "./errors";
import { type Run, runOk } from "./exec";

export interface SignResult {
  signed: number;
  recreated: number;
  web: number;
  kept: number;
  lost: number;
  tagsMoved: number;
}

interface Entry {
  sha: string;
  parents: string[];
  author: string;
  committer: string;
  status: string;
}

const FIELD = "\u0000";
export const WEB_FLOW = "noreply@github.com";
const IDENT = /^(.*) <(.*)> (\d+ [+-]\d{4})$/;
const SIGNATURE = /-----BEGIN (PGP|SSH) SIGNATURE-----[\s\S]*$/;

async function history(runner: Run, dir: string): Promise<Entry[]> {
  const out = await runOk(runner, "git", [
    "-C",
    dir,
    "log",
    "--branches",
    "--tags",
    "--topo-order",
    "--reverse",
    "--format=%H%x00%P%x00%ae%x00%ce%x00%G?",
  ]);
  return out
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [sha = "", parents = "", author = "", committer = "", status = "N"] = line.split(FIELD);
      return {
        sha,
        parents: parents.split(" ").filter(Boolean),
        author: author.toLowerCase(),
        committer: committer.toLowerCase(),
        status,
      };
    });
}

async function hasCommits(runner: Run, dir: string): Promise<boolean> {
  const result = await runner("git", ["-C", dir, "rev-parse", "--verify", "--quiet", "HEAD"]);
  const refs = await runOk(runner, "git", ["-C", dir, "for-each-ref", "refs/heads", "refs/tags"]);
  return result.code === 0 || refs.trim() !== "";
}

const GOOD = new Set(["G", "U"]);

export async function unsignedMine(runner: Run, dir: string, email: string): Promise<number> {
  if (!(await hasCommits(runner, dir))) return 0;
  const mine = email.toLowerCase();
  return (await history(runner, dir)).filter(
    (entry) => entry.committer === mine && !GOOD.has(entry.status),
  ).length;
}

function identity(line: string, field: string): Record<string, string> {
  const match = IDENT.exec(line);
  if (!match) throw new PurgeError(`Cannot read the ${field} line: ${line}`);
  const [, name = "", email = "", date = ""] = match;
  const key = field.toUpperCase();
  return { [`GIT_${key}_NAME`]: name, [`GIT_${key}_EMAIL`]: email, [`GIT_${key}_DATE`]: date };
}

async function recreate(
  runner: Run,
  dir: string,
  sha: string,
  parents: string[],
  sign: boolean,
  committerAs?: Config["identity"],
): Promise<string> {
  const raw = await runOk(runner, "git", ["-C", dir, "cat-file", "commit", sha]);
  const split = raw.indexOf("\n\n");
  const headers = (split === -1 ? raw : raw.slice(0, split)).split("\n");
  const message = split === -1 ? "" : raw.slice(split + 2);
  const header = (name: string) =>
    headers.find((line) => line.startsWith(`${name} `))?.slice(name.length + 1);
  if (header("encoding")) {
    throw new PurgeError(`Commit ${sha.slice(0, 7)} declares an encoding: it cannot be re-signed.`);
  }
  const tree = header("tree");
  const author = header("author");
  const committer = header("committer");
  if (!tree || !author || !committer) throw new PurgeError(`Cannot read commit ${sha}.`);
  const args = ["-C", dir, "commit-tree", tree, ...parents.flatMap((parent) => ["-p", parent])];
  const result = await runner("git", sign ? [...args, "-S"] : args, {
    input: message,
    env: {
      ...identity(author, "author"),
      ...identity(committer, "committer"),
      ...(committerAs && {
        GIT_COMMITTER_NAME: committerAs.name,
        GIT_COMMITTER_EMAIL: committerAs.email,
      }),
    },
  });
  if (result.code !== 0) {
    throw new PurgeError(
      `Signing failed: ${result.stderr.trim()}\nUnlock your key (for gpg: \`echo test | gpg --clearsign >/dev/null\`) and check git's user.signingkey, then run the dry run again.`,
    );
  }
  return result.stdout.trim();
}

async function moveRefs(runner: Run, dir: string, moved: Map<string, string>): Promise<number> {
  const out = await runOk(runner, "git", [
    "-C",
    dir,
    "for-each-ref",
    "--format=%(objectname)%00%(objecttype)%00%(*objectname)%00%(refname)",
    "refs/heads",
    "refs/tags",
  ]);
  let tags = 0;
  for (const line of out.split("\n").filter(Boolean)) {
    const [object = "", type = "", peeled = "", ref = ""] = line.split(FIELD);
    if (type === "commit") {
      const target = moved.get(object);
      if (target) await runOk(runner, "git", ["-C", dir, "update-ref", ref, target, object]);
      continue;
    }
    const target = type === "tag" ? moved.get(peeled) : undefined;
    if (!target) continue;
    const raw = await runOk(runner, "git", ["-C", dir, "cat-file", "tag", object]);
    if (!raw.startsWith(`object ${peeled}\n`)) continue;
    const retargeted = `object ${target}\n${raw.slice(`object ${peeled}\n`.length)}`.replace(
      SIGNATURE,
      "",
    );
    const tag = (
      await runOk(runner, "git", ["-C", dir, "hash-object", "-t", "tag", "-w", "--stdin"], {
        input: retargeted,
      })
    ).trim();
    await runOk(runner, "git", ["-C", dir, "update-ref", ref, tag, object]);
    tags += 1;
  }
  return tags;
}

export async function toSign(runner: Run, dir: string, email: string): Promise<number> {
  if (!(await hasCommits(runner, dir))) return 0;
  const mine = email.toLowerCase();
  return (await history(runner, dir)).filter(
    (entry) =>
      !GOOD.has(entry.status) &&
      (entry.committer === mine || (entry.committer === WEB_FLOW && entry.author === mine)),
  ).length;
}

export interface Original {
  raw: string;
  status: string;
}

export async function signedCommits(runner: Run, dir: string): Promise<Map<string, Original>> {
  const signed = new Map<string, Original>();
  if (!(await hasCommits(runner, dir))) return signed;
  for (const entry of await history(runner, dir)) {
    if (entry.status === "N") continue;
    const raw = await runOk(runner, "git", ["-C", dir, "cat-file", "commit", entry.sha]);
    signed.set(entry.sha, { raw, status: entry.status });
  }
  return signed;
}

function headerLines(raw: string): { headers: string[]; message: string } {
  const split = raw.indexOf("\n\n");
  return {
    headers: (split === -1 ? raw : raw.slice(0, split)).split("\n"),
    message: split === -1 ? "" : raw.slice(split),
  };
}

function withoutSignature(headers: string[]): string[] {
  const kept: string[] = [];
  let inSignature = false;
  for (const line of headers) {
    if (line.startsWith("gpgsig")) inSignature = true;
    else if (!(inSignature && line.startsWith(" "))) inSignature = false;
    if (!inSignature) kept.push(line);
  }
  return kept;
}

async function restore(
  runner: Run,
  dir: string,
  sha: string,
  parents: string[],
  original: string,
  { raw }: Original,
): Promise<boolean> {
  const before = headerLines(raw);
  const originalParents = before.headers
    .filter((line) => line.startsWith("parent "))
    .map((line) => line.slice("parent ".length));
  if (originalParents.join(" ") !== parents.join(" ")) return false;
  const now = headerLines(await runOk(runner, "git", ["-C", dir, "cat-file", "commit", sha]));
  const bare = (headers: string[]) =>
    withoutSignature(headers)
      .filter((line) => !line.startsWith("parent "))
      .join("\n");
  if (bare(before.headers) !== bare(now.headers) || before.message !== now.message) return false;
  const written = await runner("git", ["-C", dir, "hash-object", "-t", "commit", "-w", "--stdin"], {
    input: raw,
  });
  return written.code === 0 && written.stdout.trim() === original;
}

async function filterMap(dir: string): Promise<Map<string, string>> {
  try {
    const text = await readFile(join(dir, "filter-repo", "commit-map"), "utf8");
    return new Map(
      text
        .split("\n")
        .slice(1)
        .filter(Boolean)
        .map((line) => line.split(" ") as [string, string]),
    );
  } catch {
    return new Map();
  }
}

export async function signMine(
  runner: Run,
  dir: string,
  me: Config["identity"],
  originalSigned: Map<string, Original> = new Map(),
): Promise<SignResult> {
  const result: SignResult = { signed: 0, recreated: 0, web: 0, kept: 0, lost: 0, tagsMoved: 0 };
  if (!(await hasCommits(runner, dir))) return result;
  const mine = me.email.toLowerCase();
  const rewritten = await filterMap(dir);
  const sources = new Map([...rewritten].map(([original, filtered]) => [filtered, original]));
  const moved = new Map<string, string>();
  for (const entry of await history(runner, dir)) {
    const parents = entry.parents.map((parent) => moved.get(parent) ?? parent);
    const source = sources.get(entry.sha);
    const original = source && source !== entry.sha ? originalSigned.get(source) : undefined;
    const trusted =
      original && (entry.committer !== mine || GOOD.has(original.status)) ? original : undefined;
    if (source && trusted && (await restore(runner, dir, entry.sha, parents, source, trusted))) {
      moved.set(entry.sha, source);
      result.kept += 1;
      continue;
    }
    const parentsMoved = parents.some((parent, index) => parent !== entry.parents[index]);
    const web =
      entry.committer === WEB_FLOW &&
      entry.author === mine &&
      (parentsMoved || entry.status === "N");
    const ours = entry.committer === mine || web;
    if (!parentsMoved && (!ours || GOOD.has(entry.status))) continue;
    moved.set(
      entry.sha,
      await recreate(runner, dir, entry.sha, parents, ours, web ? me : undefined),
    );
    result.recreated += 1;
    if (ours) result.signed += 1;
    if (web) result.web += 1;
  }
  result.tagsMoved = await moveRefs(runner, dir, moved);
  const status = new Map((await history(runner, dir)).map((entry) => [entry.sha, entry.status]));
  for (const original of originalSigned.keys()) {
    const filtered = rewritten.get(original) ?? original;
    const final = moved.get(filtered) ?? filtered;
    if (final !== original && !GOOD.has(status.get(final) ?? "N")) result.lost += 1;
  }
  return result;
}
