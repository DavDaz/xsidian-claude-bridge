// What Claude Code writes, given to the host as the events of Strands: one answer of the API is one turn. And the one
// line each failure is told with.
import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk'
import type { ModelStreamEvent, StopReason, Usage } from '@strands-agents/sdk'
import type { Said } from './history.ts'
import type { Live } from './live.ts'
import { PREFIX } from './mcp.ts'

export interface Turn {
  /** What it said, as it comes back in the history of the host. */
  content: Said['content'][number][]
  calls: { id: string; name: string }[]
  stopReason: StopReason
  usage: Required<Usage>
}

const MAX_LINE = 300

export const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim().slice(0, MAX_LINE)

export function failure({ model, resetsAt }: Live, kind: string | undefined, text: string): Error {
  const said = oneLine(text)
  if (kind === 'authentication_failed' || kind === 'oauth_org_not_allowed' || /not logged in|run \/login/i.test(said)) {
    return new Error(`Claude Code is not logged in: run \`claude\` and use /login (${said})`)
  }
  if (kind === 'rate_limit' || kind === 'billing_error' || /usage limit|hit your (\w+ )?limit/i.test(said)) {
    const until = resetsAt ? `, which ends ${new Date(resetsAt * 1000).toLocaleString()}` : ''
    return new Error(`Claude reached a limit of use${until}: ${said}`)
  }
  if (kind === 'model_not_found') return new Error(`Claude Code cannot use the model ${model}: ${said}`)
  return new Error(`Claude Code: ${said}`)
}

/** Without its stream an answer cannot be given to the host, and a call in it would wait for ever. */
export function unstreamed({ streamed }: Live, message: SDKMessage): void {
  if (message.type !== 'assistant' || message.error || message.parent_tool_use_id) return
  if (message.message.id !== streamed) throw new Error('Claude Code gave an answer without its stream: try again')
}

const STOP_REASONS: Record<string, StopReason> = { tool_use: 'toolUse', max_tokens: 'maxTokens', stop_sequence: 'stopSequence' }

type Counts = Partial<Record<'input_tokens' | 'output_tokens' | 'cache_read_input_tokens' | 'cache_creation_input_tokens', number | null>>

/** Strands adds the cache to `inputTokens` itself, so it is not counted in it. */
function usageOf(counts: Counts): Required<Usage> {
  const { input_tokens: input, output_tokens: output, cache_read_input_tokens: read, cache_creation_input_tokens: wrote } = counts
  const usage = { inputTokens: input ?? 0, outputTokens: output ?? 0, cacheReadInputTokens: read ?? 0, cacheWriteInputTokens: wrote ?? 0 }
  return { ...usage, totalTokens: usage.inputTokens + usage.outputTokens + usage.cacheReadInputTokens + usage.cacheWriteInputTokens }
}

/** Reads on until Claude Code has said something whole, and gives its parts as they come. */
export async function* readTurn(live: Live): AsyncGenerator<ModelStreamEvent, Turn> {
  let counts: Counts = {}
  let turn: Pick<Turn, 'content' | 'calls'> | undefined
  /** The block being written, unless it is one the host is not given. A thought is `told` once the host has some of it. */
  let block: { text: string } | { id: string; name: string; json: string } | { told: boolean } | undefined

  for (;;) {
    const message = await live.next()
    unstreamed(live, message)
    // A cut answer is told by how its stream ends.
    if (message.type === 'assistant' && message.error && message.error !== 'max_output_tokens') {
      const text = message.message.content.map((part) => (part.type === 'text' ? part.text : '')).join(' ')
      throw failure(live, message.error, text || message.error)
    }
    if (message.type === 'result') {
      if (message.is_error) throw failure(live, undefined, message.subtype === 'success' ? message.result : message.errors.join(' '))
      // Nothing more would come.
      throw new Error('Claude Code ended the turn without an answer')
    }
    if (message.type !== 'stream_event' || message.parent_tool_use_id) continue

    const { event } = message
    if (event.type === 'message_start') {
      // What came before was already given to the host, which would run its calls and then those of this one.
      if (turn) throw new Error('Claude Code started its answer again, as when the connection breaks: try again')
      live.streamed = event.message.id
      counts = { ...event.message.usage }
      turn = { content: [], calls: [] }
      block = undefined
      yield { type: 'modelMessageStartEvent', role: 'assistant' }
    } else if (event.type === 'content_block_start') {
      const started = event.content_block
      if (started.type === 'text') {
        block = { text: '' }
        yield { type: 'modelContentBlockStartEvent' }
      } else if (started.type === 'tool_use') {
        const name = started.name.startsWith(PREFIX) ? started.name.slice(PREFIX.length) : started.name
        block = { id: started.id, name, json: '' }
        yield { type: 'modelContentBlockStartEvent', start: { type: 'toolUseStart', name, toolUseId: started.id } }
      } else if (started.type === 'thinking') block = { told: false }
      else if (started.type === 'redacted_thinking') {
        block = { told: true }
        yield { type: 'modelContentBlockStartEvent' }
        yield { type: 'modelContentBlockDeltaEvent', delta: { type: 'reasoningContentDelta', redactedContent: Buffer.from(started.data, 'base64') } }
      } else block = undefined
    } else if (event.type === 'content_block_delta' && block) {
      if (event.delta.type === 'text_delta' && 'text' in block) {
        block.text += event.delta.text
        yield { type: 'modelContentBlockDeltaEvent', delta: { type: 'textDelta', text: event.delta.text } }
      } else if (event.delta.type === 'input_json_delta' && 'json' in block) {
        block.json += event.delta.partial_json
        yield { type: 'modelContentBlockDeltaEvent', delta: { type: 'toolUseInputDelta', input: event.delta.partial_json } }
      } else if ('told' in block && (event.delta.type === 'thinking_delta' || event.delta.type === 'signature_delta')) {
        const delta = event.delta.type === 'thinking_delta' ? { text: event.delta.thinking } : { signature: event.delta.signature }
        if (!delta.text && !delta.signature) continue
        // Strands takes a block with nothing in it for an empty text.
        if (!block.told) yield { type: 'modelContentBlockStartEvent' }
        block.told = true
        yield { type: 'modelContentBlockDeltaEvent', delta: { type: 'reasoningContentDelta', ...delta } }
      }
    } else if (event.type === 'content_block_stop' && block) {
      // A thought is not in `content`: it is not part of how a message is known to be the same.
      if ('told' in block) {
        const { told } = block
        block = undefined
        if (told) yield { type: 'modelContentBlockStopEvent' }
        continue
      }
      if ('text' in block) turn?.content.push({ type: 'textBlock', text: block.text })
      else {
        // A cut call has no whole input. Its turn is not remembered, so any will do.
        let input: unknown = {}
        try {
          input = JSON.parse(block.json || '{}')
        } catch {}
        turn?.content.push({ type: 'toolUseBlock', toolUseId: block.id, name: block.name, input })
        turn?.calls.push({ id: block.id, name: block.name })
      }
      block = undefined
      yield { type: 'modelContentBlockStopEvent' }
    } else if (event.type === 'message_delta' && turn) {
      for (const [key, value] of Object.entries(event.usage)) if (typeof value === 'number') counts[key as keyof Counts] = value
      const stopReason = STOP_REASONS[event.delta.stop_reason ?? ''] ?? 'endTurn'
      // What ends a turn is read now, so that the next prompt does not follow it, and so that an error is not missed.
      if (stopReason === 'endTurn' || stopReason === 'stopSequence') await live.finish()
      return { ...turn, stopReason, usage: usageOf(counts) }
    }
  }
}
