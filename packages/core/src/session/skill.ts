export * as SessionSkill from "./skill.js"

import type { Session } from "@opencode/schema/session"
import { Effect } from "effect"
import { Instance } from "../instance/service.js"
import { Plugin } from "../plugin/service.js"
import { Skill } from "../skill.js"
import { Mcp } from "../mcp/index.js"
import { McpSkill } from "../mcp/skill.js"
import { SkillNotFoundError } from "./error.js"

export const get = Effect.fn("SessionSkill.get")(function* (input: { session: Session.Info; skill: Skill.ID }) {
  const instances = yield* Instance.Service
  const skills = yield* Plugin.awaitActivation.pipe(Effect.andThen(Skill.Service), instances.provide(input.session))
  const skill = yield* skills.get(input.skill)
  if (!skill) return yield* new SkillNotFoundError({ skill: input.skill })
  const origin = skill.origin
  if (!origin) return skill
  // A skill an MCP server serves holds no content until it loads: the person invoking it approves the load,
  // and its verified SKILL.md, origin and files become the content.
  const content = yield* Effect.gen(function* () {
    const mcp = yield* Mcp.Service
    return (yield* McpSkill.prepare(mcp, yield* McpSkill.resolve(mcp, origin))).output
  }).pipe(instances.provide(input.session), Effect.orDie)
  return { ...skill, content }
})
