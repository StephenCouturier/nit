import type { Exec } from "../core/git.ts"
import { detectBaseRef, getFileDiff, getRepoBasics, listChangedFiles } from "../core/git.ts"
import type { ReviewSource } from "../core/review.ts"
import { findPullRequest } from "./github.ts"

export interface RemoteOptions {
  ref: string
  base?: string
  fetch?: boolean
}

export interface RemoteSource extends ReviewSource {
  remote: NonNullable<ReviewSource["remote"]>
  remoteName: string
  branch: string
  warnings: string[]
}

async function git(exec: Exec, args: string[]): Promise<string | null> {
  const result = await exec("git", args)
  return result.code === 0 ? result.stdout.trim() : null
}

export async function splitRef(exec: Exec, ref: string): Promise<{ remote: string; branch: string }> {
  const cleaned = ref.replace(/^refs\/remotes\//, "").replace(/^remotes\//, "")
  const remotes = ((await git(exec, ["remote"])) ?? "").split("\n").filter(Boolean)
  const match = remotes.filter((name) => cleaned.startsWith(`${name}/`)).sort((a, b) => b.length - a.length)[0]
  if (match) return { remote: match, branch: cleaned.slice(match.length + 1) }
  return { remote: remotes.includes("origin") ? "origin" : (remotes[0] ?? "origin"), branch: cleaned }
}

function firstLine(text: string): string {
  return text.trim().split("\n")[0] ?? ""
}

export async function resolveRemoteReview(exec: Exec, options: RemoteOptions): Promise<RemoteSource> {
  const { root } = await getRepoBasics(exec)
  const { remote, branch } = await splitRef(exec, options.ref)
  const warnings: string[] = []
  const tracking = `refs/remotes/${remote}/${branch}`

  if (options.fetch !== false) {
    const fetched = await exec("git", ["fetch", remote, `+refs/heads/${branch}:${tracking}`])
    if (fetched.code !== 0) warnings.push(`fetch failed, using the cached ref: ${firstLine(fetched.stderr)}`)
  }

  const headSha = (await git(exec, ["rev-parse", "--verify", "--quiet", `${tracking}^{commit}`])) ?? (await git(exec, ["rev-parse", "--verify", "--quiet", `${options.ref}^{commit}`]))
  if (!headSha) throw new Error(`remote ref not found: ${options.ref}`)

  const pr = await findPullRequest(exec, branch)

  let baseRef: string | null = null
  if (options.base) {
    baseRef = await detectBaseRef(exec, options.base)
    if (!baseRef) throw new Error(`base ref not found: ${options.base}`)
  } else {
    if (pr) {
      const prBase = `${remote}/${pr.baseRefName}`
      if (options.fetch !== false) await exec("git", ["fetch", remote, `+refs/heads/${pr.baseRefName}:refs/remotes/${prBase}`])
      baseRef = await detectBaseRef(exec, prBase)
    }
    baseRef ??= await detectBaseRef(exec)
  }
  if (!baseRef) throw new Error("could not determine a base branch (pass --base <ref>)")

  const baseSha = await git(exec, ["merge-base", baseRef, headSha])
  if (!baseSha) throw new Error(`no merge base between ${baseRef} and ${options.ref}`)

  const ref = `${remote}/${branch}`
  return {
    root,
    key: `remote/${ref}`,
    label: baseRef,
    remote: { ref, headSha, baseSha, ...(pr ? { pr } : {}) },
    remoteName: remote,
    branch,
    warnings,
    changed: await listChangedFiles(exec, baseSha, headSha),
    diff: (entry) => getFileDiff(exec, baseSha, entry, 5, headSha),
  }
}
