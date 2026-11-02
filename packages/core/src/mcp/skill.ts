export * as McpSkill from "./skill.js"

import { createHash } from "node:crypto"
import { Effect } from "effect"
import type { Agent } from "../agent.js"
import { Permission } from "../permission.js"
import { AbsolutePath } from "../schema.js"
import type { SessionSchema } from "../session/schema.js"
import { Skill } from "../skill.js"
import { Mcp } from "./index.js"

const SKILL_MD = "SKILL.md"

/** The skill's path: its `SKILL.md` URI without the scheme and the file, such as `console/serve-a-branch`. */
export const path = (uri: string) =>
  root(uri)
    .replace(/^[a-z][a-z0-9+.-]*:\/\//i, "")
    .replace(/\/$/, "")

/**
 * A skill's ID, keyed by the label of the server that serves it and the skill's path, never by URI alone:
 * two servers may serve the same URI, and each one's skill stays its own.
 */
export const id = (server: string, uri: string) => Skill.ID.make(`${server}:${path(uri)}`)

/** The skill's root, its `SKILL.md` URI without the file, ending in `/`. */
export const root = (uri: string) => (uri.endsWith(`/${SKILL_MD}`) ? uri.slice(0, -SKILL_MD.length) : `${uri}/`)

/** The skill's other files as paths relative to its root, in manifest order. */
export const files = (skill: Mcp.Skill) => {
  const base = root(skill.uri)
  return skill.resources
    .map((file) => (file.uri.startsWith(base) ? file.uri.slice(base.length) : file.uri))
    .filter((file) => file !== SKILL_MD)
}

/**
 * The skill's file set as one SHA-256: every file's URI, digest and size in URI order. An approval binds to it,
 * so a changed, added or removed file asks again.
 */
export const fingerprint = (skill: Mcp.Skill) =>
  `sha256:${createHash("sha256")
    .update(
      JSON.stringify(
        skill.resources
          .map((file) => [file.uri, file.digest, file.size] as const)
          .toSorted((a, b) => a[0].localeCompare(b[0])),
      ),
    )
    .digest("hex")}`

/** The registry's entry for an MCP skill. Its content loads on demand, so it holds none. */
export const info = (skill: Mcp.Skill): Skill.Info => ({
  id: id(skill.server, skill.uri),
  name: Skill.Name.make(skill.frontmatter.name),
  description: skill.frontmatter.description,
  path: AbsolutePath.make(`/mcp/${skill.server}/${path(skill.uri)}/${SKILL_MD}`),
  content: "",
  origin: { type: "mcp", server: skill.server, uri: skill.uri, files: files(skill), approved: skill.approved },
})

/** What a loaded MCP skill records in its tool result, which the code-execution gate reads back from history. */
export const metadata = (skill: Mcp.Skill) => ({
  mcp: { server: skill.server, uri: skill.uri, approved: skill.approved, fingerprint: fingerprint(skill) },
})

/**
 * The skill's entry as its server lists it, or from `skills/get` for one it does not list, by the origin a
 * registry entry carries or by the server and URI a caller names.
 */
export const resolve = Effect.fn("McpSkill.resolve")(function* (
  mcp: Mcp.Interface,
  input: { readonly server: string; readonly uri: string },
) {
  const skill = yield* mcp.skill(input)
  if (!skill) return yield* Effect.fail(new Error(`MCP server "${input.server}" serves no skill at ${input.uri}`))
  return skill
})

/**
 * Asks the person before a skill loads, unless the server's configuration pre-approves it. The approval binds
 * to the skill's file set and is asked even when the agent's rules allow everything: only an approval saved for
 * this exact set, or the person's reply, lets it load.
 */
export const approve = Effect.fn("McpSkill.approve")(function* (
  permission: Permission.Interface,
  input: {
    readonly skill: Mcp.Skill
    readonly sessionID: SessionSchema.ID
    readonly agent?: Agent.ID
    readonly source?: Permission.Source
  },
) {
  const skillID = id(input.skill.server, input.skill.uri)
  if (input.skill.approved)
    return yield* permission.assert({
      action: "skill",
      resources: [skillID],
      save: [skillID],
      sessionID: input.sessionID,
      agent: input.agent,
      source: input.source,
    })
  const approval = `${skillID}@${fingerprint(input.skill)}`
  return yield* permission.assert({
    action: "skill",
    resources: [skillID],
    approval,
    save: [approval],
    metadata: { server: input.skill.server, uri: input.skill.uri, files: input.skill.resources.length },
    sessionID: input.sessionID,
    agent: input.agent,
    source: input.source,
  })
})

/** Reads the skill's `SKILL.md`, verified against its entry, and renders it as the model reads a loaded skill. */
export const prepare = Effect.fn("McpSkill.prepare")(function* (mcp: Mcp.Interface, skill: Mcp.Skill) {
  const file = yield* mcp.readSkill({ skill })
  const skillID = id(skill.server, skill.uri)
  const listed = files(skill)
  return {
    directory: root(skill.uri),
    output: [
      `<skill_content name="${skill.frontmatter.name}">`,
      `# Skill: ${skill.frontmatter.name}`,
      "",
      (file.body ?? file.text ?? "").trim(),
      "",
      `This skill is served by the MCP server "${skill.server}" at ${skill.uri}.`,
      ...(skill.approved
        ? []
        : [
            "The installation has not pre-approved it, so while it is active the person approves each shell command, Code Mode execution and subagent first.",
          ]),
      ...(listed.length === 0
        ? []
        : [
            `Its other files are resources of that server, not files on this machine. Read one with the skill_file tool, giving the skill "${skillID}" and the file's path below, relative to ${root(skill.uri)}.`,
            "",
            "<skill_files>",
            ...listed.map((item) => `<file>${item}</file>`),
            "</skill_files>",
          ]),
      "</skill_content>",
    ].join("\n"),
  }
})
