// S10: nothing is left running or waiting, and models do not share anything. S11: each failure is one clear line.
import { Message, TextBlock, ToolResultBlock, ToolUseBlock } from '@strands-agents/sdk'
import { expect, test } from 'bun:test'
import { ask, fakeClaude, model, stopOf, textOf, until, type Script } from './fake-claude.ts'

const specs = [{ name: 'read', description: 'Reads', inputSchema: { type: 'object' as const } }]
const say = (text: string) => [new Message({ role: 'user', content: [new TextBlock(text)] })]

/** Asks for a tool and waits for its result. */
function waiting() {
  const got: any[] = []
  const script: Script = async (session) => {
    await session.prompt()
    session.say({ calls: [['r1', 'read']] })
    got.push(await session.call('r1', 'read'))
  }
  return { got, claude: fakeClaude(script) }
}

test('an abort while a tool runs ends the query and the call that waits', async () => {
  const { claude, got } = waiting()
  const stop = new AbortController()
  await ask(model(claude), say('Hi'), { toolSpecs: specs, cancelSignal: stop.signal })
  await Bun.sleep(5)

  stop.abort()

  expect(claude.sessions[0]!.closed).toBe(true)
  expect(claude.sessions[0]!.options.abortController.signal.aborted).toBe(true)
  await until(() => got.length)
  expect(got[0].isError).toBe(true)
})

test('an abort while the model writes fails the turn and ends the query', async () => {
  const claude = fakeClaude(async (session) => {
    await session.prompt()
    session.emit({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'message_start', message: { usage: {} } } })
  })
  const stop = new AbortController()
  const turn = ask(model(claude), say('Hi'), { cancelSignal: stop.signal })
  await until(() => claude.sessions[0]?.prompts.length)

  stop.abort()

  await expect(turn).rejects.toThrow('Stopped.')
  expect(claude.sessions[0]!.closed).toBe(true)
})

test('a signal aborted already starts nothing', async () => {
  const claude = fakeClaude(() => {})

  await expect(ask(model(claude), say('Hi'), { cancelSignal: AbortSignal.abort() })).rejects.toThrow('Stopped.')

  expect(claude.sessions).toHaveLength(0)
})

test('close twice ends the query and the call that waits', async () => {
  const { claude, got } = waiting()
  const bridge = model(claude)
  await ask(bridge, say('Hi'), { toolSpecs: specs })
  await Bun.sleep(5)

  await Promise.all([bridge.close(), bridge.close()])
  await bridge.close()

  expect(claude.sessions[0]!.closed).toBe(true)
  await until(() => got.length)
})

test('close while a turn is being written fails it', async () => {
  const claude = fakeClaude(async (session) => void (await session.prompt()))
  const bridge = model(claude)
  const turn = ask(bridge, say('Hi'))
  await until(() => claude.sessions[0]?.prompts.length)

  await bridge.close()

  await expect(turn).rejects.toThrow('Stopped.')
})

test('a turn that its reader leaves ends the query', async () => {
  const claude = fakeClaude(async (session) => {
    await session.prompt()
    session.say({ text: 'long' })
  })

  for await (const _ of model(claude).stream(say('Hi'))) break

  expect(claude.sessions[0]!.closed).toBe(true)
})

test('two models at once share nothing, and one ending leaves the other', async () => {
  const script: Script = async (session) => {
    const prompt = await session.prompt()
    session.say({ calls: [['r1', 'read']] })
    const result = await session.call('r1', 'read')
    session.answer({ text: `${prompt} got ${result.content[0].text}` })
  }
  const claude = fakeClaude(script)
  const [one, two] = [model(claude), model(claude)]
  const history = (prompt: string) => [
    ...say(prompt),
    new Message({ role: 'assistant', content: [new ToolUseBlock({ name: 'read', toolUseId: 'r1', input: {} })] }),
    new Message({ role: 'user', content: [new ToolResultBlock({ toolUseId: 'r1', status: 'success', content: [new TextBlock(`the ${prompt}`)] })] }),
  ]
  await Promise.all([ask(one, say('first'), { toolSpecs: specs }), ask(two, say('second'), { toolSpecs: specs })])

  expect(textOf(await ask(two, history('second'), { toolSpecs: specs }))).toBe('second got the second')
  await two.close()
  expect(textOf(await ask(one, history('first'), { toolSpecs: specs }))).toBe('first got the first')
})

test('a summary has a query of its own, and the conversation keeps its', async () => {
  const claude = fakeClaude(
    async (session) => {
      await session.prompt()
      session.answer({ text: 'Hello' })
      await session.prompt()
      session.answer({ text: 'Still here' })
    },
    async (session) => {
      await session.prompt()
      session.answer({ text: 'They said hello.' })
    },
  )
  const bridge = model(claude)
  await ask(bridge, say('Hi'))

  const summary = await bridge.summarize(say('Hi'), { systemPrompt: 'Summarize.' })

  expect(summary.content.map((block) => ('text' in block ? block.text : ''))).toEqual(['They said hello.'])
  expect(claude.sessions[1]!.closed).toBe(true)
  const more = [...say('Hi'), new Message({ role: 'assistant', content: [new TextBlock('Hello')] }), ...say('More')]
  expect(textOf(await ask(bridge, more))).toBe('Still here')
  expect(claude.sessions).toHaveLength(2)
})

test('close ends a summary in course', async () => {
  const claude = fakeClaude(async (session) => void (await session.prompt()))
  const bridge = model(claude)
  const summary = bridge.summarize(say('Hi'))
  await until(() => claude.sessions[0]?.prompts.length)

  await bridge.close()

  await expect(summary).rejects.toThrow('Stopped.')
  expect(claude.sessions[0]!.closed).toBe(true)
})

const synthetic = (error: string, text: string): Script => async (session) => {
  await session.prompt()
  session.emit({ type: 'assistant', parent_tool_use_id: null, error, message: { role: 'assistant', content: [{ type: 'text', text }] } })
  session.done({ is_error: true, result: text })
}

async function failure(script: Script, id = 'haiku') {
  const claude = fakeClaude(script)
  const bridge = model(claude, id)
  const error = await ask(bridge, say('Hi')).then(
    () => new Error('did not fail'),
    (error: Error) => error,
  )
  expect(error.message).not.toContain('\n')
  return { message: error.message, claude, bridge }
}

test('not logged in', async () => {
  const { message, claude } = await failure(synthetic('authentication_failed', 'Not logged in · Please run /login'))

  expect(message).toContain('not logged in')
  expect(message).toContain('/login')
  expect(claude.sessions[0]!.closed).toBe(true)
})

test('not logged in, said only by the result', async () => {
  const { message } = await failure(async (session) => {
    await session.prompt()
    session.done({ is_error: true, result: 'Invalid API key · Please run /login' })
  })

  expect(message).toContain('not logged in')
})

test('the limit of use, with when it ends', async () => {
  const resetsAt = 1_900_000_000
  const { message } = await failure(async (session) => {
    session.emit({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt } })
    await synthetic('rate_limit', "You've hit your limit\nresets 3pm")(session)
  })

  expect(message).toContain('limit of use')
  expect(message).toContain("You've hit your limit resets 3pm")
  expect(message).toContain(new Date(resetsAt * 1000).toLocaleString())
})

test('a model Claude Code does not serve', async () => {
  const { message } = await failure(synthetic('model_not_found', 'There is an issue with the selected model'), 'opus')

  expect(message).toContain('cannot use the model claude-opus')
})

test('a model the package does not have', async () => {
  const { message, claude } = await failure(() => {}, 'mythos')

  expect(message).toContain('no model mythos')
  expect(claude.sessions).toHaveLength(0)
})

test('any other error of the API', async () => {
  const { message } = await failure(synthetic('server_error', 'API Error: 500'))

  expect(message).toBe('Claude Code: API Error: 500')
})

test.each([
  ['exits', (session: Parameters<Script>[0]) => session.exit()],
  ['crashes', (session: Parameters<Script>[0]) => session.crash('Claude Code process exited\nwith code 1')],
  ['ends the turn without an answer', (session: Parameters<Script>[0]) => session.done()],
])('Claude Code %s on its own', async (_, end) => {
  const { message, claude } = await failure(async (session) => {
    await session.prompt()
    end(session)
  })

  expect(message).toStartWith('Claude Code ')
  expect(claude.sessions[0]!.closed).toBe(true)
})

test('after a failed turn the next one starts a new query', async () => {
  const claude = fakeClaude(synthetic('server_error', 'API Error: 500'), async (session) => {
    await session.prompt()
    session.answer({ text: 'back' })
  })
  const bridge = model(claude)
  await expect(ask(bridge, say('Hi'))).rejects.toThrow()

  expect(textOf(await ask(bridge, say('Hi')))).toBe('back')
})

const event = (event: unknown) => ({ type: 'stream_event', parent_tool_use_id: null, event })
const start = (id: string) => event({ type: 'message_start', message: { id, usage: {} } })
const whole = (id: string, extra = {}) => ({
  type: 'assistant',
  parent_tool_use_id: null,
  message: { id, content: [{ type: 'tool_use', id: 'r1', name: 'mcp__xsidian__read', input: {} }] },
  ...extra,
})
/** What a turn that must not wait came to. */
const outcome = (turn: Promise<unknown>) =>
  Promise.race([turn.then(() => 'ended', (error: Error) => error.message), Bun.sleep(1000).then(() => 'waiting')])

test('an answer that comes without its stream fails the turn instead of waiting for it', async () => {
  const claude = fakeClaude(async (session) => {
    await session.prompt()
    session.emit(start('m1'))
    session.emit(whole('m2'))
    await session.call('r1', 'read')
  })

  expect(await outcome(ask(model(claude), say('Hi'), { toolSpecs: specs }))).toContain('without its stream')
  expect(claude.sessions[0]!.closed).toBe(true)
})

test('Claude Code going on by itself after its answer fails the turn instead of waiting', async () => {
  const claude = fakeClaude(async (session) => {
    await session.prompt()
    session.say({ text: 'done' })
    session.say({ calls: [['r1', 'read']] })
    await session.call('r1', 'read')
  })

  expect(await outcome(ask(model(claude), say('Hi'), { toolSpecs: specs }))).toContain('went on by itself')
})

test('the whole message that follows its stream is not a problem', async () => {
  const claude = fakeClaude(async (session) => {
    await session.prompt()
    session.emit(start('m1'))
    session.emit(whole('m1'))
    session.emit(event({ type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: {} }))
  })

  expect(stopOf(await ask(model(claude), say('Hi'), { toolSpecs: specs }))).toBe('toolUse')
})

test('a cut answer is told as cut, also when Claude Code says it as an error first', async () => {
  const claude = fakeClaude(async (session) => {
    await session.prompt()
    session.emit(start('m1'))
    session.emit(whole('error', { error: 'max_output_tokens' }))
    session.emit(event({ type: 'message_delta', delta: { stop_reason: 'max_tokens' }, usage: {} }))
  })

  expect(stopOf(await ask(model(claude), say('Hi')))).toBe('maxTokens')
})

test('a stream that starts again fails the turn, as its calls could run twice', async () => {
  const claude = fakeClaude(async (session) => {
    await session.prompt()
    session.emit(start('m1'))
    session.emit(start('m2'))
  })

  expect(await outcome(ask(model(claude), say('Hi')))).toContain('started its answer again')
})

test('when Claude Code ended between two messages, the next one starts another with the conversation', async () => {
  const claude = fakeClaude(async (session) => {
    session.options.spawnClaudeCodeProcess({ command: 'sleep', args: ['60'], env: process.env, signal: session.options.abortController.signal })
    await session.prompt()
    session.answer({ text: 'one' })
    await session.prompt()
    session.answer({ text: 'two' })
  })
  let pid = 0
  const bridge = model({
    ...claude,
    query: ((given: any) => {
      const spawn = given.options.spawnClaudeCodeProcess
      given.options.spawnClaudeCodeProcess = (options: any) => {
        const child = spawn(options)
        pid ||= child.pid
        return child
      }
      return claude.query(given)
    }) as typeof claude.query,
  })
  await ask(bridge, say('Hi'))

  process.kill(pid, 'SIGKILL')
  await Bun.sleep(50)
  const history = [...say('Hi'), new Message({ role: 'assistant', content: [new TextBlock('one')] }), ...say('And?')]
  await ask(bridge, history)

  expect(claude.sessions).toHaveLength(2)
  expect(claude.sessions[1]!.prompts[0]).toContain('one')
  await bridge.close()
})
