import { ImageRenderable, InputRenderable, VideoRenderable } from "@opentui/core"
import type { SessionMessageAssistant, SessionMessageInfo } from "@opencode/client"
import { expect, test } from "bun:test"
import { collectSessionMedia, mediaName, viewerMedia } from "../src/component/media/model"
import type { Config } from "../src/config"
import { createAppFixture } from "./fixture/app"
import { directory, json } from "./fixture/tui-client"
import { takeDraft } from "../src/component/prompt/draft-stash"
import type { PromptInfo } from "../src/prompt/history"
import { copyPlugin } from "./fixture/fixture"
import { waitForHighlightedFrame } from "./fixture/frame"
import { descendants, imageFixture, showsHeader, videoFixture } from "./fixture/media"

const hash = "e".repeat(64)
const location = { directory, project: { id: "proj_test", directory, canonical: directory } }
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
)
const pngURI = `data:image/png;base64,${png.toString("base64")}`
const session = {
  id: "ses_media_refs",
  title: "Media refs",
  projectID: "proj_test",
  location: { directory },
  agent: "build",
  model: { providerID: "fixture", id: "fixture" },
  cost: 0,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  time: { created: 0, updated: 0 },
}
const messages = [
  {
    type: "assistant",
    id: "msg_reply",
    agent: "build",
    model: { providerID: "fixture", id: "fixture" },
    finish: "stop",
    time: { created: 2, completed: 3 },
    content: [{ type: "text", text: "Looked at it" }],
  },
  {
    type: "user",
    id: "msg_shot",
    text: "What is in [Image 1]",
    files: [
      {
        uri: `media:${hash}`,
        mime: "image/png",
        source: { type: "inline" },
        name: "shot.png",
        mention: { start: 11, end: 20, text: "[Image 1]" },
      },
    ],
    time: { created: 1 },
  },
]
// What forking from msg_shot opens: its own transcript, with a different prompt to undo.
const forked = { ...session, id: "ses_forked", title: "Forked" }
const forkedMessages = [
  { ...messages[0], id: "msg_forked_reply" },
  { ...messages[1], id: "msg_forked_ask", text: "Forked ask [Image 1]" },
]
const queuedShot = {
  id: "msg_queued",
  sessionID: session.id,
  type: "user",
  delivery: "queue",
  payload: messages[1],
  time: { created: 4 },
}

// The requests a rewind makes, logged with their status.
const MEDIA = `GET /api/experimental/media/${hash}`
const REVERT = `POST /api/session/${session.id}/revert/stage`
const CANCEL = `DELETE /api/session/${session.id}/inbox/msg_queued`
const FORK = `POST /api/session/${session.id}/fork`
const FORKED_REVERT = `POST /api/session/${forked.id}/revert/stage`

type Respond = (request: Request) => Response | Promise<Response>
const image = () => new Response(png, { headers: { "content-type": "image/png" } })
// What the server answers once a blob is swept, and a failure where the blob may still exist.
const gone: Respond = () =>
  json({ _tag: "FileNotFoundError", path: `/api/experimental/media/${hash}`, message: "gone" }, { status: 404 })
const unavailable: Respond = () => new Response("unavailable", { status: 503 })

/** Opens the session against a fake server. `calls` logs media reads and rewinds as `<request> <status>`. */
async function openSession(server: {
  inbox?: unknown[]
  messages?: unknown[]
  plugins?: string[]
  respond?: Record<string, Respond>
  config?: Config.Info
  height?: number
  revert?: { messageID: string }
}) {
  // Drafts are stashed per tab for the whole process, so an earlier test or test file would prefill a composer. A home
  // draft would also turn the slash command typed there by `leaveAndReturn` into more text.
  for (const id of [undefined, session.id, forked.id]) takeDraft(id)
  const calls: string[] = []
  const capabilities = new Map<string, string | null>()
  const logged: Partial<Record<string, Respond>> = {
    [MEDIA]: image,
    [REVERT]: () => json({ data: session }),
    [CANCEL]: () => new Response(null, { status: 204 }),
    [FORK]: () => json({ data: forked }),
    [FORKED_REVERT]: () => json({ data: forked }),
    ...server.respond,
  }
  const setup = await createAppFixture({
    width: 100,
    height: server.height ?? 30,
    config: { animations: false, tabs: { enabled: false }, plugins: server.plugins, ...server.config },
    args: { sessionID: session.id },
    fetch: async (url, request) => {
      const key = `${request.method} ${url.pathname}`
      const [, id, rest] = /^\/api\/(?:experimental\/)?session\/([^/]+)(.*)$/.exec(url.pathname) ?? []
      const info = [{ ...session, revert: server.revert }, forked].find((item) => item.id === id)
      if (rest === "/message") {
        capabilities.set(url.pathname, request.headers.get("x-opencode-capabilities"))
        return json({
          data: id === session.id ? (server.messages ?? messages) : id === forked.id ? forkedMessages : [],
          cursor: {},
        })
      }
      if (url.pathname === "/api/session") return json({ data: [{ ...session, revert: server.revert }], cursor: {} })
      // Sending a prompt needs an agent and a model.
      if (url.pathname === "/api/agent")
        return json({ location, data: [{ id: "build", mode: "primary", hidden: false, permissions: [] }] })
      if (url.pathname === "/api/provider") return json({ location, data: [{ id: "fixture", name: "Fixture" }] })
      if (url.pathname === "/api/model")
        return json({ location, data: [{ id: "fixture", providerID: "fixture", name: "Fixture", variants: [] }] })
      if (info && (rest === "" || rest === "/interrupt")) return json({ data: info })
      if (info && rest === "/inbox") return json({ data: id === session.id ? (server.inbox ?? []) : [] })
      if (info && rest === "/permission") return json({ data: [] })
      // Showing tool files again reads back the ones the store dropped while they were hidden.
      const read = (server.messages as SessionMessageInfo[] | undefined)?.find((item) => rest === `/message/${item.id}`)
      if (read) return json({ data: read })
      if (info && rest === "/wait") return new Response(null, { status: 204 })
      const respond = logged[key]
      if (!respond) return undefined
      // Logged on arrival, so a test can act while a read is still waiting; the status is added once it answers.
      calls.push(key)
      const response = await respond(request)
      calls[calls.lastIndexOf(key)] = `${key} ${response.status}`
      return response
    },
  })
  await waitForHighlightedFrame(setup, (frame) => frame.includes("Looked at it"))
  return Object.assign(setup, { calls, capabilities })
}

type App = Awaited<ReturnType<typeof openSession>>

// Media tiles, in reading order.
const tiles = (app: App) =>
  descendants(app.renderer.root)
    .filter((node) => node instanceof VideoRenderable || node instanceof ImageRenderable)
    .toSorted((a, b) => a.y - b.y || a.x - b.x)

// Tiles open and pastes resolve off the frame clock, so look after each frame until they have.
async function until(app: App, condition: () => boolean) {
  while (!condition()) await new Promise((resolve) => app.renderer.once("frame", resolve))
}

// Settings join the palette's commands once its search applies.
async function palette(app: App, command: string) {
  app.mockInput.pressKey("p", { ctrl: true })
  await app.waitFor(() => app.renderer.currentFocusedRenderable instanceof InputRenderable)
  await app.mockInput.typeText(command)
  return app.waitForFrame((frame) => frame.includes(command) && frame.includes("Settings ·"))
}

async function undoQueued(app: App) {
  app.mockInput.pressKey("x", { ctrl: true })
  app.mockInput.pressKey("q")
  await app.waitForFrame((frame) => frame.includes("Queued prompts"))
  app.mockInput.pressKey("u", { ctrl: true })
  await app.waitForFrame(() => true)
}

// Picks one of a message's actions from /timeline.
async function messageAction(app: App, action: string) {
  await app.mockInput.typeText("/timeline")
  app.mockInput.pressEnter()
  await app.waitForFrame((frame) => frame.includes("Jump to message") || frame.includes("Timeline"))
  app.mockInput.pressEnter()
  await app.waitForFrame((frame) => frame.includes(action))
  await app.mockInput.typeText(action)
  app.mockInput.pressEnter()
}

// Waits for `done`, then gives anything that shouldn't follow, such as a rewind after a failed read or a composer
// change, time to show before reading the frame.
async function settled(app: App, done: (frame: string) => boolean) {
  await app.waitForFrame(done)
  await Bun.sleep(50)
  return app.waitForFrame(() => true)
}

// Lore owns history. A queued prompt can still be cancelled through the inbox.
test("reads transcripts with media refs", async () => {
  await using app = await openSession({})
  expect([...app.capabilities.values()]).toEqual(["experimental-media-uri"])
  // Image previews are off by default, so showing the transcript reads no media.
  expect(app.calls).toEqual([])
}, 20000)

// Starts an undo, leaves the session while its media read waits, then lets the read finish.
async function undoAfterLeaving(input: { inbox: unknown[]; undo: (app: App) => Promise<void> }) {
  const media = Promise.withResolvers<void>()
  await using app = await openSession({ inbox: input.inbox, respond: { [MEDIA]: () => media.promise.then(image) } })
  await input.undo(app)
  await app.waitForFrame(() => app.calls.length > 0)
  await app.mockInput.typeText("/new")
  app.mockInput.pressEnter()
  await app.waitForFrame((frame) => !frame.includes("Looked at it"))
  media.resolve()
  // The rewind's request is logged on arrival, but the draft is written only once its response is back.
  let draft: PromptInfo | undefined
  await app.waitForFrame(() => (draft ??= takeDraft(session.id)?.prompt) !== undefined)
  return { calls: app.calls, draft }
}

test("undoing a queued prompt after its session closed cancels it in that session and keeps it as a draft", async () => {
  const { calls, draft } = await undoAfterLeaving({
    inbox: [queuedShot],
    undo: async (app) => {
      await undoQueued(app)
      app.mockInput.pressEscape()
    },
  })

  expect(calls).toEqual([`${MEDIA} 200`, `${CANCEL} 204`])
  expect(draft?.text).toBe("What is in [Image 1]")
  expect(draft?.files?.map((file) => file.uri)).toEqual([pngURI])
}, 20000)

// Undoes a prompt whose image read fails, until `done` shows the outcome. The composer is read from the draft it leaves
// when the app closes.
async function undoWithFailedRead(media: Respond, done: (frame: string, app: App) => boolean) {
  const result = await (async () => {
    await using app = await openSession({ inbox: [queuedShot], respond: { [MEDIA]: media } })
    await undoQueued(app)
    const frame = await settled(app, (frame) => app.calls.length > 0 && done(frame, app))
    return { calls: app.calls, frame }
  })()
  return { ...result, draft: takeDraft(session.id)?.prompt }
}

test("undoing a queued prompt goes ahead without an image the server no longer has", async () => {
  // The warning shows before the cancel; the prompt reaches the composer once it's done.
  const { calls, frame, draft } = await undoWithFailedRead(
    gone,
    (frame, app) =>
      frame.includes("no longer stored") && !!app.renderer.currentFocusedEditor?.plainText.includes("What is in"),
  )

  expect(calls).toEqual([`${MEDIA} 404`, `${CANCEL} 204`])
  expect(draft?.text).toBe("What is in [Image 1]")
  expect(draft?.files).toEqual([])
  expect(frame).toContain("no longer stored")
}, 20000)

test("undoing a queued prompt keeps the message when an image read fails for another reason", async () => {
  const { calls, draft } = await undoWithFailedRead(unavailable, (frame) => /unavailable|503/i.test(frame))

  expect(calls).toEqual([`${MEDIA} 503`])
  expect(draft).toBeUndefined()
}, 20000)

test("forking from a prompt whose image is gone does not fork", async () => {
  await using app = await openSession({ respond: { [MEDIA]: gone } })
  await messageAction(app, "Fork")
  await settled(app, () => app.calls.includes(`${MEDIA} 404`))

  expect(app.calls).toEqual([`${MEDIA} 404`])
}, 20000)

test("plugins read messages with inline bytes while the transcript reads media refs", async () => {
  await using plugin = await copyPlugin("client-reads")
  await using app = await openSession({ plugins: [plugin.directory] })
  await app.waitForFrame(() => app.capabilities.size === 2)

  expect(Object.fromEntries(app.capabilities)).toEqual({
    [`/api/session/${session.id}/message`]: "experimental-media-uri",
    "/api/session/ses_plugin_probe/message": null,
  })
}, 20000)

async function leaveAndReturn(app: App) {
  // A leader key, since text in the composer would turn a slash command into more text.
  app.mockInput.pressKey("x", { ctrl: true })
  app.mockInput.pressKey("n")
  await app.waitForFrame((frame) => !frame.includes("Looked at it"))
  await app.mockInput.typeText("/sessions")
  app.mockInput.pressEnter()
  await app.waitForFrame((frame) => frame.includes("Sessions") && frame.includes("Media refs"))
  app.mockInput.pressEnter()
  await waitForHighlightedFrame(app, (frame) => frame.includes("Looked at it"))
}

test("a queued-prompt undo that finishes after leaving and returning joins what was typed since", async () => {
  const media = Promise.withResolvers<void>()
  const result = await (async () => {
    await using app = await openSession({
      inbox: [queuedShot],
      respond: { [MEDIA]: () => media.promise.then(image) },
    })
    await undoQueued(app)
    app.mockInput.pressEscape()
    await app.waitForFrame(() => app.calls.length > 0)
    await leaveAndReturn(app)
    await app.mockInput.typeText("typed note")
    media.resolve()
    // The rewind finishes by appending the prompt to the live composer, after what was typed.
    await app.waitForFrame(() => !!app.renderer.currentFocusedEditor?.plainText.includes("What is in"))
    await leaveAndReturn(app)
    return { calls: app.calls, frame: await app.waitForFrame((frame) => frame.includes("typed note")) }
  })()
  const draft = takeDraft(session.id)?.prompt

  expect(result.calls).toEqual([`${MEDIA} 200`, `${CANCEL} 204`])
  expect(result.frame).toContain("typed note")
  expect(draft?.text).toBe("typed note\n\nWhat is in [Image 1]")
  expect(draft?.files?.map((file) => file.uri)).toEqual([pngURI])
}, 30000)

const videoBase64 = Buffer.from(await Bun.file(videoFixture).arrayBuffer()).toString("base64")
const imageBase64 = Buffer.from(await Bun.file(imageFixture).arrayBuffer()).toString("base64")
const time = { created: 2, completed: 3 }
const text = (text: string) => ({ type: "text" as const, text })
// At 100 columns the first three fit before "+3 more".
const shots = [imageBase64, videoBase64, imageBase64, videoBase64, imageBase64, videoBase64].map((data, index) => {
  const mime = data === videoBase64 ? "video/mp4" : "image/png"
  return { type: "file" as const, uri: `data:${mime};base64,${data}`, mime, name: `shot-${index}` }
})
const screenshots: SessionMessageAssistant["content"][number] = {
  type: "tool",
  id: "call_shots",
  name: "screenshot",
  time,
  state: { status: "completed", input: {}, content: [text("captured"), ...shots] },
}
const [reply, shot] = messages as SessionMessageInfo[]
// Newest first. The revert hides the newest prompt and its image. The reply names a video in its second text part.
const media: SessionMessageInfo[] = [
  {
    ...shot!,
    id: "msg_undone",
    files: [{ data: "AAAA", mime: "image/png", source: { type: "inline" } }],
  } as SessionMessageInfo,
  {
    type: "synthetic",
    id: "msg_generated",
    time,
    description: "Image generation",
    text: `Image request finished. Saved image: ${directory}/generated/image.png (provider/model).`,
    metadata: { source: "experimental_image_generate", state: "completed", path: `${directory}/generated/image` },
  },
  { ...reply!, content: [text("Looked at it"), text("Rendered `out/demo.mp4`."), screenshots] } as SessionMessageInfo,
  shot!,
]

test("with rich media, each tile opens the viewer at its file in the session's media", async () => {
  await using app = await openSession({
    config: { experimental: { rich_media: true }, session: { image_preview: false } },
    height: 80,
    revert: { messageID: "msg_undone" },
    messages: media,
    respond: {
      "GET /api/fs/read/generated/image.png": () => new Response(Bun.file(imageFixture)),
      "GET /api/fs/read/out/demo.mp4": () => new Response(Bun.file(videoFixture)),
      "GET /api/fs/list": () => json({ location, data: [{ path: "out/demo.mp4", type: "file" }] }),
    },
  })
  expect(tiles(app)).toEqual([])

  await palette(app, "Transcript images")
  app.mockInput.pressEnter()
  await app.waitForFrame((frame) => /Transcript images +off /.test(frame))
  app.mockInput.pressArrow("right")
  await until(app, () => tiles(app).length === 6)
  app.mockInput.pressEscape()
  await app.waitForFrame((frame) => !frame.includes("Transcript images"))
  const gallery = collectSessionMedia(media.slice(1).toReversed(), { directory }, { exists: () => true }, false)
  // "+3 more" stands in for the tool's last three files, after its text.
  const shown = gallery.filter((item) => !/:tool:call_shots:[4-6]$/.test(item.id))
  for (const [index, tile] of tiles(app).entries()) {
    const view = viewerMedia(gallery, shown[index])
    await app.mockMouse.click(tile.x + 1, tile.y + 1)
    await app.waitForFrame((frame) =>
      showsHeader(frame, mediaName(view.items[view.index]!), `${view.index + 1} of ${view.items.length}`),
    )
    // Escape closes the viewer, which covers the transcript. A named video sits under the text naming it.
    app.mockInput.pressEscape()
    const lines = (await app.waitForFrame((frame) => frame.includes("Rendered"))).split("\n")
    if (shown[index]!.id.includes(":text:"))
      expect(tile.y).toBeGreaterThan(lines.findIndex((line) => line.includes("Rendered")))
  }
  app.mockInput.pressKey("x", { ctrl: true })
  app.mockInput.pressKey("i")
  await app.waitForFrame((frame) => showsHeader(frame, "image.png", "5 of 5"))
})

test("without rich media, the palette offers no View media, and a pasted video's path stays text", async () => {
  await using app = await openSession({ config: { session: { image_preview: true } } })
  expect((await palette(app, "View media")).match(/View media/g)).toEqual(["View media"])
  app.mockInput.pressEscape()
  app.mockInput.pasteBracketedText(videoFixture)
  const composer = () => app.renderer.currentFocusedEditor?.plainText ?? ""
  await until(app, () => composer().includes(videoFixture))
  expect(composer()).not.toContain("[Video")
})
