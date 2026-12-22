import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import {
  applyAgentWorktree,
  createAgentWorktree,
  discardAgentWorktree,
  integrateAgentWorktree,
} from "./src/worktree.ts";

const runFile = promisify(execFile);
const exec = async (command: string, args: string[]) => {
  try {
    const result = await runFile(command, args, { encoding: "utf8" });
    return { stdout: result.stdout, stderr: result.stderr, code: 0, killed: false, truncated: false };
  } catch (error) {
    const failed = error as { stdout?: string; stderr?: string; code?: number };
    return {
      stdout: failed.stdout ?? "",
      stderr: failed.stderr ?? "",
      code: failed.code ?? 1,
      killed: false,
      truncated: false,
    };
  }
};

test("worktree isolation rejects a dirty source instead of hiding uncommitted changes", async () => {
  const repo = mkdtempSync(join(tmpdir(), "pi-subagent-dirty-worktree-test-"));
  try {
    await exec("git", ["-C", repo, "init", "-q"]);
    await exec("git", ["-C", repo, "config", "user.email", "test@example.invalid"]);
    await exec("git", ["-C", repo, "config", "user.name", "Pi Test"]);
    writeFileSync(join(repo, "file.txt"), "committed\n");
    await exec("git", ["-C", repo, "add", "file.txt"]);
    await exec("git", ["-C", repo, "commit", "-qm", "initial"]);
    writeFileSync(join(repo, "file.txt"), "uncommitted\n");

    await assert.rejects(createAgentWorktree(exec, repo, "dirty-test"), /requires a clean source checkout/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("isolated worktree changes are preflighted and applied to the source repo", async () => {
  const repo = mkdtempSync(join(tmpdir(), "pi-subagent-worktree-test-"));
  let worktree: Awaited<ReturnType<typeof createAgentWorktree>> | undefined;
  try {
    await exec("git", ["-C", repo, "init", "-q"]);
    await exec("git", ["-C", repo, "config", "user.email", "test@example.invalid"]);
    await exec("git", ["-C", repo, "config", "user.name", "Pi Test"]);
    writeFileSync(join(repo, "file.txt"), "before\n");
    await exec("git", ["-C", repo, "add", "file.txt"]);
    await exec("git", ["-C", repo, "commit", "-qm", "initial"]);

    worktree = await createAgentWorktree(exec, repo, "worktree-test");
    writeFileSync(join(worktree.path, "file.txt"), "after\n");
    writeFileSync(join(worktree.path, "new.txt"), "new\n");
    const result = await applyAgentWorktree(exec, worktree);
    assert.deepEqual(result, { action: "patch", changed: true, files: ["file.txt", "new.txt"] });
    assert.equal(readFileSync(join(repo, "file.txt"), "utf8"), "after\n");
    assert.equal(readFileSync(join(repo, "new.txt"), "utf8"), "new\n");
  } finally {
    if (worktree) await discardAgentWorktree(exec, worktree);
    rmSync(repo, { recursive: true, force: true });
  }
});

test("commit-aware integration reports conflicts before changing the source checkout", async () => {
  const repo = mkdtempSync(join(tmpdir(), "pi-subagent-conflict-test-"));
  let worktree: Awaited<ReturnType<typeof createAgentWorktree>> | undefined;
  try {
    await exec("git", ["-C", repo, "init", "-q"]);
    await exec("git", ["-C", repo, "config", "user.email", "test@example.invalid"]);
    await exec("git", ["-C", repo, "config", "user.name", "Pi Test"]);
    writeFileSync(join(repo, "file.txt"), "base\n");
    await exec("git", ["-C", repo, "add", "file.txt"]);
    await exec("git", ["-C", repo, "commit", "-qm", "initial"]);

    worktree = await createAgentWorktree(exec, repo, "conflict-test");
    writeFileSync(join(worktree.path, "file.txt"), "child\n");
    writeFileSync(join(repo, "file.txt"), "parent\n");
    await exec("git", ["-C", repo, "add", "file.txt"]);
    await exec("git", ["-C", repo, "commit", "-qm", "parent change"]);
    const before = await exec("git", ["-C", repo, "rev-parse", "HEAD"]);

    await assert.rejects(
      integrateAgentWorktree(exec, worktree, "cherry-pick", "conflict-test"),
      /source repository was not changed/,
    );
    assert.equal(readFileSync(join(repo, "file.txt"), "utf8"), "parent\n");
    const after = await exec("git", ["-C", repo, "rev-parse", "HEAD"]);
    assert.equal(after.stdout, before.stdout);
  } finally {
    if (worktree) await discardAgentWorktree(exec, worktree);
    rmSync(repo, { recursive: true, force: true });
  }
});

test("commit-aware cherry-pick is preflighted and preserves the child commit", async () => {
  const repo = mkdtempSync(join(tmpdir(), "pi-subagent-cherry-test-"));
  let worktree: Awaited<ReturnType<typeof createAgentWorktree>> | undefined;
  try {
    await exec("git", ["-C", repo, "init", "-q"]);
    await exec("git", ["-C", repo, "config", "user.email", "test@example.invalid"]);
    await exec("git", ["-C", repo, "config", "user.name", "Pi Test"]);
    writeFileSync(join(repo, "file.txt"), "before\n");
    await exec("git", ["-C", repo, "add", "file.txt"]);
    await exec("git", ["-C", repo, "commit", "-qm", "initial"]);

    worktree = await createAgentWorktree(exec, repo, "cherry-test");
    writeFileSync(join(worktree.path, "file.txt"), "cherry\n");
    const result = await integrateAgentWorktree(exec, worktree, "cherry-pick", "cherry-test");
    assert.equal(result.action, "cherry-pick");
    assert.equal(result.changed, true);
    assert.equal(result.commits.length, 1);
    assert.equal(readFileSync(join(repo, "file.txt"), "utf8"), "cherry\n");
    const log = await exec("git", ["-C", repo, "log", "-1", "--pretty=%s|%an|%ae"]);
    assert.match(log.stdout, /Apply cherry-test subagent changes\|Pi Test\|test@example\.invalid/);
  } finally {
    if (worktree) await discardAgentWorktree(exec, worktree);
    rmSync(repo, { recursive: true, force: true });
  }
});

test("worktree patch preserves exact bytes across UTF-8, Latin-1, binary, empty, and deleted files; discard is idempotent after prune", async () => {
  const repo = mkdtempSync(join(tmpdir(), "pi-subagent-bytes-worktree-"));
  const agentDir = mkdtempSync(join(tmpdir(), "pi-subagent-bytes-agent-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  let worktree: Awaited<ReturnType<typeof createAgentWorktree>> | undefined;
  try {
    await exec("git", ["-C", repo, "init", "-q"]);
    await exec("git", ["-C", repo, "config", "user.email", "test@example.invalid"]);
    await exec("git", ["-C", repo, "config", "user.name", "Pi Test"]);
    const initialLatin1 = Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]); // "café\n" in Latin-1 (invalid UTF-8)
    writeFileSync(join(repo, "latin1.txt"), initialLatin1);
    writeFileSync(join(repo, "remove.txt"), "delete me\n");
    await exec("git", ["-C", repo, "add", "latin1.txt", "remove.txt"]);
    await exec("git", ["-C", repo, "commit", "-qm", "initial"]);

    worktree = await createAgentWorktree(exec, repo, "bytes-test");
    // Delete the subagent-worktrees parent cache dir? Keep worktree.path intact, just confirm patch dir mkdir works
    // even if a separate agentDir is used when applying.
    const nextLatin1 = Buffer.from([0x72, 0xe9, 0x73, 0x75, 0x6d, 0xe9, 0x20, 0xff, 0xfe, 0x0a]);
    const binaryBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02, 0xff, 0x00, 0x42]);
    const utf8Text = "héllo 🌍\nline 2\n";
    writeFileSync(join(worktree.path, "latin1.txt"), nextLatin1);
    writeFileSync(join(worktree.path, "bin.dat"), binaryBytes);
    writeFileSync(join(worktree.path, "utf8.txt"), utf8Text);
    writeFileSync(join(worktree.path, "empty.txt"), "");
    rmSync(join(worktree.path, "remove.txt"));

    // Point PI_CODING_AGENT_DIR to a fresh directory with no subagent-worktrees/ folder yet (DA-29).
    const freshAgentDir = mkdtempSync(join(tmpdir(), "pi-subagent-fresh-agent-"));
    process.env.PI_CODING_AGENT_DIR = freshAgentDir;
    try {
      const applied = await applyAgentWorktree(exec, worktree);
      assert.equal(applied.changed, true);
      assert.deepEqual(readFileSync(join(repo, "latin1.txt")), nextLatin1);
      assert.deepEqual(readFileSync(join(repo, "bin.dat")), binaryBytes);
      assert.equal(readFileSync(join(repo, "utf8.txt"), "utf8"), utf8Text);
      assert.equal(readFileSync(join(repo, "empty.txt"), "utf8"), "");
      assert.equal(existsSync(join(repo, "remove.txt")), false);
    } finally {
      rmSync(freshAgentDir, { recursive: true, force: true });
      process.env.PI_CODING_AGENT_DIR = agentDir;
    }

    // Externally delete and prune the worktree, then verify discardAgentWorktree succeeds and removes the branch.
    rmSync(worktree.path, { recursive: true, force: true });
    await exec("git", ["-C", repo, "worktree", "prune"]);
    await discardAgentWorktree(exec, worktree);
    await discardAgentWorktree(exec, worktree); // idempotent second call
    const branchCheck = await exec("git", ["-C", repo, "rev-parse", "--verify", `refs/heads/${worktree.branch}`]);
    assert.notEqual(branchCheck.code, 0);
    worktree = undefined;
  } finally {
    if (worktree) await discardAgentWorktree(exec, worktree).catch(() => undefined);
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    rmSync(repo, { recursive: true, force: true });
    rmSync(agentDir, { recursive: true, force: true });
  }
});
