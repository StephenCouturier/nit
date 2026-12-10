import { createBatch, saveBatch } from "../core/batch.ts"
import type { FileDiff } from "../core/diff.ts"
import { nodeExec } from "../core/exec.ts"
import type { Handler } from "../core/handler.ts"
import type { ReplyVia } from "../core/render.ts"
import type { Sent } from "../core/review.ts"
import { loadReviewFrom, sendReview } from "../core/review.ts"
import { saveState } from "../core/store.ts"
import type { Thread } from "../core/threads.ts"
import { setStatus } from "../core/threads.ts"
import { pullReplies, postReview } from "./github.ts"
import { authorMarkdown, remoteTemplates } from "./prompt.ts"
import { resolveRemoteReview } from "./source.ts"
import { ensureWorktree } from "./worktree.ts"

export interface RemoteReviewInput {
  cwd: string
  ref: string
  base?: string
  fetch: boolean
  handler: Handler
  exportHandler: Handler
  replyVia?: ReplyVia
  nitCommand: string
  report: (sent: Sent) => void
}

function note(message: string): void {
  process.stderr.write(`${message}\n`)
}

export async function reviewRemote(input: RemoteReviewInput): Promise<void> {
  const exec = nodeExec(input.cwd)
  const source = await resolveRemoteReview(exec, { ref: input.ref, base: input.base, fetch: input.fetch })
  for (const warning of source.warnings) note(`nit: ${warning}`)

  const loaded = await loadReviewFrom(source)
  const { state } = loaded
  const remote = state.remote!

  if (remote.pr) {
    try {
      const added = await pullReplies(exec, remote.pr, state.threads)
      if (added > 0) {
        await saveState(loaded.file, state)
        note(`nit: ${added} new reply(ies) from the PR`)
      }
    } catch (error) {
      note(`nit: could not sync PR replies: ${(error as Error).message}`)
    }
  }

  if (loaded.files.length === 0) {
    note(`no changes in ${remote.ref} against ${state.baseRef}`)
    process.exitCode = 1
    return
  }

  const { runReviewTui } = await import("../tui/standalone.ts")
  const { threads, action, deleted } = await runReviewTui(loaded, { sendLabel: input.handler.sendLabel })
  if (threads.length === 0) {
    process.exitCode = 130
    return
  }

  const files = new Map(loaded.files.map((file) => [file.path, file]))

  if (action === "post") {
    await postToAuthor(input, exec, loaded, threads, deleted, files)
    return
  }

  const worktree = await ensureWorktree(exec, { root: source.root, key: source.key, headSha: remote.headSha })
  input.report(
    await sendReview(nodeExec(worktree), loaded, threads, input.handler, {
      cwd: worktree,
      replyVia: input.replyVia,
      deleted,
      nitCommand: input.nitCommand,
      templates: remoteTemplates({ remote, baseRef: state.baseRef, worktree }),
      head: remote.headSha,
    }),
  )
}

async function postToAuthor(
  input: RemoteReviewInput,
  exec: ReturnType<typeof nodeExec>,
  loaded: Awaited<ReturnType<typeof loadReviewFrom>>,
  threads: Thread[],
  deleted: Set<string>,
  files: Map<string, FileDiff>,
): Promise<void> {
  const { state } = loaded
  const remote = state.remote!

  if (remote.pr) {
    try {
      const posted = await postReview(exec, { pr: remote.pr, headSha: remote.headSha, baseRef: state.baseRef, threads, files })
      await saveState(loaded.file, state, deleted)
      const moved = posted.downgraded > 0 ? `, ${posted.downgraded} moved into the review body (outside the diff)` : ""
      note(`nit: posted ${posted.inline} inline comment(s)${moved} to ${posted.url ?? remote.pr.url}`)
      return
    } catch (error) {
      note(`nit: could not post to the PR (${(error as Error).message}); exporting markdown instead`)
    }
  } else {
    note("nit: no open PR found for this branch (or gh is unavailable); exporting markdown instead")
  }

  const prompt = authorMarkdown({ remote, baseRef: state.baseRef, threads, files })
  for (const thread of threads) setStatus(thread, "asking")
  await saveState(loaded.file, state, deleted)
  const batch = createBatch(state, threads, { transport: input.exportHandler.name, replyVia: "cli", prompt, head: remote.headSha })
  await saveBatch(batch)
  const delivered = await input.exportHandler.deliver({ prompt, batch, cwd: input.cwd })
  if (delivered.message) note(delivered.message)
}
