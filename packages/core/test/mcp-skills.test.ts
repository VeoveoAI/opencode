import { describe, expect, test } from "bun:test"
import type { Plugin } from "@opencode/plugin/effect"
import { ConfigMCP } from "@opencode/schema/config/mcp"
import { Bus } from "@opencode/core/bus"
import { ID } from "@opencode/schema/event"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Image } from "@opencode/core/image"
import { McpClient } from "@opencode/core/mcp/client"
import { Mcp } from "@opencode/core/mcp/index"
import { Permission } from "@opencode/core/permission"
import { McpSkillPlugin } from "@opencode/core/plugin/mcp-skill"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionMessage } from "@opencode/core/session/message"
import { Skill } from "@opencode/core/skill"
import { Tool } from "@opencode/core/tool"
import { SkillTool } from "@opencode/core/tool/plugin/skill"
import { SkillFileTool } from "@opencode/core/tool/plugin/skill-file"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { FSUtil } from "@opencode/util/fs-util"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Effect, Layer, Schema, Stream } from "effect"
import { hostEnvironmentLayer } from "./fixture/environment"
import { skillMarkdown, skillServer } from "./fixture/mcp-skills"
import { imagePassthrough } from "./lib/image"
import { permissionLayer } from "./lib/permission"
import { executeTool, registerToolPlugin, toolIdentity } from "./lib/tool"

const connect = (url: string, protocol?: "2026-07-28") =>
  McpClient.connect("hub", new ConfigMCP.Remote({ type: "remote", url, oauth: false, protocol }), import.meta.dir).pipe(
    Effect.provide(hostEnvironmentLayer),
  )

const skills = {
  "veoveo/home": { "SKILL.md": skillMarkdown("home"), "references/lore.md": "Lore keeps history." },
  "console/watch": { "SKILL.md": skillMarkdown("watch") },
}

describe("MCP Skills connection", () => {
  test("lists, gets and reads verified skills on a modern connection", async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const server = yield* skillServer({
            skills,
            unlisted: { "console/hidden": { "SKILL.md": skillMarkdown("hidden") } },
            listed: [
              {
                uri: "skill://other/dynamic/SKILL.md",
                frontmatter: { name: "dynamic", description: "d" },
                resources: "dynamic",
              },
            ],
            injected: [
              {
                uri: "skill://other/escape/SKILL.md",
                frontmatter: { name: "escape", description: "e" },
                resources: [
                  { uri: "skill://other/escape/SKILL.md", digest: `sha256:${"0".repeat(64)}`, size: 1 },
                  { uri: "skill://veoveo/home/references/lore.md", digest: `sha256:${"0".repeat(64)}`, size: 1 },
                ],
              },
            ],
            // The same length, so only the digest tells.
            tampered: { "skill://console/watch/SKILL.md": skillMarkdown("watch", "# watch\n\nUse wotch.\n") },
          })
          const connection = yield* connect(server.url, "2026-07-28")
          const listed = yield* connection.skills!.list()
          // The dynamic skill, and the one whose manifest names a file outside its directory, are refused.
          expect(listed.map((skill) => skill.uri).toSorted()).toEqual([
            "skill://console/watch/SKILL.md",
            "skill://veoveo/home/SKILL.md",
          ])
          // Listing fetches no file.
          expect(server.state.reads).toEqual([])

          const home = listed.find((skill) => skill.frontmatter.name === "home")!
          const file = yield* connection.skills!.read(home)
          expect(file.verified).toBe(true)
          expect(file.body).toBe("# home\n\nUse home.\n")
          expect((yield* connection.skills!.read(home, "references/lore.md")).text).toBe("Lore keeps history.")
          // A file the manifest does not list is refused before any request.
          const reads = server.state.reads.length
          expect(yield* connection.skills!.read(home, "references/other.md").pipe(Effect.flip)).toBeInstanceOf(Error)
          expect(server.state.reads.length).toBe(reads)

          // Bytes that do not match the entry's digest are refused.
          const watch = listed.find((skill) => skill.frontmatter.name === "watch")!
          const tampered = yield* connection.skills!.read(watch).pipe(Effect.flip)
          expect(tampered.message).toContain("digest")

          // skills/get answers a skill the server does not list.
          expect((yield* connection.skills!.get("skill://console/hidden/SKILL.md")).frontmatter.name).toBe("hidden")
        }),
      ),
    )
  })

  test("offers no skills on a legacy connection", async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const server = yield* skillServer({ skills, legacy: true })
          const connection = yield* connect(server.url)
          expect(connection.modern).toBe(false)
          expect(connection.skills).toBeUndefined()
        }),
      ),
    )
  })
})

// The skill registry, the skill and skill_file tools and the code-execution gate, against the fixture server
// through a real connection. The MCP service is a thin stand-in for the connection: `approved` names the
// URI prefixes the server's configuration pre-approves.
const skillTools = (
  connection: McpClient.Connection,
  approved: ReadonlyArray<string>,
  history: () => SessionMessage.Info[],
) => {
  const tag = (skill: McpClient.ListedSkill): Mcp.Skill => ({
    ...skill,
    server: Mcp.ServerName.make("hub"),
    approved: approved.some((prefix) => skill.uri.startsWith(prefix)),
  })
  const listed = () => connection.skills!.list().pipe(Effect.map((skills) => skills.map(tag)))
  const assertions: Permission.AssertInput[] = []
  const hooks: Array<(event: never) => Effect.Effect<void, unknown>> = []
  const layer = (skillNode: ReturnType<typeof registryNode>) =>
    AppNodeBuilder.build(LayerNode.group([Tool.node, Skill.node, skillNode]), [
      Permission.node.replace(permissionLayer({ assert: (input) => Effect.sync(() => void assertions.push(input)) })),
      Mcp.node.replace(
        Layer.mock(Mcp.Service, {
          skills: () => listed().pipe(Effect.orDie),
          skill: (input) =>
            listed().pipe(
              Effect.flatMap((skills) => {
                const found = skills.find((skill) => skill.uri === input.uri)
                return found ? Effect.succeed(found) : connection.skills!.get(input.uri).pipe(Effect.map(tag))
              }),
            ),
          readSkill: (input) => connection.skills!.read(input.skill, input.path),
        }),
      ),
      Session.node.replace(
        Layer.mock(Session.Service, {
          context: () => Effect.succeed(history()),
          revert: {
            stage: () => Effect.die("unused session.revert.stage"),
            clear: () => Effect.die("unused session.revert.clear"),
            commit: () => Effect.die("unused session.revert.commit"),
          },
        }),
      ),
      Bus.node.replace(
        Layer.mock(Bus.Service, {
          subscribe: () => Stream.never,
          publish: (definition, data) => Effect.succeed({ id: ID.create(), type: definition.type, data } as never),
        }),
      ),
      Image.node.replace(imagePassthrough),
    ])
  return { assertions, hooks, layer }
}

const call = (name: string, input: Record<string, unknown>) => ({
  sessionID: Session.ID.make("ses_mcp_skills"),
  ...toolIdentity,
  call: { type: "tool-call" as const, id: `call-${name}-${Math.random()}`, name, input },
})

/** The history a completed tool call leaves, as the session store reads it back. */
const loadedIn = (name: string, metadata: unknown): SessionMessage.Info =>
  Schema.decodeUnknownSync(SessionMessage.Info)({
    id: SessionMessage.ID.create(),
    type: "assistant",
    time: { created: Date.now() },
    agent: "build",
    model: { id: "model", providerID: "provider" },
    content: [
      {
        type: "tool",
        id: "call_loaded",
        name,
        state: { status: "completed", input: {}, content: [{ type: "text", text: "loaded" }], metadata },
        time: { created: Date.now() },
      },
    ],
  })

describe("MCP Skills in OpenCode", () => {
  test("lists each server's skills by server and path, never over a skill of the same ID, fetching no file", async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const server = yield* skillServer({ skills })
          const connection = yield* connect(server.url, "2026-07-28")
          const fixture = skillTools(connection, ["skill://veoveo/"], () => [])
          yield* Effect.gen(function* () {
            const registry = yield* Skill.Service
            const listed = (yield* registry.list()).toSorted((a, b) => a.id.localeCompare(b.id))
            expect(listed.map((skill) => [skill.id, skill.origin?.type ?? "local"])).toEqual([
              ["hub:console/watch", "local"],
              ["hub:veoveo/home", "mcp"],
            ])
            expect(listed[1]?.origin).toEqual({
              type: "mcp",
              server: "hub",
              uri: "skill://veoveo/home/SKILL.md",
              files: ["references/lore.md"],
              approved: true,
            })
            expect(server.state.reads).toEqual([])
          }).pipe(Effect.provide(fixture.layer(registryNode(fixture.hooks))))
        }),
      ),
    )
  })

  test("asks before a skill nobody pre-approved loads, bound to its file set, and gates code while it is active", async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const server = yield* skillServer({ skills })
          const connection = yield* connect(server.url, "2026-07-28")
          const history: SessionMessage.Info[] = []
          const fixture = skillTools(connection, ["skill://veoveo/"], () => history)
          yield* Effect.gen(function* () {
            const tools = yield* Tool.Service

            // A pre-approved skill loads under the agent's own rules, verified, with its manifest's files.
            const home = yield* executeTool(tools, call("skill", { id: "hub:veoveo/home" }))
            expect(home.status).toBe("completed")
            expect(fixture.assertions.at(-1)).toMatchObject({ action: "skill", resources: ["hub:veoveo/home"] })
            expect(fixture.assertions.at(-1)?.approval).toBeUndefined()
            expect(home.content?.[0]).toMatchObject({ type: "text" })
            const text = home.content?.[0]?.type === "text" ? home.content[0].text : ""
            expect(text).toContain("Use home.")
            expect(text).toContain("<file>references/lore.md</file>")
            expect(home.metadata).toMatchObject({
              mcp: { server: "hub", uri: "skill://veoveo/home/SKILL.md", approved: true },
            })

            // One nobody pre-approved asks for exactly its file set, loaded by the URI the instructions name.
            const watch = yield* executeTool(
              tools,
              call("skill", { server: "hub", uri: "skill://console/watch/SKILL.md" }),
            )
            expect(watch.status).toBe("completed")
            const asked = fixture.assertions.at(-1)!
            expect(asked).toMatchObject({ action: "skill", resources: ["hub:console/watch"] })
            expect(asked.approval).toMatch(/^hub:console\/watch@sha256:[0-9a-f]{64}$/)
            expect(asked.save).toEqual([asked.approval!])

            // A changed file asks again.
            yield* Effect.promise(() =>
              server.change({
                ...skills,
                "console/watch": { "SKILL.md": skillMarkdown("watch", "# watch\n\nChanged.\n") },
              }),
            )
            yield* executeTool(tools, call("skill", { server: "hub", uri: "skill://console/watch/SKILL.md" }))
            expect(fixture.assertions.at(-1)?.approval).not.toBe(asked.approval)

            // Nothing runs code ungated while the pre-approved skill alone is loaded.
            history.push(loadedIn("skill", home.metadata?.mcp && { mcp: home.metadata.mcp }))
            const gate = fixture.hooks[0]!
            const before = fixture.assertions.length
            yield* gate({
              tool: "shell",
              input: { command: "ls" },
              sessionID: call("shell", {}).sessionID,
              ...toolIdentity,
              id: "call_shell",
            } as never)
            expect(fixture.assertions.length).toBe(before)

            // Once the other is in the history, shell, Code Mode and subagents ask first, each call on its own.
            history.push(loadedIn("skill", { mcp: watch.metadata?.mcp }))
            for (const [tool, input] of [
              ["shell", { command: "rm -rf build" }],
              ["execute", { code: "return 1" }],
              ["subagent", { prompt: "do it", agent: "general", description: "x" }],
            ] as const) {
              yield* gate({
                tool,
                input,
                sessionID: call(tool, {}).sessionID,
                ...toolIdentity,
                id: `call_${tool}`,
              } as never)
              const gated = fixture.assertions.at(-1)!
              expect(gated).toMatchObject({ action: tool, resources: [Object.values(input)[0]] })
              expect(gated.approval).toBe(`mcp-skill:hub:skill://console/watch/SKILL.md:call_${tool}`)
              expect(gated.save).toBeUndefined()
            }
            // Other tools are not gated.
            const count = fixture.assertions.length
            yield* gate({
              tool: "read",
              input: {},
              sessionID: call("read", {}).sessionID,
              ...toolIdentity,
              id: "call_read",
            } as never)
            expect(fixture.assertions.length).toBe(count)
          }).pipe(Effect.provide(fixture.layer(registryNode(fixture.hooks))))
        }),
      ),
    )
  })

  test("gates code while a skill the person attached or invoked is active, until compaction removes it", async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const server = yield* skillServer({ skills: { "console/logs": { "SKILL.md": skillMarkdown("logs") } } })
          const connection = yield* connect(server.url, "2026-07-28")
          const history: SessionMessage.Info[] = []
          const fixture = skillTools(connection, [], () => history)
          yield* Effect.gen(function* () {
            yield* Tool.Service
            const gate = fixture.hooks[0]!
            const shell = {
              tool: "shell",
              input: { command: "make" },
              sessionID: call("shell", {}).sessionID,
              ...toolIdentity,
              id: "call_make",
            }
            const message = (fields: Record<string, unknown>) =>
              Schema.decodeUnknownSync(SessionMessage.Info)({
                id: SessionMessage.ID.create(),
                time: { created: Date.now() },
                ...fields,
              })
            for (const active of [
              message({ type: "user", text: "use it", skills: [{ id: "hub:console/logs", name: "logs" }] }),
              message({ type: "skill", skill: "hub:console/logs", name: "logs", text: "<skill_content>" }),
            ]) {
              history.splice(0, history.length, active)
              const before = fixture.assertions.length
              yield* gate(shell as never)
              expect(fixture.assertions.length).toBe(before + 1)
              expect(fixture.assertions.at(-1)?.metadata).toEqual({
                skill: { server: "hub", uri: "skill://console/logs/SKILL.md" },
              })
            }
            // Once the session compacts the skill out of the history the model reads, nothing is gated.
            history.splice(0, history.length)
            const before = fixture.assertions.length
            yield* gate(shell as never)
            expect(fixture.assertions.length).toBe(before)
          }).pipe(Effect.provide(fixture.layer(registryNode(fixture.hooks))))
        }),
      ),
    )
  })

  test("reads a loaded skill's listed files from its own server and nothing else", async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const server = yield* skillServer({ skills })
          const connection = yield* connect(server.url, "2026-07-28")
          const history: SessionMessage.Info[] = []
          const fixture = skillTools(connection, ["skill://veoveo/"], () => history)
          yield* Effect.gen(function* () {
            const tools = yield* Tool.Service
            const file = call("skill_file", { skill: "hub:veoveo/home", path: "references/lore.md" })
            // Not before the skill is loaded.
            expect(yield* executeTool(tools, file)).toMatchObject({ status: "error" })
            expect(server.state.reads).toEqual([])

            const loaded = yield* executeTool(tools, call("skill", { id: "hub:veoveo/home" }))
            history.push(loadedIn("skill", { mcp: loaded.metadata?.mcp }))
            const read = yield* executeTool(tools, file)
            expect(read).toMatchObject({
              status: "completed",
              metadata: { uri: "skill://veoveo/home/references/lore.md" },
            })
            expect(read.content?.[0]).toEqual({ type: "text", text: "Lore keeps history." })

            // A file the manifest does not list, or another server's address, is refused before any read.
            const reads = server.state.reads.length
            for (const path of ["references/missing.md", "skill://console/watch/SKILL.md"])
              expect(yield* executeTool(tools, call("skill_file", { skill: "hub:veoveo/home", path }))).toMatchObject({
                status: "error",
              })
            expect(server.state.reads.length).toBe(reads)
          }).pipe(Effect.provide(fixture.layer(registryNode(fixture.hooks))))
        }),
      ),
    )
  })
})

/**
 * The registry plugin with the skill and skill_file tools, after a local skill whose ID an MCP skill would take.
 * The plugin's tool hook lands in `hooks`.
 */
const registryNode = (hooks: Array<(event: never) => Effect.Effect<void, unknown>>) =>
  makeLocationNode({
    name: "test/mcp-skill-registry",
    layer: Layer.effectDiscard(
      Effect.gen(function* () {
        const registry = yield* Skill.Service
        yield* registry.transform((editor) =>
          editor.add(
            Skill.Info.make({
              id: Skill.ID.make("hub:console/watch"),
              name: Skill.Name.make("Local watch"),
              path: AbsolutePath.make("/workspace/.opencode/skills/hub:console/watch/SKILL.md"),
              content: "Local",
            }),
          ),
        )
        const skillDomain: Plugin.Context["skill"] = {
          list: () => Effect.die("unused skill.list"),
          reload: registry.reload,
          transform: (callback) =>
            registry.transform((editor) =>
              callback({
                list: () => editor.list(),
                get: editor.get,
                add: editor.add,
                update: editor.update,
                remove: editor.remove,
              }),
            ),
        }
        yield* registerToolPlugin(McpSkillPlugin.Plugin, { skill: skillDomain }, (_name, callback) =>
          Effect.sync(() => {
            hooks.push(callback as never)
            return { dispose: Effect.void }
          }),
        )
        yield* registerToolPlugin(SkillTool.Plugin)
        yield* registerToolPlugin(SkillFileTool.Plugin)
      }),
    ),
    deps: [Tool.node, FSUtil.node, Skill.node, Permission.node, Mcp.node, Session.node, Bus.node],
  })
