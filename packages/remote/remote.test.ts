import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { before, test } from "node:test"
import { parseUnifiedDiff } from "../core/diff.ts"
import { nodeExec } from "../core/exec.ts"
import type { Exec } from "../core/git.ts"
import { getRepoBasics } from "../core/git.ts"
import { loadBranchState, loadReviewFrom, replyToThreadById } from "../core/review.ts"
import { addThread } from "../core/threads.ts"
import { commentableLines, findPullRequest, postReview, pullReplies } from "./github.ts"
import { authorMarkdown, remoteTemplates } from "./prompt.ts"
import { resolveRemoteReview } from "./source.ts"
import { ensureWorktree, pruneWorktrees } from "./worktree.ts"

function temp(): string {
  return mkdtempSync(join(tmpdir(), "nit-remote-"))
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf-8" }).trim()
}

const lines = (count: number, edit: Record<number, string> = {}) =>
  `${Array.from({ length: count }, (_, index) => edit[index + 1] ?? `line${index + 1}`).join("\n")}\n`

function fixture(): { user: string; author: string } {
  const origin = join(temp(), "origin.git")
  git(temp(), "init", "-q", "--bare", "-b", "main", origin)
  const author = join(temp(), "author")
  git(temp(), "clone", "-q", origin, author)
  git(author, "checkout", "-q", "-b", "main")
  writeFileSync(join(author, "a.txt"), lines(30))
  git(author, "add", ".")
  git(author, "commit", "-q", "-m", "init")
  git(author, "push", "-q", "origin", "main")
  git(author, "checkout", "-q", "-b", "feature")
  writeFileSync(join(author, "a.txt"), lines(30, { 10: "TEN" }))
  git(author, "commit", "-q", "-am", "change")
  git(author, "push", "-q", "origin", "feature")
  const user = join(temp(), "user")
  git(temp(), "clone", "-q", origin, user)
  return { user, author }
}

function fakeGh(handler: (args: string[]) => { code?: number; stdout?: string }): Exec {
  const real = nodeExec(process.cwd())
  return async (command, args) => {
    if (command !== "gh") return real(command, args)
    const out = handler(args)
    return { stdout: out.stdout ?? "", stderr: "", code: out.code ?? 0 }
  }
}

function execIn(cwd: string, gh: (args: string[]) => { code?: number; stdout?: string }): Exec {
  const real = nodeExec(cwd)
  const stub = fakeGh(gh)
  return (command, args) => (command === "gh" ? stub(command, args) : real(command, args))
}

const noPr = () => ({ code: 1 })

before(() => {
  process.env.NIT_HOME = temp()
})

test("resolves a remote branch without checking it out, diffed against the auto-detected base", async () => {
  const { user } = fixture()
  const source = await resolveRemoteReview(execIn(user, noPr), { ref: "origin/feature" })
  assert.equal(source.key, "remote/origin/feature")
  assert.equal(source.label, "origin/main")
  assert.equal(source.remote.pr, undefined)
  assert.deepEqual(source.changed.map((file) => file.path), ["a.txt"])
  assert.match(await source.diff(source.changed[0]!), /\+TEN/)
  assert.equal(git(user, "rev-parse", "--abbrev-ref", "HEAD"), "main")
  assert.equal(source.remote.headSha, git(user, "rev-parse", "origin/feature"))
})

test("a plain branch name defaults to origin, and --base overrides the base", async () => {
  const { user } = fixture()
  const source = await resolveRemoteReview(execIn(user, noPr), { ref: "feature", base: "origin/main" })
  assert.equal(source.remote.ref, "origin/feature")
  await assert.rejects(resolveRemoteReview(execIn(user, noPr), { ref: "nope" }), /remote ref not found/)
})

test("the PR's base is the default base", async () => {
  const { user, author } = fixture()
  git(author, "checkout", "-q", "-b", "dev", "main")
  writeFileSync(join(author, "b.txt"), "b\n")
  git(author, "add", ".")
  git(author, "commit", "-q", "-m", "dev")
  git(author, "push", "-q", "origin", "dev")
  const head = git(author, "rev-parse", "feature")
  const gh = (args: string[]) => ({
    stdout: JSON.stringify([{ number: 7, url: "https://x/pull/7", baseRefName: "dev", headRefOid: head }]),
    ...(args[0] === "pr" ? {} : { code: 1 }),
  })
  const source = await resolveRemoteReview(execIn(user, gh), { ref: "origin/feature" })
  assert.equal(source.label, "origin/dev")
  assert.equal(source.remote.pr?.number, 7)
  assert.equal((await findPullRequest(execIn(user, gh), "feature"))?.baseRefName, "dev")
})

test("a moved branch is flagged and threads keep their anchors", async () => {
  const { user, author } = fixture()
  const exec = execIn(user, noPr)
  const first = await loadReviewFrom(await resolveRemoteReview(exec, { ref: "origin/feature" }))
  addThread(first.state, { path: "a.txt", line: 10, side: "new", anchorText: "TEN", kind: "question", audience: "ai", text: "why" })
  const { saveState } = await import("../core/store.ts")
  await saveState(first.file, first.state)

  writeFileSync(join(author, "a.txt"), lines(30, { 1: "ONE", 10: "TEN" }))
  git(author, "commit", "-q", "-am", "more")
  git(author, "push", "-q", "origin", "feature")

  const second = await loadReviewFrom(await resolveRemoteReview(exec, { ref: "origin/feature" }))
  assert.equal(second.state.remote?.movedFrom, first.state.remote?.headSha)
  assert.equal(second.state.threads.length, 1)
  assert.equal(second.state.threads[0]!.status, "open")
})

test("the worktree is detached, reused at a new sha, and resolves to the remote review state", async () => {
  const { user, author } = fixture()
  const exec = execIn(user, noPr)
  const source = await resolveRemoteReview(exec, { ref: "origin/feature" })
  const base = temp()
  const path = await ensureWorktree(exec, { root: source.root, key: source.key, headSha: source.remote.headSha }, base)
  assert.equal(git(path, "rev-parse", "HEAD"), source.remote.headSha)
  assert.equal(git(path, "rev-parse", "--abbrev-ref", "HEAD"), "HEAD")
  assert.deepEqual(await getRepoBasics(nodeExec(path)), { root: source.root, branch: "remote/origin/feature" })

  writeFileSync(join(author, "a.txt"), lines(30, { 2: "TWO" }))
  git(author, "commit", "-q", "-am", "next")
  git(author, "push", "-q", "origin", "feature")
  const next = await resolveRemoteReview(exec, { ref: "origin/feature" })
  assert.equal(await ensureWorktree(exec, { root: next.root, key: next.key, headSha: next.remote.headSha }, base), path)
  assert.equal(git(path, "rev-parse", "HEAD"), next.remote.headSha)

  assert.deepEqual(await pruneWorktrees(exec, source.root, {}, base), [])
  git(user, "update-ref", "-d", "refs/remotes/origin/feature")
  const removed = await pruneWorktrees(exec, source.root, {}, base)
  assert.equal(removed.length, 1)
  assert.equal(existsSync(path), false)
})

test("an agent in your own checkout can reply to a remote thread", async () => {
  const { user } = fixture()
  const exec = execIn(user, noPr)
  const loaded = await loadReviewFrom(await resolveRemoteReview(exec, { ref: "origin/feature" }))
  const thread = addThread(loaded.state, { path: "a.txt", line: 10, side: "new", anchorText: "TEN", kind: "question", audience: "ai", text: "why" })
  thread.status = "asking"
  const { saveState } = await import("../core/store.ts")
  await saveState(loaded.file, loaded.state)

  await replyToThreadById(exec, thread.id, "because", { source: "cli" })
  const reloaded = await loadReviewFrom(await resolveRemoteReview(exec, { ref: "origin/feature" }))
  assert.equal(reloaded.state.threads[0]!.status, "answered")
  assert.equal((await loadBranchState(exec)).state.threads.length, 0)
})

test("only lines GitHub can anchor to are commentable", () => {
  const file = parseUnifiedDiff(
    ["@@ -1,12 +1,12 @@", " 1", " 2", " 3", " 4", " 5", "-six", "+SIX", " 7", " 8", " 9", " 10", " 11"].join("\n") + "\n",
    "f",
  )
  const { right, left } = commentableLines(file)
  assert.deepEqual([...left], [6])
  assert.deepEqual([...right].sort((a, b) => a - b), [3, 4, 5, 6, 7, 8, 9])
})

test("posting makes one COMMENT review, downgrading lines outside the diff", async () => {
  const { user } = fixture()
  const source = await resolveRemoteReview(execIn(user, noPr), { ref: "origin/feature" })
  const loaded = await loadReviewFrom(source)
  const inline = addThread(loaded.state, { path: "a.txt", line: 10, side: "new", anchorText: "TEN", kind: "question", audience: "author", text: "why TEN?" })
  const far = addThread(loaded.state, { path: "a.txt", line: 1, side: "new", anchorText: "line1", kind: "question", audience: "author", text: "far away" })
  const files = new Map(loaded.files.map((file) => [file.path, file]))

  const calls: string[][] = []
  let payload: { commit_id: string; event: string; body: string; comments: { line: number; body: string }[] } | undefined
  const gh = (args: string[]) => {
    calls.push(args)
    const input = args.indexOf("--input")
    if (input >= 0) {
      payload = JSON.parse(readFileSync(args[input + 1]!, "utf-8"))
      return { stdout: JSON.stringify({ id: 99, html_url: "https://x/pull/3#review-99" }) }
    }
    return { stdout: JSON.stringify([[{ id: 555, body: payload!.comments[0]!.body }]]) }
  }
  const pr = { number: 3, url: "https://x/pull/3", baseRefName: "main", headSha: source.remote.headSha }
  const result = await postReview(fakeGh(gh), { pr, headSha: source.remote.headSha, baseRef: "origin/main", threads: [inline, far], files })

  assert.deepEqual({ inline: result.inline, downgraded: result.downgraded }, { inline: 1, downgraded: 1 })
  assert.equal(payload!.event, "COMMENT")
  assert.equal(payload!.commit_id, source.remote.headSha)
  assert.equal(payload!.comments[0]!.line, 10)
  assert.match(payload!.body, /far away/)
  assert.equal(inline.github?.commentId, 555)
  assert.equal(far.github, undefined)
  assert.equal(inline.status, "asking")
  assert.equal(far.status, "asking")
  assert.match(calls[0]!.join(" "), /pulls\/3\/reviews/)

  await assert.rejects(
    postReview(fakeGh(gh), { pr: { ...pr, headSha: "deadbeef" }, headSha: source.remote.headSha, baseRef: "x", threads: [inline], files }),
    /reopen the review/,
  )
})

test("author replies are pulled onto the thread once", async () => {
  const { user } = fixture()
  const loaded = await loadReviewFrom(await resolveRemoteReview(execIn(user, noPr), { ref: "origin/feature" }))
  const thread = addThread(loaded.state, { path: "a.txt", line: 10, side: "new", anchorText: "TEN", kind: "question", audience: "author", text: "why TEN?" })
  thread.github = { commentId: 555 }
  thread.status = "asking"
  const comments = [
    { id: 555, body: "why TEN?\n\n<!-- nit:x -->", created_at: "2026-01-01T00:00:00Z" },
    { id: 556, body: "because", in_reply_to_id: 555, created_at: "2026-01-02T00:00:00Z", user: { login: "bob" } },
  ]
  const exec = fakeGh(() => ({ stdout: JSON.stringify([comments]) }))
  const pr = { number: 3, url: "u", baseRefName: "main", headSha: "x" }

  assert.equal(await pullReplies(exec, pr, [thread]), 1)
  assert.equal(thread.status, "answered")
  assert.deepEqual(thread.messages.at(-1), { role: "author", text: "@bob: because", ts: Date.parse("2026-01-02T00:00:00Z"), githubId: 556 })
  assert.equal(await pullReplies(exec, pr, [thread]), 0)
})

test("prompts: the AI is told the checkout is read-only, and the author export quotes the diff", async () => {
  const { user } = fixture()
  const loaded = await loadReviewFrom(await resolveRemoteReview(execIn(user, noPr), { ref: "origin/feature" }))
  const remote = loaded.state.remote!
  const templates = remoteTemplates({ remote, baseRef: "origin/main", worktree: "/wt" })
  assert.match(templates.header!, /`\/wt`/)
  assert.match(templates.footer!, /Do not edit any files/)

  const thread = addThread(loaded.state, { path: "a.txt", line: 10, side: "new", anchorText: "TEN", kind: "question", audience: "author", text: "why TEN?" })
  const markdown = authorMarkdown({ remote, baseRef: "origin/main", threads: [thread], files: new Map(loaded.files.map((file) => [file.path, file])) })
  assert.match(markdown, /### `a.txt:10`/)
  assert.match(markdown, /\+ +10 ┃ TEN/)
  assert.match(markdown, /why TEN\?/)
})
