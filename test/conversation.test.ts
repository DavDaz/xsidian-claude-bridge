// S7: what Claude Code already has is not sent again, and anything else starts a new query with the earlier
// conversation as text. The messages are the ones a real Strands agent builds, driven as xsidian-shell drives it.
import { Agent, MaxTokensError, Message, SummaryBlock, TextBlock, tool, ToolResultBlock, ToolUseBlock } from '@strands-agents/sdk'
import { expect, test } from 'bun:test'
import { z } from 'zod'
import { ask, fakeClaude, model, textOf, type ClaudeModel, type Session } from './fake-claude.ts'

const ANSWER = 'strands_structured_output'
const schema = z.object({ answer: z.string() })

const lookup = tool({ name: 'lookup', description: 'Finds a number', inputSchema: z.object({ city: z.string() }), callback: ({ city }) => `${city}: 4` })

/** As `openSession` of xsidian-shell: one agent, structured answers, and a note that closes a turn left open. */
function host(claude: ClaudeModel, tools = [lookup]) {
  const agent = new Agent({ model: claude, tools, printer: false })
  return {
    agent,
    async send(prompt: string, instructions = 'Be terse.') {
      agent.systemPrompt = instructions
      try {
        return await agent.invoke(prompt, { structuredOutputSchema: schema, limits: { turns: 6 } })
      } finally {
        if (agent.messages.at(-1)?.role === 'user') agent.messages.push(new Message({ role: 'assistant', content: [new TextBlock('(end of that answer)')] }))
      }
    },
  }
}

/** Looks a city up, answers with it, and waits for the next prompt. */
const lookupAndAnswer = async (claude: Session) => {
  await claude.prompt()
  claude.say({ calls: [['c1', 'lookup', { city: 'Lima' }]] })
  const found = await claude.call('c1', 'lookup', { city: 'Lima' })
  claude.say({ text: 'Done.', calls: [['c2', ANSWER, { answer: found.content[0].text }]] })
  await claude.call('c2', ANSWER)
}

/** Answers a new query at once. */
const answers = (id: string, answer: string) => async (claude: Session) => {
  await claude.prompt()
  claude.say({ calls: [[id, ANSWER, { answer }]] })
  await claude.call(id, ANSWER)
}

test('results are delivered to the live query, and the next prompt after the answer and its note too', async () => {
  const claude = fakeClaude(async (session) => {
    await lookupAndAnswer(session)
    await session.prompt()
    session.say({ calls: [['c3', ANSWER, { answer: 'Lima was 4' }]] })
    await session.call('c3', ANSWER)
  })
  const shell = host(model(claude))

  expect((await shell.send('Number of Lima?')).structuredOutput).toEqual({ answer: 'Lima: 4' })
  expect((await shell.send('Which was it?')).structuredOutput).toEqual({ answer: 'Lima was 4' })

  expect(claude.sessions).toHaveLength(1)
  expect(claude.sessions[0]!.interrupts).toBe(1)
  expect(claude.sessions[0]!.prompts).toEqual(['Number of Lima?', 'Which was it?'])
})

test('a compacted history starts a new query with what is left of it as text', async () => {
  const claude = fakeClaude(lookupAndAnswer, answers('n1', 'again'))
  const shell = host(model(claude))
  await shell.send('Number of Lima?')

  shell.agent.messages.splice(0, 3, new Message({ role: 'user', content: [new SummaryBlock({ text: 'Asked about Lima.' })] }))
  await shell.send('And now?')

  expect(claude.sessions).toHaveLength(2)
  expect(claude.sessions[0]!.closed).toBe(true)
  const prompt = claude.sessions[1]!.prompts[0]!
  expect(prompt).toContain('earlier conversation')
  expect(prompt).toContain('Asked about Lima.')
  expect(prompt).not.toContain('Number of Lima?')
  expect(prompt.indexOf('</earlier_conversation>')).toBeLessThan(prompt.indexOf('And now?'))
})

test('changed tools start a new query, with the calls and results of before', async () => {
  const other = tool({ name: 'other', description: 'Another', inputSchema: z.object({}), callback: () => 'x' })
  const claude = fakeClaude(lookupAndAnswer, answers('n1', 'again'))
  const shell = host(model(claude))
  await shell.send('Number of Lima?')

  shell.agent.toolRegistry.add(other)
  await shell.send('And now?')

  expect(claude.sessions).toHaveLength(2)
  expect((await claude.sessions[1]!.tools()).map((one) => one.name)).toContain('other')
  const prompt = claude.sessions[1]!.prompts[0]!
  const order = ['Number of Lima?', '<tool_call id="c1" name="lookup">', '{"city":"Lima"}', '<tool_result id="c1" name="lookup" status="success">', 'Lima: 4', ANSWER, 'And now?']
  const at = order.map((part) => prompt.indexOf(part))
  expect(at).toEqual([...at].sort((a, b) => a - b))
  expect(at).not.toContain(-1)
})

test('a changed system prompt starts a new query', async () => {
  const claude = fakeClaude(lookupAndAnswer, answers('n1', 'again'))
  const shell = host(model(claude))
  await shell.send('Number of Lima?')

  await shell.send('And now?', 'Be long.')

  expect(claude.sessions).toHaveLength(2)
  expect(claude.sessions[1]!.options.systemPrompt).toBe('Be long.')
})

test('the retry after a cut answer starts a new query with what was read', async () => {
  const claude = fakeClaude(
    async (session) => {
      await session.prompt()
      session.say({ calls: [['c1', 'lookup', { city: 'Lima' }]] })
      await session.call('c1', 'lookup', { city: 'Lima' })
      session.say({ text: 'Half of an ans', stop: 'max_tokens' })
    },
    answers('n1', 'whole'),
  )
  const shell = host(model(claude))

  await expect(shell.send('Number of Lima?')).rejects.toBeInstanceOf(MaxTokensError)
  expect(claude.sessions[0]!.closed).toBe(true)
  expect((await shell.send('Your last answer was cut.')).structuredOutput).toEqual({ answer: 'whole' })

  const prompt = claude.sessions[1]!.prompts[0]!
  expect(prompt).toContain('Lima: 4')
  expect(prompt).toContain('Half of an ans')
  expect(prompt).toContain('Your last answer was cut.')
})

test('a turn in text that Strands drops and forces is asked again in the same query', async () => {
  const claude = fakeClaude(async (session) => {
    await session.prompt()
    session.answer({ text: 'I would rather talk.' })
    expect(await session.prompt()).toContain(ANSWER)
    session.say({ calls: [['c1', ANSWER, { answer: 'fine' }]] })
    await session.call('c1', ANSWER)
  })

  expect((await host(model(claude)).send('Say hello')).structuredOutput).toEqual({ answer: 'fine' })
  expect(claude.sessions).toHaveLength(1)
})

test('a turn left unfinished with calls of other tools starts a new query, so their results are not lost', async () => {
  const claude = fakeClaude(
    async (session) => {
      await session.prompt()
      session.say({ calls: [['c1', 'lookup', { city: 'Quito' }]] })
      await session.call('c1', 'lookup')
    },
    answers('n1', 'ok'),
  )
  const shell = host(model(claude))
  shell.agent.systemPrompt = 'Be terse.'
  await shell.agent.invoke('Number of Quito?', { structuredOutputSchema: schema, limits: { turns: 1 } })
  shell.agent.messages.push(new Message({ role: 'assistant', content: [new TextBlock('(that did not finish)')] }))

  await shell.send('Go on')

  expect(claude.sessions).toHaveLength(2)
  expect(claude.sessions[1]!.prompts[0]).toContain('Quito: 4')
})

test('an answer in text is followed by the next prompt in the same query', async () => {
  const claude = fakeClaude(async (session) => {
    await session.prompt()
    session.answer({ thinking: 'hm', text: 'Hello' })
    await session.prompt()
    session.answer({ text: 'Again' })
  })
  const bridge = model(claude)
  const first = new Message({ role: 'user', content: [new TextBlock('Hi')] })

  expect(textOf(await ask(bridge, [first]))).toBe('Hello')
  const events = await ask(bridge, [first.clone(), new Message({ role: 'assistant', content: [new TextBlock('Hello')] }), new Message({ role: 'user', content: [new TextBlock('More')] })])

  expect(textOf(events)).toBe('Again')
  expect(claude.sessions).toHaveLength(1)
  expect(claude.sessions[0]!.prompts).toEqual(['Hi', 'More'])
})

test('a reply that is not the one Claude Code gave starts a new query', async () => {
  const claude = fakeClaude(async (session) => {
    await session.prompt()
    session.answer({ text: 'Hello' })
  })
  const bridge = model(claude)
  const say = (role: 'user' | 'assistant', text: string) => new Message({ role, content: [new TextBlock(text)] })
  await ask(bridge, [say('user', 'Hi')])

  await ask(bridge, [say('user', 'Hi'), say('assistant', 'Something else'), say('user', 'More')])

  expect(claude.sessions).toHaveLength(2)
  expect(claude.sessions[1]!.prompts[0]).toContain('Something else')
})

test('a history given to a new model, as after /model, is written into its first prompt', async () => {
  const claude = fakeClaude(async (session) => {
    await session.prompt()
    session.answer({ text: 'ok' })
  })
  const history = [
    new Message({ role: 'user', content: [new TextBlock('Read a')] }),
    new Message({ role: 'assistant', content: [new ToolUseBlock({ name: 'read', toolUseId: 't1', input: { path: 'a' } })] }),
    new Message({ role: 'user', content: [new ToolResultBlock({ toolUseId: 't1', status: 'error', content: [new TextBlock('no such file')] })] }),
    new Message({ role: 'assistant', content: [new TextBlock('There is none.')] }),
    new Message({ role: 'user', content: [new TextBlock('Write it')] }),
  ]

  await ask(model(claude), history)

  const prompt = claude.sessions[0]!.prompts[0]!
  expect(prompt).toContain('<tool_result id="t1" name="read" status="error">\nno such file')
  expect(prompt.indexOf('There is none.')).toBeLessThan(prompt.indexOf('</earlier_conversation>'))
  expect(prompt.endsWith('Write it')).toBe(true)
})

test('the first prompt of a conversation is sent as it is', async () => {
  const claude = fakeClaude(async (session) => {
    await session.prompt()
    session.answer({ text: 'ok' })
  })

  await ask(model(claude), [new Message({ role: 'user', content: [new TextBlock('/etc is where?')] })])

  expect(claude.sessions[0]!.prompts).toEqual(['/etc is where?'])
  expect(claude.sessions[0]!.options.extraArgs).toEqual({ 'disable-slash-commands': null, 'thinking-display': 'summarized' })
})
