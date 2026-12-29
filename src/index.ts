// The entry of the package: the provider `claude`. Loading it starts nothing: Claude Code is looked for and run when
// a model is first used.
import type { Model } from '@strands-agents/sdk'
import { createClaudeModel, MODELS } from './model.ts'

/** What of the API of xsidian-shell is used. */
interface Xsidian {
  Model: typeof Model
  provider(provider: {
    id: string
    models: { id: string; name: string; contextWindow: number; maxTokens: number }[]
    create(modelId: string): Model
  }): void
}

export default function (xsidian: Xsidian) {
  xsidian.provider({
    id: 'claude',
    models: MODELS.map(({ id, name, contextWindow, maxTokens }) => ({ id, name, contextWindow, maxTokens })),
    create: (modelId) => createClaudeModel(xsidian.Model, modelId),
  })
}
