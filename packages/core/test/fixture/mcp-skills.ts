import { createMcpHandler, McpServer } from "@modelcontextprotocol/server"
import { SkillsExtension, skillEntry, type Skill, type SkillSource } from "@modelcontextprotocol/server/ext/skills"
import { Effect } from "effect"

/** A `SKILL.md` with the frontmatter the Agent Skills format asks for. */
export const skillMarkdown = (name: string, body = `# ${name}\n\nUse ${name}.\n`) =>
  `---\nname: ${name}\ndescription: ${name} guidance\n---\n${body}`

/**
 * An MCP server on the 2026-07-28 revision, or the legacy one with `legacy: true`, serving `skills` through
 * the 2.4.0 SDK's Skills extension: each key a skill's path, such as `console/watch`, to its files. `unlisted`
 * skills answer `skills/get` without appearing in `skills/list`; `listed` adds raw entries as served, such as
 * a `"dynamic"` skill; `injected` entries are added to the `skills/list` answer on the wire, past the SDK's own
 * checks, as a misbehaving server would send them; `tampered` answers a read of a URI with other text than its
 * digest covers.
 */
export function skillServer(input: {
  readonly skills: Record<string, Record<string, string>>
  readonly unlisted?: Record<string, Record<string, string>>
  readonly listed?: ReadonlyArray<Skill>
  readonly injected?: ReadonlyArray<Skill>
  readonly tampered?: Record<string, string>
  readonly instructions?: string
  readonly legacy?: boolean
}) {
  return Effect.acquireRelease(
    Effect.promise(async () => {
      const state = {
        skills: input.skills,
        methods: [] as string[],
        reads: [] as string[],
        entries: [] as Skill[],
        hidden: [] as Skill[],
        files: new Map<string, string>(),
      }
      const build = async () => {
        state.files.clear()
        const entries = async (skills: Record<string, Record<string, string>>) =>
          Promise.all(
            Object.entries(skills).map(([path, files]) => {
              for (const [file, text] of Object.entries(files)) state.files.set(`skill://${path}/${file}`, text)
              return skillEntry(path, files)
            }),
          )
        state.entries = await entries(state.skills)
        state.hidden = await entries(input.unlisted ?? {})
      }
      await build()
      const source: SkillSource = {
        list: async () => ({ skills: [...state.entries, ...(input.listed ?? [])] }),
        get: async (uri) => [...state.entries, ...state.hidden].find((skill) => skill.uri === uri),
        read: async (uri) => {
          state.reads.push(uri)
          const text = input.tampered?.[uri] ?? state.files.get(uri)
          return text === undefined ? undefined : { text, mimeType: "text/markdown" }
        },
      }
      const extension = new SkillsExtension({ source })
      const server = () => {
        const mcp = new McpServer(
          { name: "skills", version: "1.0.0" },
          { capabilities: { tools: {} }, instructions: input.instructions },
        )
        mcp.registerTool("noop", { description: "Does nothing" }, () => ({ content: [] }))
        extension.attach(mcp)
        return mcp
      }
      const handler = createMcpHandler(server, { legacy: input.legacy ? "stateless" : "reject" })
      const http = Bun.serve({
        port: 0,
        fetch: async (request) => {
          const body: unknown = request.method === "POST" ? await request.clone().json() : undefined
          const method =
            typeof body === "object" && body !== null && "method" in body && typeof body.method === "string"
              ? body.method
              : undefined
          if (method) state.methods.push(method)
          const response = await handler.fetch(request)
          if (method !== "skills/list" || !input.injected) return response
          const answer = (await response.json()) as { result: { skills: Skill[] } }
          answer.result.skills.push(...input.injected)
          return Response.json(answer, { status: response.status })
        },
      })
      return {
        state,
        url: http.url.toString(),
        /** Replaces the skills, as a server that changed its catalog, and announces it. */
        change: async (skills: Record<string, Record<string, string>>) => {
          state.skills = skills
          await build()
          await handler.notify.resourcesChanged()
        },
        close: async () => {
          await handler.close()
          await http.stop(true)
        },
      }
    }),
    (server) => Effect.promise(server.close),
  )
}
