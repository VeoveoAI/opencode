import type { SessionMessageUser } from "@opencode/client/promise"
import { useComposerState } from "@/composer/persistence"
import { useData } from "@/runtime/server/current"
import { useServerSDK } from "@/runtime/server/client"
import { useWorkspaceLocation } from "@/workspaces/location"
import { useLanguage } from "@/runtime/i18n/language"
import { extractPromptContext, extractPromptFromMessage } from "@/composer/prompt"
import { pinPromptMedia } from "@/composer/media"
import { promptLength } from "@/composer/prompt-parts"
import type { SessionModel } from "./model"
import { selectCursorAfterRevert } from "./revert-machine"
import { selectSessionUserMessages, selectUnansweredPrompt } from "./session-domain"

/** Recall and unanswered-prompt withdrawal; history rewind and undo controls are absent. */
export function createSessionRevert(input: {
  session: SessionModel
  setActiveMessage: (messageID: string | undefined) => void
}) {
  const prompt = useComposerState()
  const server = useServerSDK()
  const data = useData()
  const location = useWorkspaceLocation()
  const language = useLanguage()
  const messageDraft = (message: SessionMessageUser, directory: string) =>
    extractPromptFromMessage(message, {
      directory,
      attachmentName: language.t("common.attachment"),
      sessionTitle: (id) => data.session.get(id)?.title,
    })

  const restore = (
    target: RevertTarget,
    message: SessionMessageUser,
    restored = messageDraft(message, target.directory),
  ) => {
    const context = extractPromptContext(message, { directory: target.directory })

    target.composer.set(restored, promptLength(restored))
    // The restored prompt replaces the draft, so chips from an earlier restore do not ride along.
    target.composer.context.replace([...context.comments, ...context.files])
  }

  const snapshot = (sessionID: string) => {
    const messages = selectSessionUserMessages(data.session.message.list(sessionID))
    return {
      messages,
      inboxIDs: new Set(messages.flatMap((item) => data.session.input.has(sessionID, item.id) ? [item.id] : [])),
    }
  }
  return {
    takeBack: async (sessionID: string) => {
      const target = { composer: prompt.capture(), directory: location().directory }
      // Interrupt acknowledges before the execution settles, so the start of an answer may still be on its way.
      await server.api.experimental.session.wait({ sessionID })
      const message = selectUnansweredPrompt(data.session.message.list(sessionID))

      if (!message) return
      // The commit releases the prompt's blob refs, so the draft takes local copies of its media first.
      const restored = await pinPromptMedia(messageDraft(message, target.directory))
      // The model called no tool, so any file that changed meanwhile is the user's own edit.
      await server.api.session.revert.stage({ sessionID, messageID: message.id, files: false })
      await server.api.session.revert.commit({ sessionID })
      restore(target, message, restored)

      if (input.session.identity.params.id === sessionID)
        input.setActiveMessage(selectCursorAfterRevert(snapshot(sessionID), message.id))
    },
    recall: (message: SessionMessageUser) => restore({ composer: prompt.capture(), directory: location().directory }, message),
  }
}
type RevertTarget = { composer: ReturnType<ReturnType<typeof useComposerState>["capture"]>; directory: string }
