import { expect, test } from "bun:test"
import { InputRenderable } from "@opentui/core"
import { createAppFixture } from "./fixture/app"
import { directory, json } from "./fixture/tui-client"
import { waitForHighlightedFrame } from "./fixture/frame"
import { takeDraft } from "../src/component/prompt/draft-stash"

const base = {
  id: "ses_revert_keep_files",
  title: "Revert keep files",
  projectID: "proj_test",
  location: { directory },
  cost: 0,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  time: { created: 0, updated: 0 },
}
const ask = { type: "user", id: "msg_01", text: "Keep my edits", time: { created: 1 } }
const reply = {
  type: "assistant",
  id: "msg_02",
  agent: "build",
  model: { providerID: "fixture", id: "fixture" },
  finish: "stop",
  time: { created: 2, completed: 3 },
  content: [{ type: "text", text: "Done editing" }],
}
const later = { type: "user", id: "msg_03", text: "Follow up", time: { created: 4 } }

async function open(revert?: Record<string, unknown>) {
  for (const id of [undefined, base.id]) takeDraft(id)
  const session = revert ? { ...base, revert } : base
  const staged: unknown[] = []
  const app = await createAppFixture({
    width: 100,
    height: 30,
    config: { animations: false, tabs: { enabled: false } },
    args: { sessionID: base.id },
    fetch: async (url, request) => {
      if (url.pathname === "/api/session") return json({ data: [session], cursor: {} })
      if (url.pathname === "/api/session/active") return json({ data: {} })
      if (url.pathname === `/api/session/${base.id}`) return json({ data: session })
      if (url.pathname === `/api/session/${base.id}/inbox`) return json({ data: [] })
      if (url.pathname === `/api/session/${base.id}/permission`) return json({ data: [] })
      if (url.pathname === `/api/session/${base.id}/message`)
        return json({ data: revert ? [later, reply, ask] : [reply, ask], cursor: {} })
      if (request.method === "POST" && url.pathname === `/api/session/${base.id}/revert/stage`) {
        const body = await request.json()
        staged.push(body)
        return json({ data: { messageID: ask.id, files: [] } })
      }
      return undefined
    },
  })
  await app.ready
  await waitForHighlightedFrame(app, (frame) => frame.includes(ask.text) && frame.includes("Done editing"))
  const rows = app.captureCharFrame().split("\n")
  const y = rows.findIndex((row) => row.includes(ask.text))
  const x = rows[y]!.indexOf(ask.text) + 2
  await app.mockMouse.click(x, y)
  // DialogSelect focuses its filter on a timer; wait for focus before typing so keys are not dropped.
  const menu = await app.waitForFrame(
    (frame) => frame.includes("Jump to") && app.renderer.currentFocusedRenderable instanceof InputRenderable,
  )
  return { app, menu, staged }
}

for (const pending of [false, true]) {
  test(`message actions preserve copy and fork without offering file or conversation revert (pending: ${pending})`, async () => {
    const { app, menu, staged } = await open(
      pending
        ? {
            messageID: later.id,
            snapshot: "snap_1",
            files: [{ file: "a.ts", status: "modified", additions: 1, deletions: 1, patch: "" }],
          }
        : undefined,
    )
    await using _ = app
    expect(menu).toContain("Copy")
    expect(menu).toContain("Fork")
    expect(menu).not.toContain("Revert (keep files)")
    expect(menu).not.toContain("undo messages")
    expect(menu).not.toContain("file revert pending")
    expect(staged).toEqual([])
  })
}
