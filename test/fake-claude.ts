// A Claude Code that follows a script, so no test starts the real one nor spends a token. It speaks to the MCP server
// of the bridge as Claude Code does: a real client, with the id of the tool call in `_meta`.
import type { query as sdkQuery } from '@anthropic-ai/claude-agent-sdk'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { Model, type Message, type ModelStreamEvent, type StreamOptions } from '@strands-agents/sdk'
import { createClaudeModel } from '../src/model.ts'

export interface Say {
  text?: string
  /** An empty one is signed and has no text, as when Claude keeps it to itself. */
  thinking?: string
  /** A thought given encrypted, in base64. */
  redacted?: string
  /** Each call as [id, name, input]. */
  calls?: [string, string, unknown?][]
  stop?: string
  usage?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number }
}

function channel<T>() {
  const items: T[] = []
  let ended = false
  let failure: Error | undefined
  let wake: (() => void) | undefined
  const kick = () => wake?.()
  return {
    push: (item: T) => (items.push(item), kick()),
    end: () => ((ended = true), kick()),
    fail: (error: Error) => ((failure = error), kick()),
    async next(): Promise<IteratorResult<T>> {
      for (;;) {
        if (items.length) return { value: items.shift()!, done: false }
        if (failure) throw failure
        if (ended) return { value: undefined, done: true }
        await new Promise<void>((resolve) => (wake = resolve))
      }
    },
  }
}

export class Session {
  options: any
  prompts: string[] = []
  interrupts = 0
  closed = false
  private input = channel<string>()
  private out = channel<any>()
  private client = new Client({ name: 'fake-claude', version: '1' })
  private connected: Promise<void>

  constructor(prompt: AsyncIterable<any>, options: any) {
    this.options = options
    const [mine, theirs] = InMemoryTransport.createLinkedPair()
    this.connected = options.mcpServers.xsidian.instance.connect(theirs).then(() => this.client.connect(mine))
    void (async () => {
      for await (const message of prompt) {
        this.prompts.push(message.message.content)
        this.input.push(message.message.content)
      }
      this.input.end()
    })()
    options.abortController.signal.addEventListener('abort', () => this.close())
  }

  close() {
    this.closed = true
    this.out.end()
  }

  /** What the SDK gives back to the bridge. */
  get query() {
    const iterator = { next: () => this.out.next() }
    return {
      [Symbol.asyncIterator]: () => iterator,
      close: () => this.close(),
      interrupt: async () => {
        this.interrupts++
        this.out.push({ type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['interrupted'] })
      },
    }
  }

  /** The next user message. */
  async prompt(): Promise<string> {
    const { value, done } = await this.input.next()
    if (done) throw new Error('input ended')
    return value
  }

  async tools() {
    await this.connected
    return (await this.client.listTools()).tools
  }

  async call(id: string, name: string, input: unknown = {}): Promise<any> {
    await this.connected
    const params = { name, arguments: input as Record<string, unknown>, _meta: { 'claudecode/toolUseId': id } }
    return this.client.callTool(params, undefined, { timeout: 60_000 })
  }

  emit(message: unknown) {
    this.out.push(message)
  }

  private event(event: unknown) {
    this.emit({ type: 'stream_event', parent_tool_use_id: null, event })
  }

  /** One answer of the API, as Claude Code streams it. */
  say({ text, thinking, redacted, calls = [], stop, usage = {} }: Say) {
    const { input = 10, output = 5, cacheRead = 0, cacheWrite = 0 } = usage
    this.event({
      type: 'message_start',
      message: { usage: { input_tokens: input, output_tokens: 1, cache_read_input_tokens: cacheRead, cache_creation_input_tokens: cacheWrite } },
    })
    let index = 0
    const block = (start: unknown, deltas: unknown[]) => {
      this.event({ type: 'content_block_start', index, content_block: start })
      for (const delta of deltas) this.event({ type: 'content_block_delta', index, delta })
      this.event({ type: 'content_block_stop', index })
      index++
    }
    if (thinking !== undefined) {
      block({ type: 'thinking', thinking: '', signature: '' }, [{ type: 'thinking_delta', thinking }, { type: 'signature_delta', signature: 's' }])
    }
    if (redacted) block({ type: 'redacted_thinking', data: redacted }, [])
    if (text) block({ type: 'text', text: '' }, [{ type: 'text_delta', text }])
    for (const [id, name, value = {}] of calls) {
      const json = JSON.stringify(value)
      block({ type: 'tool_use', id, name: `mcp__xsidian__${name}`, input: {} }, [
        { type: 'input_json_delta', partial_json: json.slice(0, 3) },
        { type: 'input_json_delta', partial_json: json.slice(3) },
      ])
    }
    this.event({ type: 'message_delta', delta: { stop_reason: stop ?? (calls.length ? 'tool_use' : 'end_turn') }, usage: { output_tokens: output } })
    this.event({ type: 'message_stop' })
  }

  /** A whole turn that ends in text. */
  answer(say: Say) {
    this.say(say)
    this.done()
  }

  done(result: Record<string, unknown> = {}) {
    this.emit({ type: 'result', subtype: 'success', is_error: false, result: '', ...result })
  }

  exit() {
    this.out.end()
  }

  crash(message: string) {
    this.out.fail(new Error(message))
  }
}

export type Script = (claude: Session) => unknown

/** A `query` that plays one script for each session, the last one again when there are more. */
export function fakeClaude(...scripts: Script[]) {
  const sessions: Session[] = []
  const query = (({ prompt, options }: { prompt: AsyncIterable<any>; options: any }) => {
    const session = new Session(prompt, options)
    const script = scripts[sessions.length] ?? scripts.at(-1)
    sessions.push(session)
    void Promise.resolve(script?.(session)).catch((error: Error) => {
      if (!session.closed) session.crash(`script: ${error.message}`)
    })
    return session.query
  }) as unknown as typeof sdkQuery
  return { query, sessions }
}

export type ClaudeModel = Model & { close(): Promise<void> }

export function model(claude: ReturnType<typeof fakeClaude>, id = 'haiku', env: NodeJS.ProcessEnv = {}): ClaudeModel {
  return createClaudeModel(Model, id, { query: claude.query, env: { XSIDIAN_CLAUDE_PATH: process.execPath, ...env } })
}

export async function collect(stream: AsyncIterable<ModelStreamEvent>): Promise<any[]> {
  const events: any[] = []
  for await (const event of stream) events.push(event)
  return events
}

export const ask = (claude: ClaudeModel, messages: Message[], options?: StreamOptions) => collect(claude.stream(messages, options))

export const usageOf = (events: any[]) => events.find((event) => event.type === 'modelMetadataEvent')?.usage
export const stopOf = (events: any[]) => events.find((event) => event.type === 'modelMessageStopEvent')?.stopReason
export const textOf = (events: any[]) => events.map((event) => (event.delta?.type === 'textDelta' ? event.delta.text : '')).join('')
export const callsOf = (events: any[]): string[] => events.flatMap((event) => (event.start?.name ? [event.start.name] : []))

export const until = async (done: () => unknown, ms = 2000) => {
  const end = Date.now() + ms
  while (!done()) {
    if (Date.now() > end) throw new Error('never happened')
    await Bun.sleep(1)
  }
}
