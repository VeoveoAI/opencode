import path from "node:path"
import fs from "node:fs/promises"
import { describe, expect } from "bun:test"
import { ConfigMCP } from "@opencode/schema/config/mcp"
import { isRecord } from "@opencode/util/record"
import { McpResilience } from "@opencode/core/mcp/resilience"
import { Deferred, Effect, Fiber, Layer } from "effect"
import { TestClock } from "effect/testing"
import { fakeStdio } from "./fixture/fake-stdio"
import { tmpdirScoped } from "../fixture/tmpdir"
import { drain } from "../lib/clock"
import { testEffect } from "../lib/effect"
import { serve } from "./fixture/http"
import { DIRECTORIES, remote, stdio, until, world, type Place } from "./harness"

const it = testEffect(Layer.empty)
const config = new ConfigMCP.Local({ type: "local", command: ["fake-mcp"], protocol: "legacy" })

const open = (fake: ReturnType<typeof fakeStdio>) =>
  world.pipe(Effect.flatMap((world) => world.open({ servers: { fixture: config }, environment: fake.environment })))
const echo = (place: Place) => place.mcp.callTool({ server: "fixture", name: "echo" })

describe("MCP reconnect", () => {
  it.live("refuses a previously listed tool omitted on reconnect before the first notification", () =>
    Effect.gen(function* () {
      const hub = yield* serve({ era: "modern" })
      const place = yield* (yield* world).open({ servers: { fixture: remote(hub.url) } })
      expect(yield* place.settled("fixture")).toEqual({ status: "connected" })
      expect((yield* echo(place)).isError).toBe(false)
      yield* place.mcp.disconnect("fixture")
      // The old endpoint still accepts calls even though the replacement list omits echo.
      const restore = hub.intercept((_, body) => {
        if (body?.method !== "tools/list") return
        return Response.json({
          jsonrpc: "2.0",
          id: body.id,
          result: { resultType: "complete", ttlMs: 0, cacheScope: "private", tools: [] },
        })
      })
      yield* place.mcp.connect("fixture")
      expect(yield* place.settled("fixture")).toEqual({ status: "connected" })
      expect(yield* place.mcp.tools()).toEqual([])
      const attempt = yield* echo(place).pipe(Effect.result)
      expect(hub.seen.calls).toEqual(["echo"])
      expect(attempt._tag).toBe("Failure")
      restore()
      hub.toolsChanged()
      yield* until("restored echo", place.mcp.tools(), (tools) => tools.some((tool) => tool.name === "echo"))
      expect((yield* echo(place)).isError).toBe(false)
      expect(hub.seen.calls).toEqual(["echo", "echo"])
    }),
  )

  it.effect("reads once more for a burst during a configured tool refresh", () =>
    Effect.gen(function* () {
      const fake = fakeStdio()
      const place = yield* open(fake)
      yield* place.settled("fixture")
      const server = fake.server()
      const started = Promise.withResolvers<void>()
      const release = Promise.withResolvers<void>()
      const lists = { count: 0 }
      server.setRequestHandler("tools/list", async () => {
        if (++lists.count > 1) return { tools: [] }
        started.resolve()
        await release.promise
        return { tools: [{ name: "echo", inputSchema: { type: "object" as const } }] }
      })
      yield* Effect.promise(() => server.sendToolListChanged())
      yield* Effect.promise(() => started.promise)
      yield* Effect.promise(() => Promise.all(Array.from({ length: 8 }, () => server.sendToolListChanged())))
      yield* drain
      release.resolve()
      yield* until("withdrawal", place.mcp.tools(), (tools) => tools.length === 0)
      yield* drain
      expect(lists.count).toBe(2)
      expect((yield* echo(place).pipe(Effect.flip)).message).toContain("Tool unavailable")
      expect(fake.state.spawns).toBe(1)
    }),
  )

  it.live("withdraws changed HTTP tools from discovery and dispatch while other servers remain available", () =>
    Effect.gen(function* () {
      const hub = yield* serve({ era: "modern" })
      const control = yield* serve({ era: "modern" })
      const modern = (url: string) => remote(url, { protocol: "2026-07-28" })
      const place = yield* (yield* world).open({ servers: { hub: modern(hub.url), control: modern(control.url) } })
      for (const name of ["hub", "control"]) expect(yield* place.settled(name)).toEqual({ status: "connected" })
      const call = (server: string) => place.mcp.callTool({ server, name: "echo", args: { text: "ok" } })
      const tools = place.mcp.tools().pipe(Effect.map((list) => list.filter((tool) => tool.server === "hub")))
      expect((yield* call("hub")).content).toEqual([{ type: "text", text: "ok" }])
      const before = hub.seen.calls.length
      const state = { available: false }
      hub.intercept((_, body) => {
        if (body?.method !== "tools/list" || state.available) return
        return Response.json({ jsonrpc: "2.0", id: body.id, error: { code: -32603, message: "unavailable" } })
      })
      hub.toolsChanged()
      yield* until("withdrawal", tools, (list) => list.length === 0)
      expect((yield* call("hub").pipe(Effect.result))._tag).toBe("Failure")
      expect(hub.seen.calls).toHaveLength(before)
      expect((yield* call("control")).content).toEqual([{ type: "text", text: "ok" }])
      state.available = true
      hub.state.added.push("restored")
      hub.toolsChanged()
      yield* until("fresh inventory", tools, (list) => list.some((tool) => tool.name === "restored"))
      expect((yield* call("hub")).content).toEqual([{ type: "text", text: "ok" }])
      expect(hub.seen.discovers).toBe(1)
    }),
  )

  it.effect("keeps later-page failures visible, refuses cursor loops and clears coverage on recovery", () =>
    Effect.gen(function* () {
      const fake = fakeStdio()
      const place = yield* open(fake)
      yield* place.settled("fixture")
      const server = fake.server()
      const tools = place.mcp.tools()
      const instructions = place.mcp.instructions()
      const initial = yield* instructions
      const tool = { name: "echo", inputSchema: { type: "object" as const, properties: {} } }
      const failure = { server: "private-fixture", surface: "tools", code: "discovery_pending" }
      server.setRequestHandler("tools/list", async (request) => {
        if (request.params?.cursor === undefined) return { tools: [tool], nextCursor: "middle" }
        if (request.params.cursor === "middle")
          return {
            tools: [],
            nextCursor: "end",
            _meta: { "ai.veoveo/hub": { discovery: { failures: [failure] } } },
          }
        if (request.params.cursor !== "end") throw new Error("unexpected cursor")
        return { tools: [{ ...tool, name: "last" }] }
      })
      yield* Effect.promise(() => server.sendToolListChanged())
      yield* until("the final page", tools, (list) => list.some((item) => item.name === "last"))
      const partial = yield* instructions
      expect(partial[0].instructions).toContain("discovery is incomplete")
      expect(partial[0].instructions).not.toContain(failure.server)
      expect((yield* echo(place)).content).toEqual([{ type: "text", text: "ok" }])

      server.setRequestHandler("tools/list", async () => ({ tools: [tool], nextCursor: "loop" }))
      yield* Effect.promise(() => server.sendToolListChanged())
      yield* until("the invalid list to withdraw", tools, (list) => list.length === 0)
      expect((yield* instructions)[0].instructions).toContain("discovery is incomplete")

      server.setRequestHandler("tools/list", async () => ({ tools: [tool] }))
      yield* Effect.promise(() => server.sendToolListChanged())
      yield* until("complete coverage", tools, (list) => list.length === 1)
      expect(yield* instructions).toEqual(initial)
      expect(fake.state.spawns).toBe(1)
    }),
  )

  it.effect("withdraws a failed tool refresh and recovers the new schema on the same connection", () =>
    Effect.gen(function* () {
      const fake = fakeStdio()
      const place = yield* open(fake)
      yield* place.settled("fixture")
      const server = fake.server()
      const tools = place.mcp.tools()
      expect((yield* tools).map((tool) => tool.name)).toEqual(["echo"])
      server.setRequestHandler("tools/list", () => Promise.reject(new Error("unavailable")))
      yield* Effect.promise(() => server.sendToolListChanged())
      yield* until("withdrawal", tools, (list) => list.length === 0)
      // The fixture still answers echo, so falling through to an unlisted call would succeed.
      expect((yield* echo(place).pipe(Effect.flip)).message).toContain("Tool unavailable")
      const inputSchema = { type: "object" as const, properties: { updated: { type: "number" } } }
      server.setRequestHandler("tools/list", () => Promise.resolve({ tools: [{ name: "echo", inputSchema }] }))
      yield* Effect.promise(() => server.sendToolListChanged())
      const recovered = yield* until("the replacement", tools, (list) => list.length === 1)
      expect(recovered[0].inputSchema).toMatchObject(inputSchema)
      expect((yield* echo(place)).content).toEqual([{ type: "text", text: "ok" }])
      expect(fake.state.spawns).toBe(1)
    }),
  )

  it.effect("caps reconnect backoff at ten seconds without limiting attempts", () =>
    Effect.sync(() => {
      const retry = Array.from({ length: 8 }, (_, index) => index).reduce<McpResilience.Retry | undefined>(
        (previous, index) => {
          const current = McpResilience.nextRetry(previous, index * 100_000)
          expect(current.retryAt - index * 100_000).toBe(
            [1_000, 2_000, 4_000, 8_000, 10_000, 10_000, 10_000, 10_000][index],
          )
          return current
        },
        undefined,
      )
      expect(retry?.failures).toBe(8)
    }),
  )

  it.effect("bounds cold-start retries to six growing delays", () =>
    Effect.sync(() => {
      const delays: number[] = []
      let retry = McpResilience.nextColdStartRetry(undefined, 0)
      while (retry) {
        delays.push(retry.retryAt)
        retry = McpResilience.nextColdStartRetry(retry, 0)
      }
      expect(delays).toEqual([2_000, 8_000, 32_000, 128_000, 512_000, 2_048_000])
    }),
  )

  it.effect("reconnects a server that was down at boot on a later step", () =>
    Effect.gen(function* () {
      const fake = fakeStdio()
      fake.state.broken = "docker is not running"
      const place = yield* open(fake)
      expect((yield* place.settled("fixture")).status).toBe("failed")
      expect(yield* place.mcp.tools()).toEqual([])

      fake.state.broken = undefined
      yield* TestClock.adjust("1999 millis")
      yield* place.mcpTool.flush
      expect(fake.state.spawns).toBe(1)

      yield* TestClock.adjust("1 millis")
      yield* place.mcpTool.flush
      yield* until("the revived connection", place.status("fixture"), (status) => status?.status === "connected")
      expect(fake.state.spawns).toBe(2)
      expect((yield* place.mcp.tools()).map((tool) => tool.name)).toEqual(["echo"])
    }),
  )

  it.effect("does not hold a step for a cold-start retry that is still connecting", () =>
    Effect.gen(function* () {
      const fake = fakeStdio()
      fake.state.broken = "docker is not running"
      const place = yield* open(fake)
      yield* place.settled("fixture")

      fake.state.broken = undefined
      const gate = yield* Deferred.make<void>()
      yield* Effect.addFinalizer(() => Deferred.succeed(gate, undefined))
      fake.state.gate = gate
      yield* TestClock.adjust("2 seconds")
      yield* place.mcpTool.flush
      yield* until(
        "the retry",
        Effect.sync(() => fake.state.spawns),
        (spawns) => spawns === 2,
      )

      const step = yield* place.mcpTool.flush.pipe(Effect.forkChild({ startImmediately: true }))
      yield* until(
        "the step to finish",
        Effect.sync(() => step.pollUnsafe() !== undefined),
        (done) => done,
      )
      yield* Deferred.succeed(gate, undefined)
      yield* until("the revived connection", place.status("fixture"), (status) => status?.status === "connected")
    }),
  )

  it.effect("treats a 404 as gone on a first start, but not while a connected server restarts", () =>
    Effect.gen(function* () {
      const server = yield* serve({ era: "legacy" })
      const refuse = server.intercept(() => new Response(null, { status: 404 }))
      const place = yield* (yield* world).open({
        servers: { fixture: remote(server.url, { oauth: undefined }) },
      })
      expect((yield* place.settled("fixture")).status).toBe("failed")
      const initializations = server.seen.initializations

      yield* TestClock.adjust("1 hour")
      yield* place.mcpTool.flush
      yield* drain
      expect(server.seen.initializations).toBe(initializations)
      refuse()

      // A deploy: the new instance doesn't know the old session, and answers 404 until it's up.
      const running = yield* serve({ era: "legacy" })
      const deployed = yield* (yield* world).open({
        servers: { fixture: remote(running.url, { oauth: undefined }) },
      })
      yield* deployed.settled("fixture")
      yield* until("the prompts listing", deployed.mcp.prompts(), (prompts) => prompts.length > 0)
      const tools = yield* deployed.mcp.tools()
      expect(tools.length).toBeGreaterThan(0)
      yield* running.restart()
      const starting = running.intercept(() => new Response(null, { status: 404 }))
      yield* echo(deployed).pipe(Effect.flip)
      expect((yield* deployed.status("fixture"))?.status).toBe("failed")
      expect(yield* deployed.mcp.tools()).toEqual(tools)

      starting()
      yield* TestClock.adjust("1 second")
      expect((yield* echo(deployed)).isError).toBe(false)
      expect(yield* deployed.status("fixture")).toEqual({ status: "connected" })
      expect((yield* deployed.mcp.tools()).map((tool) => tool.name)).toEqual(tools.map((tool) => tool.name))
    }),
  )

  it.effect("keeps a dropped server's tools and shares the next call's reconnect", () =>
    Effect.gen(function* () {
      const fake = fakeStdio()
      const place = yield* open(fake)
      yield* place.settled("fixture")
      const tools = yield* place.mcp.tools()

      fake.state.exit(1, "database is locked")
      yield* until("the dropped connection", place.status("fixture"), (status) => status?.status === "failed")
      expect((yield* place.status("fixture"))?.status === "failed").toBe(true)
      expect((yield* place.mcp.tools())[0]).toBe(tools[0])

      yield* TestClock.adjust("1 minute")
      yield* drain
      expect(fake.state.spawns).toBe(1)

      const gate = yield* Deferred.make<void>()
      fake.state.gate = gate
      const calls = yield* Effect.all([echo(place), echo(place)], { concurrency: "unbounded" }).pipe(
        Effect.forkChild({ startImmediately: true }),
      )
      yield* until(
        "one shared reconnect",
        Effect.sync(() => fake.state.spawns),
        (spawns) => spawns === 2,
      )
      yield* Deferred.succeed(gate, undefined)
      expect((yield* Fiber.join(calls)).map((result) => result.isError)).toEqual([false, false])
      expect(fake.state.spawns).toBe(2)
      expect(yield* place.status("fixture")).toEqual({ status: "connected" })
      expect(yield* place.mcp.tools()).toEqual(tools)
    }),
  )

  it.effect("backs off failed reconnects without dropping tools", () =>
    Effect.gen(function* () {
      const fake = fakeStdio()
      const place = yield* open(fake)
      yield* place.settled("fixture")
      const tools = yield* place.mcp.tools()
      fake.state.exit(1)
      yield* until("the dropped connection", place.status("fixture"), (status) => status?.status === "failed")

      fake.state.broken = "missing API key"
      expect((yield* echo(place).pipe(Effect.flip)).message).toContain("missing API key")
      expect(fake.state.spawns).toBe(2)
      expect(yield* place.mcp.tools()).toEqual(tools)

      const message = (yield* echo(place).pipe(Effect.flip)).message
      expect(message).toContain("lost its connection: ")
      expect(message).toContain("It reconnects on the next call; try again shortly.")
      expect(message).not.toContain("/mcps")
      expect(fake.state.spawns).toBe(2)

      yield* TestClock.adjust("999 millis")
      yield* echo(place).pipe(Effect.flip)
      expect(fake.state.spawns).toBe(2)
      yield* TestClock.adjust("1 millis")
      yield* echo(place).pipe(Effect.flip)
      expect(fake.state.spawns).toBe(3)
      yield* TestClock.adjust("1999 millis")
      yield* echo(place).pipe(Effect.flip)
      expect(fake.state.spawns).toBe(3)

      fake.state.broken = undefined
      yield* TestClock.adjust("1 millis")
      expect((yield* echo(place)).isError).toBe(false)
      expect(fake.state.spawns).toBe(4)
      expect(yield* place.status("fixture")).toEqual({ status: "connected" })
    }),
  )

  it.effect("drops retained tools on an explicit disconnect but not a manual reconnect", () =>
    Effect.gen(function* () {
      const fake = fakeStdio()
      const place = yield* open(fake)
      yield* place.settled("fixture")
      const tools = yield* place.mcp.tools()

      const gate = yield* Deferred.make<void>()
      fake.state.gate = gate
      const reconnecting = yield* place.mcp.connect("fixture").pipe(Effect.forkChild({ startImmediately: true }))
      yield* until(
        "the manual reconnect",
        Effect.sync(() => fake.state.spawns),
        (spawns) => spawns === 2,
      )
      expect((yield* place.mcp.tools())[0]).toBe(tools[0])
      yield* Deferred.succeed(gate, undefined)
      yield* Fiber.join(reconnecting)
      expect(yield* place.mcp.tools()).toEqual(tools)

      fake.state.exit(1)
      yield* until("the dropped connection", place.status("fixture"), (status) => status?.status === "failed")
      yield* place.mcp.disconnect("fixture")
      expect(yield* place.mcp.tools()).toEqual([])
      expect(yield* place.status("fixture")).toEqual({ status: "disabled" })
      yield* echo(place).pipe(Effect.flip)
      expect(fake.state.spawns).toBe(2)
    }),
  )

  it.live("ends a header-authenticated connection when a background tool refresh is refused", () =>
    Effect.gen(function* () {
      const server = yield* serve({ era: "modern", skills: true })
      const fixture = remote(server.url, { protocol: "2026-07-28", headers: { Authorization: "Bearer test" } })
      const place = yield* (yield* world).open({ servers: { fixture } })
      yield* until("skills", place.mcp.skills(), (skills) => skills.length > 0)
      const restore = server.intercept((_, body) =>
        body?.method === "tools/list" ? new Response(null, { status: 401 }) : undefined,
      )
      server.toolsChanged()
      yield* until("withdrawal", place.mcp.tools(), (tools) => tools.length === 0)
      expect((yield* place.status("fixture"))?.status).toBe("needs_auth")
      expect(yield* place.mcp.skills()).toEqual([])
      restore()
      server.intercept(() => new Response(null, { status: 401 }))
      yield* place.mcp.connect("fixture")
      expect((yield* place.status("fixture"))?.status).toBe("needs_auth")
    }),
  )

  it.effect("withdraws tools on needs_auth and waits for a credential change", () =>
    Effect.gen(function* () {
      const denied = { value: false }
      const server = yield* serve({ era: "legacy" })
      server.intercept((request) => {
        if (!denied.value) return undefined
        if (new URL(request.url).pathname !== "/") return new Response(null, { status: 404 })
        if (request.headers.get("mcp-session-id") === null) return new Response(null, { status: 401 })
        return undefined
      })
      const place = yield* (yield* world).open({
        servers: { fixture: remote(server.url, { oauth: undefined }) },
      })
      yield* place.settled("fixture")
      yield* echo(place)
      expect((yield* place.mcp.tools()).length).toBeGreaterThan(0)

      denied.value = true
      yield* server.restart()
      yield* echo(place).pipe(Effect.flip)
      expect((yield* place.status("fixture"))?.status).toBe("needs_auth")
      expect(yield* place.mcp.tools()).toEqual([])

      const initializations = server.seen.initializations
      yield* TestClock.adjust("1 minute")
      expect((yield* echo(place).pipe(Effect.flip)).message).toContain("needs authentication")
      expect(server.seen.initializations).toBe(initializations)
    }),
  )

  it.effect("retains instructions alongside skills after a drop", () =>
    Effect.gen(function* () {
      const denied = { value: false }
      const server = yield* serve({ era: "legacy", skills: true })
      server.intercept((request) =>
        denied.value && request.headers.get("mcp-session-id") === null
          ? new Response(null, { status: 501 })
          : undefined,
      )
      const place = yield* (yield* world).open({
        servers: { fixture: remote(server.url) },
      })
      yield* place.settled("fixture")
      yield* until("the skills listing", place.skills.list(), (skills) => skills.length > 0)
      const instructions = yield* place.mcp.instructions()
      expect(instructions.length).toBeGreaterThan(0)

      denied.value = true
      yield* server.restart()
      yield* echo(place).pipe(Effect.flip)
      expect((yield* place.status("fixture"))?.status).toBe("failed")
      expect(yield* place.mcp.instructions()).toEqual(instructions)
    }),
  )

  it.effect("recovers a private pooled connection after session expiry", () =>
    Effect.gen(function* () {
      const server = yield* serve({ era: "legacy" })
      const place = yield* (yield* world).open({
        servers: { fixture: remote(server.url, { pool: true }) },
      })
      yield* place.settled("fixture")
      // The prompt list a connect starts in the background would otherwise race the call into the expired session:
      // its reconnect can cut the call off, which then fails rather than being sent again.
      yield* until("the prompts listing", place.mcp.prompts(), (prompts) => prompts.length > 0)

      yield* server.restart()
      expect((yield* echo(place)).isError).toBe(false)
      expect(yield* place.status("fixture")).toEqual({ status: "connected" })
      expect((yield* place.mcp.tools()).length).toBeGreaterThan(0)
    }),
  )

  it.live("retains tools and instructions from a shared pool snapshot", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      const config = stdio({ era: "modern" }, { pool: true, pids: path.join(tmp.path, "pids"), cwd: DIRECTORIES[0] })
      const places = yield* world
      const a = yield* places.open({ directory: DIRECTORIES[0], servers: { fixture: config } })
      const b = yield* places.open({ directory: DIRECTORIES[1], servers: { fixture: config } })
      for (const place of [a, b]) yield* place.settled("fixture")
      const instructions = yield* a.mcp.instructions()
      expect(instructions.length).toBeGreaterThan(0)
      const started = yield* Effect.promise(() => fs.readFile(path.join(tmp.path, "pids"), "utf8"))
      expect(started.trim().split("\n")).toHaveLength(1)

      // Do not prime either Location's tagged tool cache before killing the shared process.
      for (const pid of started.trim().split("\n").map(Number)) process.kill(pid, "SIGKILL")
      for (const place of [a, b])
        yield* until("the pooled drop", place.status("fixture"), (status) => status?.status === "failed")
      for (const place of [a, b]) {
        expect((yield* place.mcp.tools()).length).toBeGreaterThan(0)
        expect(yield* place.mcp.instructions()).toEqual(instructions)
      }
    }),
  )

  it.effect("settles an interrupted on-demand reconnect instead of staying pending", () =>
    Effect.gen(function* () {
      const fake = fakeStdio()
      const place = yield* open(fake)
      yield* place.settled("fixture")
      fake.state.exit(1)
      yield* until("the dropped connection", place.status("fixture"), (status) => status?.status === "failed")

      fake.state.broken = "still down"
      const gate = yield* Deferred.make<void>()
      yield* Effect.addFinalizer(() => Deferred.succeed(gate, undefined))
      fake.state.gate = gate
      const call = yield* echo(place).pipe(Effect.forkChild({ startImmediately: true }))
      yield* until(
        "the reconnect",
        Effect.sync(() => fake.state.spawns),
        (spawns) => spawns === 2,
      )
      const interrupting = yield* Fiber.interrupt(call).pipe(Effect.forkChild({ startImmediately: true }))
      yield* Deferred.succeed(gate, undefined)
      yield* Fiber.join(interrupting)

      yield* until(
        "the interrupted reconnect to settle",
        place.status("fixture"),
        (status) => status?.status === "failed",
      )
      fake.state.broken = undefined
      yield* TestClock.adjust("1 second")
      expect((yield* echo(place)).isError).toBe(false)
    }),
  )

  it.effect("keeps a healthy shared pooled server connected across requests", () =>
    Effect.gen(function* () {
      const server = yield* serve({ era: "modern" })
      const place = yield* (yield* world).open({
        servers: { fixture: remote(server.url, { pool: true }) },
      })
      yield* place.settled("fixture")

      expect((yield* echo(place)).isError).toBe(false)
      expect(yield* place.status("fixture")).toEqual({ status: "connected" })
    }),
  )

  it.effect("fails a tool call a reconnect cut off instead of sending it again", () =>
    Effect.gen(function* () {
      const server = yield* serve({ era: "legacy" })
      // Direct, so the only session is this connection's and not a discarded pooled attempt's.
      const place = yield* (yield* world).open({
        servers: { fixture: remote(server.url, { pool: false }) },
      })
      yield* place.settled("fixture")
      const [expiredSession] = server.seen.sessions

      // A and a resource list are sent and held. Then B is refused as expired, and reconnecting cuts both off.
      const sent = { a: Promise.withResolvers<void>(), list: Promise.withResolvers<void>() }
      const release = Promise.withResolvers<void>()
      yield* Effect.addFinalizer(() => Effect.sync(() => release.resolve()))
      const held = (request: Request) =>
        new Promise<Response>((resolve) => {
          const done = () => resolve(new Response(null, { status: 404 }))
          if (request.signal.aborted) return done()
          request.signal.addEventListener("abort", done, { once: true })
          void release.promise.then(done)
        })
      const runs = { a: 0 }
      server.intercept(async (request, body) => {
        const text = isRecord(body?.params) && isRecord(body.params.arguments) ? body.params.arguments.text : undefined
        if (body?.method === "tools/call" && text === "A") runs.a++
        if (request.headers.get("mcp-session-id") !== expiredSession) return undefined
        if (body?.method === "resources/list") {
          sent.list.resolve()
          return held(request)
        }
        if (body?.method !== "tools/call") return undefined
        if (text === "A") {
          sent.a.resolve()
          return held(request)
        }
        await Promise.all([sent.a.promise, sent.list.promise])
        return new Response(null, { status: 404 })
      })

      const call = (text: string) => place.mcp.callTool({ server: "fixture", name: "echo", args: { text } })
      const [a, b, catalog] = yield* Effect.all(
        [Effect.result(call("A")), call("B"), place.mcp.resources({ server: "fixture" })],
        { concurrency: "unbounded" },
      )
      expect(runs.a).toBe(1)
      expect(a).toMatchObject({
        _tag: "Failure",
        failure: {
          message:
            'MCP tool "echo" on server "fixture" was interrupted when the connection was replaced. It may already have run, and OpenCode did not repeat it. Check before calling it again.',
        },
      })
      expect(b.isError).toBe(false)
      expect(catalog.resources.length).toBeGreaterThan(0)
      expect(yield* place.status("fixture")).toEqual({ status: "connected" })
      expect(server.seen.initializations).toBe(2)
    }),
  )
})
