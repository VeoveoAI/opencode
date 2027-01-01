import { expect, test } from "bun:test"
import { createAppFixture } from "./fixture/app"
import { directory, json } from "./fixture/tui-client"
import { takeDraft } from "../src/component/prompt/draft-stash"
import { waitForHighlightedFrame } from "./fixture/frame"

const session = {
  id: "ses_redo_prompt",
  title: "Redo prompt",
  projectID: "proj_test",
  location: { directory },
  cost: 0,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  time: { created: 0, updated: 0 },
}
const ask = { type: "user", id: "msg_alpha", text: "alpha", time: { created: 1 } }
const reply = {
  type: "assistant",
  id: "msg_reply",
  agent: "build",
  model: { providerID: "fixture", id: "fixture" },
  finish: "stop",
  time: { created: 2, completed: 3 },
  content: [{ type: "text", text: "Answered" }],
}

test("legacy undo and redo shortcuts leave a delivered prompt and the current draft alone", async () => {
  for (const id of [undefined, session.id]) takeDraft(id)
  const mutations: string[] = []
  await using app = await createAppFixture({
    width: 100,
    height: 30,
    config: { animations: false, tabs: { enabled: false } },
    args: { sessionID: session.id },
    fetch: async (url, request) => {
      if (url.pathname === "/api/session") return json({ data: [session], cursor: {} })
      if (url.pathname === "/api/session/active") return json({ data: {} })
      if (url.pathname === `/api/session/${session.id}`) return json({ data: session })
      if (url.pathname === `/api/session/${session.id}/inbox`) return json({ data: [] })
      if (url.pathname === `/api/session/${session.id}/permission`) return json({ data: [] })
      if (url.pathname === `/api/session/${session.id}/message`) return json({ data: [reply, ask], cursor: {} })
      if (request.method !== "GET" && /\/(interrupt|revert|revert\/stage)$/.test(url.pathname))
        mutations.push(url.pathname)
      return undefined
    },
  })
  await waitForHighlightedFrame(app, (frame) => frame.includes(ask.text) && frame.includes("Answered"))
  await app.mockInput.typeText("draft")
  for (const key of ["u", "r"]) {
    app.mockInput.pressKey("x", { ctrl: true })
    app.mockInput.pressKey(key)
    await app.waitForFrame(() => true)
  }
  expect(app.renderer.currentFocusedEditor?.plainText).toBe("draft")
  expect(mutations).toEqual([])
})
