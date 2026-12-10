import type { ReviewBatch } from "./batch.ts"
import { createBatch, findBatchForThread, listBatches, loadBatch, recordResult, saveBatch } from "./batch.ts"
import { loadConfig, loadTemplates } from "./config.ts"
import type { FileDiff } from "./diff.ts"
import type { Delivered, Handler } from "./handler.ts"
import { parseUnifiedDiff } from "./diff.ts"
import type { ChangedFile, Exec, RepoBasics, ReviewScope } from "./git.ts"
import { getFileDiff, getRepoBasics, getRepoInfo, listChangedFiles } from "./git.ts"
import type { Templates } from "./config.ts"
import type { DispatchPrompt, ReplyVia } from "./render.ts"
import { buildDispatchPrompt, parseAgentSections } from "./render.ts"
import { findThreadState, legacyStatePath, loadState, reanchorThreads, saveState, statePath } from "./store.ts"
import type { RemoteReview, ReplyStatus, ReviewState, Thread } from "./threads.ts"
import { applyAgentReply, dispatchStatus, isInFlight, setStatus } from "./threads.ts"

/** Host-specific knobs. `legacyAgentDir` lets the pi host pick up reviews saved before the standalone store. */
export interface HostOptions {
  legacyAgentDir?: string
}

export interface LoadedReview {
  state: ReviewState
  files: FileDiff[]
  file: string
}

function stateFiles(repo: RepoBasics, host: HostOptions): { file: string; legacy?: string } {
  return {
    file: statePath(repo.root, repo.branch),
    legacy: host.legacyAgentDir ? legacyStatePath(host.legacyAgentDir, repo.root, repo.branch) : undefined,
  }
}

export interface ReviewSource {
  root: string
  key: string
  label: string
  remote?: RemoteReview
  changed: ChangedFile[]
  diff(entry: ChangedFile): Promise<string>
}

export async function loadReviewFrom(source: ReviewSource, host: HostOptions = {}): Promise<LoadedReview> {
  const files: FileDiff[] = []
  for (const entry of source.changed) {
    files.push(parseUnifiedDiff(await source.diff(entry), entry.path, entry.oldPath))
  }

  const { file, legacy } = stateFiles({ root: source.root, branch: source.key }, host)
  const state = await loadState(file, source.root, source.key, source.label, legacy)
  state.repo = source.root
  state.branch = source.key
  if (source.remote) {
    const previous = state.remote?.headSha
    state.remote = { ...source.remote, ...(previous && previous !== source.remote.headSha ? { movedFrom: previous } : {}) }
  }

  reanchorThreads(state, new Map(files.map((entry) => [entry.path, entry])))
  await saveState(file, state)

  return { state, files, file }
}

export async function loadReview(
  exec: Exec,
  args: { scope: ReviewScope; baseOverride?: string },
  host: HostOptions = {},
): Promise<LoadedReview> {
  const repo = await getRepoInfo(exec, args)
  return loadReviewFrom(
    {
      root: repo.root,
      key: repo.branch,
      label: repo.scope === "local" ? "HEAD (local changes)" : repo.baseRef,
      changed: await listChangedFiles(exec, repo.diffBase),
      diff: (entry) => getFileDiff(exec, repo.diffBase, entry),
    },
    host,
  )
}

/** Current branch state without computing the diff (for CLI/MCP replies). */
export async function loadBranchState(
  exec: Exec,
  host: HostOptions = {},
): Promise<{ repo: RepoBasics; state: ReviewState; file: string }> {
  const repo = await getRepoBasics(exec)
  const { file, legacy } = stateFiles(repo, host)
  const state = await loadState(file, repo.root, repo.branch, undefined, legacy)
  return { repo, state, file }
}

export interface Dispatched {
  batch: ReviewBatch
  prompt: DispatchPrompt
}

/** Mark threads in flight, record a batch, and render the prompt. Delivery is the transport's job. */
export async function dispatchThreads(
  exec: Exec,
  loaded: { state: ReviewState; file: string; files?: FileDiff[] },
  threads: Thread[],
  options: {
    transport: string
    replyVia: ReplyVia
    deleted?: Iterable<string>
    nitCommand?: string
    templates?: Templates
    head?: string
  },
): Promise<Dispatched> {
  for (const thread of threads) setStatus(thread, dispatchStatus(thread))
  await saveState(loaded.file, loaded.state, options.deleted)

  const config = loadConfig()
  const prompt = buildDispatchPrompt(threads, loaded.state.baseRef, {
    replyVia: options.replyVia,
    templates: options.templates ?? loadTemplates(),
    context: config.context,
    branch: loaded.state.branch,
    nitCommand: options.nitCommand,
    files: loaded.files ? new Map(loaded.files.map((file) => [file.path, file])) : undefined,
  })
  const head = options.head ? undefined : await exec("git", ["rev-parse", "HEAD"])
  const batch = createBatch(loaded.state, threads, {
    transport: options.transport,
    replyVia: options.replyVia,
    prompt: prompt.text,
    head: options.head ?? (head && head.code === 0 ? head.stdout.trim() : undefined),
  })
  await saveBatch(batch)
  return { batch, prompt }
}

export interface Sent extends Dispatched {
  delivered: Delivered
  settled?: Awaited<ReturnType<typeof settleBatch>>
}

/** Dispatch threads through a handler, and settle the batch if the handler saw the agent finish. */
export async function sendReview(
  exec: Exec,
  loaded: { state: ReviewState; file: string; files?: FileDiff[] },
  threads: Thread[],
  handler: Handler,
  options: {
    cwd: string
    replyVia?: ReplyVia
    deleted?: Iterable<string>
    nitCommand?: string
    host?: HostOptions
    templates?: Templates
    head?: string
  },
): Promise<Sent> {
  const dispatched = await dispatchThreads(exec, loaded, threads, {
    transport: handler.name,
    replyVia: options.replyVia ?? handler.replyVia,
    deleted: options.deleted,
    nitCommand: options.nitCommand,
    templates: options.templates,
    head: options.head,
  })
  const delivered = await handler.deliver({ prompt: dispatched.prompt.text, batch: dispatched.batch, cwd: options.cwd })
  const settled = delivered.finished
    ? await settleBatch(exec, dispatched.batch.id, delivered.finalText, options.host)
    : undefined
  return { ...dispatched, delivered, settled }
}

/** Structured per-thread reply from an agent (MCP tool or CLI). */
export async function replyToThreadById(
  exec: Exec,
  threadId: string,
  text: string,
  options: { status?: ReplyStatus; source: "tool" | "cli"; host?: HostOptions },
): Promise<Thread> {
  const current = await loadBranchState(exec, options.host)
  let { state, file } = current
  const { repo } = current
  let thread = state.threads.find((entry) => entry.id === threadId)
  if (!thread) {
    const found = await findThreadState(repo.root, threadId)
    thread = found?.state.threads.find((entry) => entry.id === threadId)
    if (found) ({ state, file } = found)
  }
  if (!thread) throw new Error(`no thread ${threadId} on ${repo.branch}`)

  applyAgentReply(thread, text, options.status)
  await saveState(file, state)

  const batch = findBatchForThread(await listBatches(repo.root, state.branch), threadId)
  if (batch) {
    recordResult(batch, { threadId, status: thread.status, reply: text, source: options.source })
    await saveBatch(batch)
  }
  return thread
}

/**
 * The agent finished its turn. Threads that already got a structured reply are left alone.
 * The rest are filled from the final message's numbered sections; if there is nothing to
 * route, they are flagged `needs_review` rather than silently resolved.
 */
export async function settleBatch(
  exec: Exec,
  batchId: string,
  finalText: string | undefined,
  host: HostOptions = {},
): Promise<{ batch: ReviewBatch; routed: number; unanswered: number } | null> {
  const { repo, state, file } = await loadBranchState(exec, host)
  const batch = await loadBatch(repo.root, repo.branch, batchId)
  if (!batch) return null

  const sections = finalText ? parseAgentSections(finalText) : new Map<number, string>()
  const replied = new Set(batch.results.map((result) => result.threadId))
  let routed = 0
  let unanswered = 0

  batch.threadIds.forEach((id, index) => {
    if (replied.has(id)) return
    const thread = state.threads.find((entry) => entry.id === id)
    if (!thread || !isInFlight(thread)) return

    // With no sections at all, a lone free-form answer to a single-thread batch is still unambiguous.
    const reply = sections.get(index + 1) ?? (sections.size === 0 && batch.threadIds.length === 1 ? finalText : undefined)
    if (reply) {
      applyAgentReply(thread, reply)
      recordResult(batch, { threadId: id, status: thread.status, reply, source: "sections" })
      routed++
    } else {
      setStatus(thread, "needs_review")
      recordResult(batch, { threadId: id, status: thread.status, source: "settle" })
      unanswered++
    }
  })

  batch.status = "settled"
  batch.settledAt ??= Date.now()
  await saveState(file, state)
  await saveBatch(batch)
  return { batch, routed, unanswered }
}

export async function pendingThreads(exec: Exec, host: HostOptions = {}): Promise<{ batches: ReviewBatch[]; threads: Thread[] }> {
  const { repo, state } = await loadBranchState(exec, host)
  const batches = (await listBatches(repo.root, repo.branch)).filter((batch) => batch.status === "pending")
  const ids = new Set(batches.flatMap((batch) => batch.threadIds))
  return { batches, threads: state.threads.filter((thread) => ids.has(thread.id) && isInFlight(thread)) }
}
