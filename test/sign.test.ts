import { execFileSync } from "node:child_process";
import { appendFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Config } from "../src/config";
import { run } from "../src/exec";
import { type Context, dryRun, push } from "../src/ops";
import { repoPaths } from "../src/paths";
import { commitAs, git, IDENTITY, OLD, sandbox } from "./helpers";

const config: Config = { owner: "me", identity: IDENTITY, oldEmails: OLD };
const previousHome = process.env.GNUPGHOME;
let fingerprint: string;
let root: string;
let remote: string;
let ctx: Context;
let logs: string[];

function statuses(dir: string): string[] {
  return git(dir, ["log", "--format=%s %ce %G?", "main"]).trim().split("\n");
}

beforeAll(() => {
  process.env.GNUPGHOME = mkdtempSync(join(tmpdir(), "pg-gpg-"));
  execFileSync("gpg", [
    "--batch",
    "--passphrase",
    "",
    "--quick-generate-key",
    `${IDENTITY.name} <${IDENTITY.email}>`,
    "ed25519",
    "sign",
    "never",
  ]);
  const listing = execFileSync("gpg", ["--with-colons", "--list-secret-keys"], {
    encoding: "utf8",
  });
  fingerprint = /^fpr:+([0-9A-F]+):/m.exec(listing)?.[1] ?? "";
});

afterAll(() => {
  execFileSync("gpgconf", ["--kill", "gpg-agent"]);
  if (previousHome === undefined) delete process.env.GNUPGHOME;
  else process.env.GNUPGHOME = previousHome;
});

beforeEach(() => {
  root = sandbox();
  appendFileSync(join(root, "gitconfig"), `[user]\n\tsigningkey = ${fingerprint}\n`);
  const work = join(root, "work");
  remote = join(root, "remote.git");
  git(root, ["init", "--quiet", work]);
  commitAs(work, "tester@example.com", "theirs first");
  commitAs(work, OLD[0] ?? "", "mine");
  commitAs(work, "tester@example.com", "theirs after");
  git(work, ["tag", "-a", "v1", "-m", "release"]);
  git(root, ["clone", "--quiet", "--bare", work, remote]);
  logs = [];
  ctx = { run, cache: join(root, "cache"), log: (line) => logs.push(line) };
});

describe("dry run with --sign", () => {
  it("should sign only the commits you commit when signing is asked", async () => {
    const result = await dryRun(ctx, config, "repo", remote, { sign: true });
    expect(result.left).toBe(0);
    expect(statuses(repoPaths(ctx.cache, "repo").mirror)).toEqual([
      "theirs after tester@example.com N",
      `mine ${IDENTITY.email} G`,
      "theirs first tester@example.com N",
    ]);
    expect(logs.join("\n")).toMatch(/Signed 1 of your commits.*Tags moved: 1/);
  });

  it("should keep commits before the first signed one unchanged when signing", async () => {
    const first = git(remote, ["rev-list", "--max-parents=0", "main"]).trim();
    await dryRun(ctx, config, "repo", remote, { sign: true });
    const mirror = repoPaths(ctx.cache, "repo").mirror;
    expect(git(mirror, ["rev-list", "--max-parents=0", "main"]).trim()).toBe(first);
  });

  it("should move an annotated tag onto the re-signed history", async () => {
    await dryRun(ctx, config, "repo", remote, { sign: true });
    const mirror = repoPaths(ctx.cache, "repo").mirror;
    expect(git(mirror, ["rev-parse", "v1^{commit}"])).toBe(git(mirror, ["rev-parse", "main"]));
    expect(git(mirror, ["cat-file", "tag", "v1"])).toMatch(/\n\nrelease\n$/);
  });

  it("should keep author, committer and dates when a commit is re-signed", async () => {
    const before = git(remote, ["log", "--format=%at %ct", "main"]);
    await dryRun(ctx, config, "repo", remote, { sign: true });
    const mirror = repoPaths(ctx.cache, "repo").mirror;
    expect(git(mirror, ["log", "--format=%at %ct", "main"])).toBe(before);
    expect(git(mirror, ["log", "-1", "--format=%an %ae %cn %ce", "main~1"]).trim()).toBe(
      `${IDENTITY.name} ${IDENTITY.email} ${IDENTITY.name} ${IDENTITY.email}`,
    );
  });

  it("should push signed commits after a passing signed dry run", async () => {
    await dryRun(ctx, config, "repo", remote, { sign: true });
    await push(ctx, config, "repo", remote);
    expect(statuses(remote)[1]).toBe(`mine ${IDENTITY.email} G`);
  });

  it("should leave commits unsigned when signing is not asked", async () => {
    await dryRun(ctx, config, "repo", remote);
    expect(statuses(repoPaths(ctx.cache, "repo").mirror)[1]).toBe(`mine ${IDENTITY.email} N`);
  });

  it("should commit as you and sign the commits you made on github.com", async () => {
    const work = join(root, "web");
    const webRemote = join(root, "web.git");
    git(root, ["init", "--quiet", work]);
    commitAs(work, OLD[0] ?? "", "local");
    commitAs(work, OLD[0] ?? "", "on the web", "noreply@github.com");
    commitAs(work, "tester@example.com", "theirs on the web", "noreply@github.com");
    git(root, ["clone", "--quiet", "--bare", work, webRemote]);
    const dates = git(webRemote, ["log", "--format=%at %ct", "main"]);
    const result = await dryRun(ctx, config, "web", webRemote, { sign: true });
    const mirror = repoPaths(ctx.cache, "web").mirror;
    expect(result.left).toBe(0);
    expect(statuses(mirror)).toEqual([
      "theirs on the web noreply@github.com N",
      `on the web ${IDENTITY.email} G`,
      `local ${IDENTITY.email} G`,
    ]);
    expect(git(mirror, ["log", "--format=%at %ct", "main"])).toBe(dates);
    expect(logs.join("\n")).toMatch(/Signed 2 of your commits, 1 of them made on github\.com/);
  });

  it("should sign your web commits even when no old address is left", async () => {
    const work = join(root, "clean");
    const cleanRemote = join(root, "clean.git");
    git(root, ["init", "--quiet", work]);
    git(work, ["commit", "--quiet", "--allow-empty", "-S", "-m", "signed"], {
      GIT_AUTHOR_NAME: IDENTITY.name,
      GIT_AUTHOR_EMAIL: IDENTITY.email,
      GIT_COMMITTER_NAME: IDENTITY.name,
      GIT_COMMITTER_EMAIL: IDENTITY.email,
    });
    commitAs(work, IDENTITY.email, "on the web", "noreply@github.com");
    git(root, ["clone", "--quiet", "--bare", work, cleanRemote]);
    const first = git(cleanRemote, ["rev-parse", "main~1"]);
    const result = await dryRun(ctx, config, "clean", cleanRemote, { sign: true });
    expect(result.left).toBe(0);
    const mirror = repoPaths(ctx.cache, "clean").mirror;
    expect(statuses(mirror)).toEqual([
      `on the web ${IDENTITY.email} G`,
      `signed ${IDENTITY.email} G`,
    ]);
    expect(git(mirror, ["rev-parse", "main~1"])).toBe(first);
  });

  it("should push branches and tags without deleting any when the clone was not filtered", async () => {
    const work = join(root, "tagged");
    const taggedRemote = join(root, "tagged.git");
    git(root, ["init", "--quiet", work]);
    commitAs(work, IDENTITY.email, "on the web", "noreply@github.com");
    git(work, ["branch", "side"]);
    git(work, ["tag", "-a", "v1", "-m", "release"]);
    git(root, ["clone", "--quiet", "--bare", work, taggedRemote]);
    await dryRun(ctx, config, "tagged", taggedRemote, { sign: true });
    await push(ctx, config, "tagged", taggedRemote);
    const refs = git(taggedRemote, ["for-each-ref", "--format=%(refname)"]).trim().split("\n");
    expect(refs).toEqual(["refs/heads/main", "refs/heads/side", "refs/tags/v1"]);
    expect(statuses(taggedRemote)).toEqual([`on the web ${IDENTITY.email} G`]);
  });

  it("should say nothing is to rewrite when no address is left and all your commits are signed", async () => {
    const work = join(root, "done");
    const doneRemote = join(root, "done.git");
    git(root, ["init", "--quiet", work]);
    commitAs(work, "tester@example.com", "theirs");
    git(root, ["clone", "--quiet", "--bare", work, doneRemote]);
    const result = await dryRun(ctx, config, "done", doneRemote, { sign: true });
    expect(result.after).toBeUndefined();
    expect(logs.join("\n")).toMatch(/every commit of yours is signed\. Nothing to rewrite\./);
  });

  it("should count the signatures of other people that the rewrite loses", async () => {
    const work = join(root, "signed");
    const signedRemote = join(root, "signed.git");
    git(root, ["init", "--quiet", work]);
    commitAs(work, OLD[0] ?? "", "mine");
    git(work, ["commit", "--quiet", "--allow-empty", "-S", "-m", "theirs signed"], {
      GIT_AUTHOR_NAME: "Someone",
      GIT_AUTHOR_EMAIL: "tester@example.com",
      GIT_COMMITTER_NAME: "Someone",
      GIT_COMMITTER_EMAIL: "tester@example.com",
    });
    git(root, ["clone", "--quiet", "--bare", work, signedRemote]);
    await dryRun(ctx, config, "signed", signedRemote, { sign: true });
    expect(logs.join("\n")).toMatch(/Signatures lost: 1\./);
  });

  it("should keep the signature of a commit the rewrite leaves unchanged", async () => {
    const work = join(root, "kept");
    const keptRemote = join(root, "kept.git");
    git(root, ["init", "--quiet", work]);
    git(work, ["commit", "--quiet", "--allow-empty", "-S", "-m", "theirs signed"], {
      GIT_AUTHOR_NAME: "Someone",
      GIT_AUTHOR_EMAIL: "tester@example.com",
      GIT_COMMITTER_NAME: "Someone",
      GIT_COMMITTER_EMAIL: "tester@example.com",
    });
    commitAs(work, OLD[0] ?? "", "mine");
    git(root, ["clone", "--quiet", "--bare", work, keptRemote]);
    const first = git(keptRemote, ["rev-parse", "main~1"]);
    await dryRun(ctx, config, "kept", keptRemote, { sign: true });
    const mirror = repoPaths(ctx.cache, "kept").mirror;
    expect(git(mirror, ["rev-parse", "main~1"])).toBe(first);
    expect(statuses(mirror)).toEqual([
      `mine ${IDENTITY.email} G`,
      "theirs signed tester@example.com G",
    ]);
    expect(logs.join("\n")).toMatch(/keep their signature: 1\. Signatures lost: 0\./);
  });

  it("should stop with an unlock hint when the signing key cannot sign", async () => {
    appendFileSync(join(root, "gitconfig"), "[user]\n\tsigningkey = 0000000000000000\n");
    await expect(dryRun(ctx, config, "repo", remote, { sign: true })).rejects.toThrow(
      /Signing failed[\s\S]*Unlock your key/,
    );
  });
});
