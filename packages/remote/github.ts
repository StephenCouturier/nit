import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { FileDiff } from "../core/diff.ts"
import type { Exec } from "../core/git.ts"
import type { RemoteReview, Thread } from "../core/threads.ts"
import { setStatus, threadEnd } from "../core/threads.ts"

export type PullRequest = NonNullable<RemoteReview["pr"]>

export interface PostResult {
  inline: number
  downgraded: number
  url?: string
}

const MARKER = /<!-- nit:(\w+) -->/

export async function findPullRequest(exec: Exec, branch: string): Promise<PullRequest | null> {
  const result = await exec("gh", [
    "pr",
    "list",
    "--head",
    branch,
    "--state",
    "open",
    "--limit",
    "1",
    "--json",
    "number,url,baseRefName,headRefOid",
  ])
  if (result.code !== 0) return null
  try {
    const [first] = JSON.parse(result.stdout) as { number: number; url: string; baseRefName: string; headRefOid: string }[]
    return first ? { number: first.number, url: first.url, baseRefName: first.baseRefName, headSha: first.headRefOid } : null
  } catch {
    return null
  }
}

export function commentableLines(file: FileDiff | undefined): { right: Set<number>; left: Set<number> } {
  const right = new Set<number>()
  const left = new Set<number>()
  for (const hunk of file?.hunks ?? []) {
    const changed = hunk.lines.flatMap((line, index) => (line.origin === "context" ? [] : [index]))
    hunk.lines.forEach((line, index) => {
      if (line.origin === "add" && line.newNo !== null) right.add(line.newNo)
      else if (line.origin === "del" && line.oldNo !== null) left.add(line.oldNo)
      else if (line.origin === "context" && changed.some((at) => Math.abs(at - index) <= 3) && line.newNo !== null) {
        right.add(line.newNo)
      }
    })
  }
  return { right, left }
}

interface InlineComment {
  path: string
  body: string
  line: number
  side: "LEFT" | "RIGHT"
  start_line?: number
  start_side?: "LEFT" | "RIGHT"
}

function commentBody(thread: Thread): string {
  const text = thread.messages.find((message) => message.role === "user")?.text ?? ""
  return `${text}\n\n<!-- nit:${thread.id} -->`
}

function toInline(thread: Thread, file: FileDiff | undefined): InlineComment | null {
  if (thread.line <= 0) return null
  const { right, left } = commentableLines(file)
  const set = thread.side === "old" ? left : right
  const end = threadEnd(thread)
  for (let line = thread.line; line <= end; line++) if (!set.has(line)) return null
  const side = thread.side === "old" ? "LEFT" : "RIGHT"
  const base: InlineComment = { path: thread.path, body: commentBody(thread), line: end, side }
  return end > thread.line ? { ...base, start_line: thread.line, start_side: side } : base
}

function bodyEntry(thread: Thread): string {
  const text = thread.messages.find((message) => message.role === "user")?.text ?? ""
  const quote = thread.anchorText.trim() ? `\n\n\`\`\`\n${thread.anchorText}\n\`\`\`` : ""
  const where = thread.line > 0 ? `${thread.path}:${thread.line}${threadEnd(thread) > thread.line ? `-${threadEnd(thread)}` : ""}` : thread.path
  return `**\`${where}\`**${quote}\n\n${text}\n\n<!-- nit:${thread.id} -->`
}

async function api(exec: Exec, args: string[]): Promise<string> {
  const result = await exec("gh", ["api", ...args])
  if (result.code !== 0) throw new Error(`gh api failed: ${(result.stderr || result.stdout).trim().split("\n")[0] ?? result.code}`)
  return result.stdout
}

export async function postReview(
  exec: Exec,
  input: {
    pr: PullRequest
    headSha: string
    baseRef: string
    threads: Thread[]
    files: Map<string, FileDiff>
  },
): Promise<PostResult> {
  const { pr, headSha, threads, files } = input
  if (pr.headSha !== headSha) {
    throw new Error(`the PR head is ${pr.headSha.slice(0, 7)} but you reviewed ${headSha.slice(0, 7)}; reopen the review to refetch`)
  }

  const inlineThreads = new Map<string, InlineComment>()
  const downgraded: Thread[] = []
  for (const thread of threads) {
    const inline = toInline(thread, files.get(thread.path))
    if (inline) inlineThreads.set(thread.id, inline)
    else downgraded.push(thread)
  }

  const body = [
    "Review comments from nit.",
    ...(downgraded.length > 0
      ? ["", "Comments outside the diff GitHub can anchor to:", "", ...downgraded.map(bodyEntry).flatMap((entry) => [entry, ""])]
      : []),
  ]
    .join("\n")
    .trim()

  const dir = mkdtempSync(join(tmpdir(), "nit-gh-"))
  try {
    const payload = join(dir, "review.json")
    writeFileSync(
      payload,
      JSON.stringify({ commit_id: headSha, event: "COMMENT", body, comments: [...inlineThreads.values()] }),
    )
    const created = JSON.parse(
      await api(exec, ["--method", "POST", `repos/{owner}/{repo}/pulls/${pr.number}/reviews`, "--input", payload]),
    ) as { id: number; html_url?: string }

    const posted = JSON.parse(
      await api(exec, [`repos/{owner}/{repo}/pulls/${pr.number}/reviews/${created.id}/comments`, "--paginate", "--slurp"]),
    ) as { id: number; body: string }[][]
    for (const comment of posted.flat()) {
      const id = MARKER.exec(comment.body)?.[1]
      const thread = id ? threads.find((entry) => entry.id === id) : undefined
      if (thread) thread.github = { commentId: comment.id }
    }
    for (const thread of threads) setStatus(thread, "asking")
    return { inline: inlineThreads.size, downgraded: downgraded.length, url: created.html_url }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

export async function pullReplies(exec: Exec, pr: PullRequest, threads: Thread[]): Promise<number> {
  const tracked = threads.filter((thread) => thread.github)
  if (tracked.length === 0) return 0
  const comments = (
    JSON.parse(await api(exec, [`repos/{owner}/{repo}/pulls/${pr.number}/comments`, "--paginate", "--slurp"])) as {
      id: number
      body: string
      in_reply_to_id?: number
      created_at: string
      user?: { login?: string }
    }[][]
  ).flat()

  let added = 0
  for (const thread of tracked) {
    const root = thread.github!.commentId
    const seen = new Set(thread.messages.flatMap((message) => (message.githubId ? [message.githubId] : [])))
    const replies = comments
      .filter((comment) => comment.in_reply_to_id === root && !seen.has(comment.id) && !MARKER.test(comment.body))
      .sort((a, b) => a.created_at.localeCompare(b.created_at))
    for (const reply of replies) {
      const who = reply.user?.login ? `@${reply.user.login}: ` : ""
      thread.messages.push({ role: "author", text: `${who}${reply.body}`, ts: Date.parse(reply.created_at) || Date.now(), githubId: reply.id })
      added++
    }
    if (replies.length > 0) setStatus(thread, "answered")
  }
  return added
}
