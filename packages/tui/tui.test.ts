import assert from "node:assert/strict"
import { test } from "node:test"
import type { TUI, TuiMouseEvent } from "@earendil-works/pi-tui"
import { fileDiffHash, parseUnifiedDiff } from "../core/diff.ts"
import { addThread, createState } from "../core/threads.ts"
import { actionFor, matchesBinding, resolveKeys } from "./keys.ts"
import { buildRows, nextHunk, nextSelectable } from "./rows.ts"
import { ReviewComponent } from "./review-component.ts"
import { loadTheme, parseBase16 } from "./theme.ts"

test("key overrides replace defaults; unknown actions are rejected", () => {
  const keys = resolveKeys({ send: "ctrl+s" })
  assert.deepEqual(keys.send, ["ctrl+s"])
  assert.equal(actionFor(keys, "j"), "down")
  assert.equal(matchesBinding("G", "G"), true)
  assert.equal(matchesBinding("g", "G"), false)
  assert.throws(() => resolveKeys({ nope: "x" }), /unknown key action "nope"/)
})

test("base16 schemes parse, incomplete ones are rejected", () => {
  const scheme = Array.from({ length: 16 }, (_, index) => `base0${index.toString(16).toUpperCase()}: "#00000${index.toString(16)}"`).join("\n")
  assert.equal(parseBase16(scheme)["D"], "00000d")
  assert.throws(() => parseBase16("base00: '#000000'"), /not a base16 scheme/)
})

test("rows interleave threads under their line and skip viewed files", () => {
  const file = parseUnifiedDiff("@@ -1,2 +1,2 @@\n-a\n+A\n b\n", "f")
  const state = createState("/repo", "main", "HEAD")
  addThread(state, { path: "f", line: 1, side: "new", anchorText: "A", kind: "fix", text: "hm" })

  const rows = buildRows([file], state, { split: false })
  assert.deepEqual(rows.map((row) => row.kind), ["file", "hunk", "line", "line", "thread", "line", "spacer"])
  assert.equal(nextSelectable(rows, 0, 1), 2)
  assert.equal(nextHunk(rows, 4, -1), 2)

  const split = buildRows([file], state, { split: true })
  assert.deepEqual(split.map((row) => row.kind), ["file", "hunk", "pair", "thread", "pair", "spacer"])

  state.viewed = { f: fileDiffHash(file) }
  assert.deepEqual(buildRows([file], state, { split: false }).map((row) => row.kind), ["file", "spacer"])
  state.viewed = { f: "stale" }
  const [header] = buildRows([file], state, { split: false })
  assert.equal(header?.kind === "file" && header.view, "changed")
})

test("mouse wheel scrolls the viewport and drags the cursor along", () => {
  const body = Array.from({ length: 60 }, (_, index) => `+line${index}`).join("\n")
  const file = parseUnifiedDiff(`@@ -0,0 +1,60 @@\n${body}\n`, "f")
  const tui = { terminal: { rows: 20 }, requestRender: () => {} } as unknown as TUI
  const component = new ReviewComponent({
    tui,
    theme: loadTheme(undefined),
    files: [file],
    state: createState("/repo", "main", "HEAD"),
    onChange: () => {},
    onSend: () => {},
    onClose: () => {},
    chromeRows: 5,
  })
  const viewport = (lines: string[]) => lines.slice(2, 17).join("\n").replace(/\x1b\[[0-9;]*m/g, "")

  assert.match(viewport(component.render(80)), /▌.*\bf\b/)
  component.handleInput("\x1b[<65;1;1M")
  component.handleInput("\x1b[<65;1;1M")
  const scrolled = viewport(component.render(80))
  assert.doesNotMatch(scrolled, /line0\b/)
  assert.match(scrolled, /▌.*line4\b/)

  component.handleInput("\x1b[<64;1;1M")
  assert.match(viewport(component.render(80)), /line1\b/)

  assert.deepEqual(component.handleMouse({ type: "wheel", wheelDelta: 1 } as TuiMouseEvent), { handled: true, render: false })
  component.handleInput("\x1b[<0;1;1M")
  component.handleInput("\x1b[<0;1;1m")
})

test("in a remote review tab picks the audience, F sends the AI threads and P the author ones", () => {
  const file = parseUnifiedDiff("@@ -1,2 +1,2 @@\n-a\n+A\n b\n", "f")
  const state = createState("/repo", "remote/origin/x", "origin/main")
  state.remote = { ref: "origin/x", headSha: "abcdef123", baseSha: "123456789" }
  const sent: string[][] = []
  const posted: string[][] = []
  const tui = { terminal: { rows: 30 }, requestRender: () => {} } as unknown as TUI
  const component = new ReviewComponent({
    tui,
    theme: loadTheme(undefined),
    files: [file],
    state,
    onChange: () => {},
    onSend: (threads) => sent.push(threads.map((thread) => thread.id)),
    onPost: (threads) => posted.push(threads.map((thread) => thread.id)),
    onClose: () => {},
    chromeRows: 5,
  })
  const text = () => component.render(120).join("\n").replace(/\x1b\[[0-9;]*m/g, "")

  component.handleInput("j")
  component.handleInput("j")
  component.handleInput("c")
  for (const char of "ai q") component.handleInput(char)
  component.handleInput("\r")
  component.handleInput("c")
  component.handleInput("\t")
  for (const char of "author q") component.handleInput(char)
  component.handleInput("\r")

  assert.deepEqual(state.threads.map((thread) => thread.audience), ["ai", "author"])
  assert.match(text(), /ASK AI/)
  assert.match(text(), /ASK AUTHOR/)
  assert.match(text(), /remote origin\/x ← origin\/main @ abcdef1/)

  component.handleInput("F")
  component.handleInput("P")
  assert.deepEqual(sent, [[state.threads[0]!.id]])
  assert.deepEqual(posted, [[state.threads[1]!.id]])
})
