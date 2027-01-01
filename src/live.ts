// One query of Claude Code, kept while the conversation goes on: what is pushed to it, what is read from it, and its
// end. Nothing is shared between two of them.
import type { Options, Query, query as sdkQuery, SDKMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import type { ToolSpec } from '@strands-agents/sdk'
import { tmpdir } from 'node:os'
import { childEnv, findClaude, ownProcess } from './claude.ts'
import { failure, oneLine, unstreamed } from './events.ts'
import { createToolServer, PREFIX, SERVER } from './mcp.ts'

export interface Start {
  query: typeof sdkQuery
  env: NodeJS.ProcessEnv
  model: string
  maxTokens: number
  system: string
  specs: ToolSpec[]
}

export const stopped = () => new Error('Stopped.')

export class Live {
  readonly model: string
  /** When the limit of use that refused a request ends, in seconds. */
  resetsAt?: number
  /** The id of the last message that came as a stream. */
  streamed?: string
  private server
  private child = ownProcess()
  private abort = new AbortController()
  private outbox: SDKUserMessage[] = []
  private wake?: () => void
  private ending?: Promise<void>
  /** Fails what is waited for now. */
  private cancel?: (error: Error) => void
  private query?: Query
  private messages!: AsyncIterator<SDKMessage>

  constructor({ query, env, model, maxTokens, system, specs }: Start) {
    const executable = findClaude(env)
    this.model = model
    this.server = createToolServer(specs)
    const options: Options = {
      // It has no tools, so the project is not where it works.
      cwd: tmpdir(),
      env: childEnv(env, maxTokens),
      pathToClaudeCodeExecutable: executable,
      spawnClaudeCodeProcess: this.child.spawn,
      abortController: this.abort,
      model,
      systemPrompt: system,
      tools: [],
      mcpServers: { [SERVER]: { type: 'sdk', name: SERVER, instance: this.server.instance } },
      // Only these may be called without asking, and there is no one to ask.
      allowedTools: specs.map((spec) => PREFIX + spec.name),
      settingSources: [],
      strictMcpConfig: true,
      persistSession: false,
      includePartialMessages: true,
      // A prompt that starts with a slash is words, not a command of Claude Code. And the newer models think without
      // giving the text unless asked for it: the `thinking` option would also choose how they think.
      extraArgs: { 'disable-slash-commands': null, 'thinking-display': 'summarized' },
    }
    try {
      this.query = query({ prompt: this.prompts(), options })
      this.messages = this.query[Symbol.asyncIterator]()
    } catch (error) {
      void this.close()
      throw error
    }
  }

  /** Whether Claude Code ended while nothing was asked of it. */
  get gone(): boolean {
    return this.child.gone()
  }

  private async *prompts() {
    while (!this.ending) {
      const next = this.outbox.shift()
      if (next) yield next
      else await new Promise<void>((resolve) => (this.wake = resolve))
    }
  }

  push(text: string) {
    this.outbox.push({ type: 'user', message: { role: 'user', content: text }, parent_tool_use_id: null })
    this.wake?.()
  }

  deliver(id: string, result: CallToolResult) {
    this.server.deliver(id, result)
  }

  /** `work`, unless this query is closed first. */
  private until<T>(work: Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      if (this.ending) reject(stopped())
      else this.cancel = reject
      // Also when closed, so that its failure is not left unhandled.
      work.then(resolve, reject)
    }).finally(() => (this.cancel = undefined))
  }

  async next(): Promise<SDKMessage> {
    for (;;) {
      const step = await this.until(this.messages.next()).catch((error: unknown) => {
        if (this.ending) throw stopped()
        throw new Error(oneLine(`Claude Code ended on its own: ${error instanceof Error ? error.message : String(error)}`))
      })
      if (step.done) throw this.ending ? stopped() : new Error('Claude Code ended on its own')
      const message = step.value
      if (message.type !== 'rate_limit_event') return message
      if (message.rate_limit_info.status === 'rejected') this.resetsAt = message.rate_limit_info.resetsAt
    }
  }

  /** Reads to the end of the turn in course. */
  async finish(): Promise<void> {
    for (;;) {
      const message = await this.next()
      unstreamed(this, message)
      // It would call tools that nobody is going to answer.
      if (message.type === 'stream_event' && message.event.type === 'message_start') throw new Error('Claude Code went on by itself after its answer')
      if (message.type !== 'result') continue
      if (message.is_error) throw failure(this, undefined, message.subtype === 'success' ? message.result : message.errors.join(' '))
      return
    }
  }

  /** Leaves the turn in course, which is waiting for results that will not make it go on. */
  async interrupt(): Promise<void> {
    await this.until(Promise.resolve(this.query!.interrupt()))
    // It ends as a turn that failed, which here is what was asked.
    while ((await this.next()).type !== 'result');
  }

  /** Ends the process and every wait. Resolves once the process is gone. */
  close(): Promise<void> {
    if (this.ending) return this.ending
    this.ending = this.child.stop()
    this.wake?.()
    this.server.close()
    this.cancel?.(stopped())
    try {
      this.query?.close()
    } catch {}
    this.abort.abort()
    return this.ending
  }
}
