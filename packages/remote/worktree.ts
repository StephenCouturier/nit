import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { Exec } from "../core/git.ts"
import { REVIEW_MARKER } from "../core/git.ts"
import { dataDir, slugify } from "../core/store.ts"

export function worktreePath(root: string, key: string, baseDir = dataDir()): string {
  return join(baseDir, "worktrees", slugify(root), slugify(key))
}

async function must(exec: Exec, args: string[]): Promise<string> {
  const result = await exec("git", args)
  if (result.code !== 0) throw new Error(`git ${args[0]} failed: ${(result.stderr || result.stdout).trim().split("\n")[0]}`)
  return result.stdout.trim()
}

export async function ensureWorktree(
  exec: Exec,
  input: { root: string; key: string; headSha: string },
  baseDir = dataDir(),
): Promise<string> {
  const path = worktreePath(input.root, input.key, baseDir)
  await exec("git", ["worktree", "prune"])
  if (existsSync(join(path, ".git"))) {
    await must(exec, ["-C", path, "checkout", "--detach", "--force", input.headSha])
  } else {
    await must(exec, ["worktree", "add", "--detach", path, input.headSha])
  }
  const gitDir = await must(exec, ["-C", path, "rev-parse", "--absolute-git-dir"])
  writeFileSync(join(gitDir, REVIEW_MARKER), JSON.stringify({ root: input.root, branch: input.key }))
  return path
}

export interface WorktreeEntry {
  path: string
  key: string
  ref: string
}

export function listWorktrees(root: string, baseDir = dataDir()): WorktreeEntry[] {
  const dir = join(baseDir, "worktrees", slugify(root))
  if (!existsSync(dir)) return []
  const entries: WorktreeEntry[] = []
  for (const name of readdirSync(dir)) {
    const path = join(dir, name)
    try {
      const gitFile = readFileSync(join(path, ".git"), "utf-8").trim().replace(/^gitdir:\s*/, "")
      const marker = JSON.parse(readFileSync(join(gitFile, REVIEW_MARKER), "utf-8")) as { branch: string }
      entries.push({ path, key: marker.branch, ref: marker.branch.replace(/^remote\//, "") })
    } catch {
      entries.push({ path, key: name, ref: "" })
    }
  }
  return entries
}

export async function pruneWorktrees(exec: Exec, root: string, options: { all?: boolean } = {}, baseDir = dataDir()): Promise<WorktreeEntry[]> {
  const removed: WorktreeEntry[] = []
  for (const entry of listWorktrees(root, baseDir)) {
    const alive =
      entry.ref !== "" &&
      (await exec("git", ["rev-parse", "--verify", "--quiet", `refs/remotes/${entry.ref}^{commit}`])).code === 0
    if (alive && !options.all) continue
    await exec("git", ["worktree", "remove", "--force", entry.path])
    removed.push(entry)
  }
  await exec("git", ["worktree", "prune"])
  return removed
}
