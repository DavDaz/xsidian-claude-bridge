// The model the host drives. It keeps one live query for its conversation, sends it only what Claude Code does not
// have yet, and starts another when what it has is no longer what the host says.
import { query } from '@anthropic-ai/claude-agent-sdk'
import type { BaseModelConfig, Message, Model, ModelStreamEvent, StreamOptions, SummarizeOptions, SystemPrompt } from '@strands-agents/sdk'
import { readTurn, type Turn } from './events.ts'
import { digest, firstPrompt, resultText, textOf } from './history.ts'
import { Live, stopped, type Start } from './live.ts'

export const MODELS = [
  { id: 'opus', claude: 'claude-opus-5-6[1m]', name: 'Claude Opus 5.6', contextWindow: 1_000_000, maxTokens: 128_000 },
  { id: 'sonnet', claude: 'claude-sonnet-5-6[1m]', name: 'Claude Sonnet 5.6', contextWindow: 1_000_000, maxTokens: 128_000 },
  { id: 'haiku', claude: 'claude-haiku-5-5[1m]', name: 'Claude Haiku 5.5', contextWindow: 1_000_000, maxTokens: 128_000 },
]

/** The tool Strands adds to take the structured answer, which ends a run of the host. */
const ANSWER_TOOL = 'strands_structured_output'
/** How many times a forced turn is asked again. */
const RETRIES = 2

export type Deps = Pick<Start, 'query' | 'env'>

/** What Claude Code has of the conversation, after its last turn. */
interface Seen {
  /** Of its system prompt and tools. */
  setup: string
  /** Of each message, its own answer last. */
  messages: string[]
  calls: Turn['calls']
}

const systemText = (system: SystemPrompt | undefined): string =>
  typeof system === 'string' ? system : (system ?? []).map((block) => (block.type === 'textBlock' ? block.text : '')).filter(Boolean).join('\n')

const resultsOf = (message: Message) => message.content.filter((block) => block.type === 'toolResultBlock')
const isPrompt = (message: Message | undefined) => message?.role === 'user' && resultsOf(message).length === 0
/** What the host adds so that a turn does not end with its own message. */
const isNote = (message: Message | undefined) =>
  message?.role === 'assistant' && message.content.every((block) => block.type === 'textBlock' || block.type === 'reasoningBlock')

function answers(message: Message | undefined, calls: Turn['calls']): message is Message {
  if (message?.role !== 'user') return false
  const ids = new Set(resultsOf(message).map((result) => result.toolUseId))
  return ids.size === calls.length && calls.every((call) => ids.has(call.id))
}

function deliver(live: Live, message: Message, extra: string) {
  const results = resultsOf(message)
  const said = textOf(message.content)
  for (const [index, result] of results.entries()) {
    const after = index === results.length - 1 ? (said && `\n\n${said}`) + extra : ''
    live.deliver(result.toolUseId, { content: [{ type: 'text', text: resultText(result) + after }], isError: result.status === 'error' })
  }
}

/** Added to what is asked, as Claude Code cannot be made to call a tool. */
const nudge = (forced: string | undefined) => (forced ? `\n\n[Answer now by calling the tool ${forced}.]` : '')
const order = (tool: string) => `Call the tool ${tool} now, with what you have. Nothing else is accepted.`

/** Gives the live query what is new in `messages`. False when it cannot go on from what it has. */
async function goOn(live: Live, seen: Seen, messages: Message[], forced: string | undefined): Promise<boolean> {
  const now = messages.map(digest)

  if (!seen.messages.every((one, index) => now[index] === one)) {
    // Strands drops an answer in text when it wants a tool, and asks again with the same messages.
    const dropped = now.length === seen.messages.length - 1 && now.every((one, index) => seen.messages[index] === one)
    if (!dropped || !forced || seen.calls.length) return false
    live.push(order(forced))
    return true
  }

  const added = messages.slice(seen.messages.length)
  const [first, note, prompt] = added
  if (seen.calls.length === 0) {
    if (added.length !== 1 || !isPrompt(first)) return false
    live.push(textOf(first!.content) + nudge(forced))
    return true
  }

  if (!answers(first, seen.calls)) return false
  if (added.length === 1) {
    deliver(live, first, nudge(forced))
    return true
  }
  // The host ended its run on the answer and now asks something else. Claude Code is still waiting on that call: the
  // turn is left there. With results of other tools it starts over instead, as Claude Code would not read them.
  const closed = added.length === 3 && isNote(note) && isPrompt(prompt) && seen.calls.every((call) => call.name === ANSWER_TOOL)
  if (!closed) return false
  await live.interrupt()
  deliver(live, first, '')
  live.push(textOf(prompt!.content) + nudge(forced))
  return true
}

const DEPS: Deps = { query, env: process.env }

/** `Base` is the class of the host: a package does not carry its own Strands. */
export function createClaudeModel(Base: typeof Model, modelId: string, deps: Deps = DEPS) {
  const known = MODELS.find((model) => model.id === modelId)

  class ClaudeModel extends Base {
    private config: BaseModelConfig = { modelId, ...(known ? { contextWindowLimit: known.contextWindow, maxTokens: known.maxTokens } : {}) }
    private live: Live | undefined
    private seen: Seen | undefined
    /** The ends of the queries left behind. */
    private ending: Promise<unknown> = Promise.resolve()
    private summaries = new Set<ClaudeModel>()
    private unlisten = () => {}

    updateConfig(config: BaseModelConfig) {
      this.config = { ...this.config, ...config }
    }

    getConfig() {
      return this.config
    }

    /** Ends the live query, if any. */
    private release() {
      const live = this.live
      this.live = undefined
      this.seen = undefined
      if (live) this.ending = Promise.all([this.ending, live.close()])
    }

    private drop() {
      this.unlisten()
      this.release()
    }

    /** Stops listening to the signal of an earlier turn and listens to this one, also after the turn while calls wait. */
    private listen(signal: AbortSignal | undefined) {
      this.unlisten()
      if (!signal) return
      const stop = () => this.drop()
      signal.addEventListener('abort', stop, { once: true })
      this.unlisten = () => signal.removeEventListener('abort', stop)
    }

    async close() {
      this.drop()
      await Promise.all([this.ending, ...[...this.summaries].map((summary) => summary.close())])
    }

    /** A summary is a request apart, so it gets a model of its own and the conversation keeps its query. */
    override async summarize(messages: Message[], options?: SummarizeOptions) {
      const apart = new ClaudeModel()
      this.summaries.add(apart)
      try {
        return await Base.prototype.summarize.call(apart, messages, options)
      } finally {
        this.summaries.delete(apart)
        await apart.close()
      }
    }

    private async ready(messages: Message[], options: StreamOptions, forced: string | undefined, setup: string): Promise<Live> {
      const { live, seen } = this
      if (live && !live.gone && seen?.setup === setup && (await goOn(live, seen, messages, forced))) return live

      this.release()
      if (options.cancelSignal?.aborted) throw stopped()
      if (!known) throw new Error(`The package claude has no model ${modelId}: choose ${MODELS.map((model) => model.id).join(', ')}`)
      const next = new Live({
        ...deps,
        model: known.claude,
        maxTokens: known.maxTokens,
        system: systemText(options.systemPrompt),
        specs: options.toolSpecs ?? [],
      })
      this.live = next
      next.push(firstPrompt(messages) + nudge(forced))
      return next
    }

    async *stream(messages: Message[], options: StreamOptions = {}): AsyncGenerator<ModelStreamEvent> {
      if (options.cancelSignal?.aborted) {
        this.drop()
        throw stopped()
      }
      const choice = options.toolChoice
      const forced = choice && 'tool' in choice ? choice.tool.name : undefined
      const setup = JSON.stringify([systemText(options.systemPrompt), options.toolSpecs ?? []])
      let kept = false
      this.listen(options.cancelSignal)

      try {
        const live = await this.ready(messages, options, forced, setup)
        const spent = { inputTokens: 0, outputTokens: 0, totalTokens: 0, cacheReadInputTokens: 0, cacheWriteInputTokens: 0 }
        /** A forced turn is given only once it is known to be the one that counts. */
        let held: ModelStreamEvent[] = []
        let turn: Turn
        for (let asked = 0; ; asked++) {
          const reading = readTurn(live)
          if (!forced) turn = yield* reading
          else {
            held = []
            let step = await reading.next()
            for (; !step.done; step = await reading.next()) held.push(step.value)
            turn = step.value
          }
          for (const key of Object.keys(spent) as (keyof typeof spent)[]) spent[key] += turn.usage[key]

          if (!forced || turn.stopReason === 'maxTokens' || asked === RETRIES || turn.calls.some((call) => call.name === forced)) break
          if (turn.calls.length === 0) live.push(order(forced))
          for (const call of turn.calls) live.deliver(call.id, { content: [{ type: 'text', text: order(forced) }], isError: true })
        }

        // After a cut answer Claude Code would go on by itself, and the host has its own way to.
        if (turn.stopReason === 'maxTokens') this.release()
        else if (this.live === live) {
          const reply = digest({ role: 'assistant', content: turn.content })
          this.seen = { setup, messages: [...messages.map(digest), reply], calls: turn.calls }
        }
        if (!this.seen?.calls.length) this.unlisten()
        kept = true

        yield* held
        yield { type: 'modelMessageStopEvent', stopReason: turn.stopReason }
        yield { type: 'modelMetadataEvent', usage: spent }
      } finally {
        // It failed, or its reader left it: what Claude Code has is not known.
        if (!kept) this.drop()
      }
    }
  }

  return new ClaudeModel()
}
