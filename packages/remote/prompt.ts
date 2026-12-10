import type { Templates } from "../core/config.ts"
import type { FileDiff } from "../core/diff.ts"
import { diffSnippet } from "../core/render.ts"
import type { RemoteReview, Thread } from "../core/threads.ts"
import { threadLocation } from "../core/threads.ts"

export function remoteTemplates(input: { remote: RemoteReview; baseRef: string; worktree: string }): Templates {
  const { remote, baseRef, worktree } = input
  return {
    header: [
      `I am reviewing someone else's branch \`${remote.ref}\` (commit \`${remote.headSha.slice(0, 7)}\`, diffed against \`${baseRef}\`) and have {count} question(s) about it.`,
      "",
      `A read-only checkout of that commit is at \`${worktree}\`. Read the code there for context. Do not run commands that modify it.`,
    ].join("\n"),
    footer: [
      "Guidelines:",
      "- Answer only. Do not edit any files, here or in the checkout.",
      "- Look at the code around the commented lines before answering; the diff alone may not be enough.",
      "- If the question rests on a wrong assumption, say so instead of guessing.",
    ].join("\n"),
  }
}

export function authorMarkdown(input: { remote: RemoteReview; baseRef: string; threads: Thread[]; files: Map<string, FileDiff> }): string {
  const { remote, baseRef, threads, files } = input
  const sorted = [...threads].sort((a, b) => (a.path === b.path ? a.line - b.line : a.path.localeCompare(b.path)))
  const sections = sorted.map((thread) => {
    const file = files.get(thread.path)
    const snippet = file ? diffSnippet(thread, file) : undefined
    const text = thread.messages.find((message) => message.role === "user")?.text ?? ""
    return [`### \`${threadLocation(thread)}\``, ...(snippet ? ["", snippet] : []), "", text].join("\n")
  })
  return [`Review of \`${remote.ref}\` (commit \`${remote.headSha.slice(0, 7)}\`, against \`${baseRef}\`): ${sorted.length} comment(s)`, "", ...sections.flatMap((section) => [section, ""])]
    .join("\n")
    .trim()
}
