import { expect, test } from "bun:test"
import { DateTime } from "effect"
import { Agent } from "@opencode/core/agent"
import { Model } from "@opencode/core/model"
import { Provider } from "@opencode/core/provider"
import { SessionMessage } from "@opencode/core/session/message"
import { Skill } from "@opencode/core/skill"
import { McpSkillPolicyPlugin } from "@opencode/core/plugin/mcp-skill-policy"

const time = { created: DateTime.makeUnsafe(0) }
const origin = {
  type: "mcp" as const,
  server: "team",
  uri: "skill://deploy/SKILL.md",
  version: "sha256:actual",
  approved: false,
}
const invoked = SessionMessage.Skill.make({
  id: SessionMessage.ID.make("msg_invoked"),
  time,
  type: "skill",
  skill: Skill.ID.make("team:deploy"),
  name: Skill.Name.make("team:deploy"),
  text: "Verified native skill",
})

function loaded(tool: string, approved = false, completed = true) {
  return SessionMessage.Assistant.make({
    id: SessionMessage.ID.make("msg_loaded"),
    type: "assistant",
    time,
    agent: Agent.defaultID,
    model: Model.Ref.make({ id: Model.ID.make("fixture"), providerID: Provider.ID.make("fixture") }),
    content: [
      SessionMessage.AssistantTool.make({
        type: "tool",
        id: "call_fixture",
        name: tool,
        time,
        state: completed
          ? {
              status: "completed",
              input: {},
              content: [{ type: "text", text: "Verified native content" }],
              metadata: { mcp: { ...origin, approved } },
            }
          : { status: "running", input: {}, metadata: {} },
      }),
    ],
  })
}

test("native skill and read completions retain unapproved origin without a live registration", () => {
  for (const tool of ["skill", "read", "skill_file"]) {
    expect(McpSkillPolicyPlugin.unapproved(loaded(tool), new Map())).toEqual([
      { server: origin.server, uri: origin.uri },
    ])
    expect(McpSkillPolicyPlugin.unapproved(loaded(tool, true), new Map())).toEqual([])
    expect(McpSkillPolicyPlugin.unapproved(loaded(tool, false, false), new Map())).toEqual([])
  }
  expect(McpSkillPolicyPlugin.unapproved(loaded("unrelated"), new Map())).toEqual([])
})

test("directly invoked skill uses the current native source policy; absent or approved sources do not gate", () => {
  expect(McpSkillPolicyPlugin.unapproved(invoked, new Map([[invoked.skill, origin]]))).toEqual([
    { server: origin.server, uri: origin.uri },
  ])
  expect(McpSkillPolicyPlugin.unapproved(invoked, new Map([[invoked.skill, { ...origin, approved: true }]]))).toEqual(
    [],
  )
  expect(McpSkillPolicyPlugin.unapproved(invoked, new Map())).toEqual([])
})

test("a selected skill still gates commands after removal or replacement by an approved source", () => {
  const selected = SessionMessage.Skill.make({ ...invoked, metadata: { mcpSkills: [origin] } })
  const expected = [{ server: origin.server, uri: origin.uri }]
  expect(McpSkillPolicyPlugin.unapproved(selected, new Map())).toEqual(expected)
  expect(McpSkillPolicyPlugin.unapproved(selected, new Map([[invoked.skill, { ...origin, approved: true }]]))).toEqual(
    expected,
  )
})
