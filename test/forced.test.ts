// S8: Claude Code cannot be forced to call a tool, so a forced turn that ends without it is asked again here.
// S9: the results of a turn are matched by the ids of its calls. S12: the tokens of a turn.
import { Message, TextBlock, ToolResultBlock, ToolUseBlock } from '@strands-agents/sdk'
import { expect, test } from 'bun:test'
import { ask, callsOf, fakeClaude, model, stopOf, textOf, usageOf } from './fake-claude.ts'

const specs = [
  { name: 'read', description: 'Reads', inputSchema: { type: 'object' as const } },
  { name: 'answer', description: 'Answers', inputSchema: { type: 'object' as const } },
]
const forced = { toolSpecs: specs, toolChoice: { tool: { name: 'answer' } } }
const hello = [new Message({ role: 'user', content: [new TextBlock('Hi')] })]
const spent = { input: 10, output: 5, cacheRead: 100, cacheWrite: 20 }

test('a forced turn that ends in text is asked again, and its tokens are added up', async () => {
  const claude = fakeClaude(async (session) => {
    expect(await session.prompt()).toContain('calling the tool answer')
    session.answer({ text: 'Hello', usage: spent })
    expect(await session.prompt()).toContain('Call the tool answer now')
    session.say({ calls: [['a', 'answer', { ok: 1 }]], usage: spent })
  })

  const events = await ask(model(claude), hello, forced)

  expect(textOf(events)).toBe('')
  expect(callsOf(events)).toEqual(['answer'])
  expect(events.filter((event) => event.type === 'modelMessageStartEvent')).toHaveLength(1)
  expect(usageOf(events)).toEqual({ inputTokens: 20, outputTokens: 10, totalTokens: 270, cacheReadInputTokens: 200, cacheWriteInputTokens: 40 })
})

test('calls of other tools are refused with the order, and the host never sees them', async () => {
  let refused: any[] = []
  const claude = fakeClaude(async (session) => {
    await session.prompt()
    session.say({ calls: [['r1', 'read'], ['r2', 'read']] })
    refused = [await session.call('r1', 'read'), await session.call('r2', 'read')]
    session.say({ calls: [['a', 'answer']] })
  })

  const events = await ask(model(claude), hello, forced)

  expect(callsOf(events)).toEqual(['answer'])
  expect(refused.map((one) => one.isError)).toEqual([true, true])
  expect(refused[0].content[0].text).toContain('Call the tool answer now')
})

test('it asks twice at most, and then gives what there is', async () => {
  const claude = fakeClaude(async (session) => {
    for (const text of ['one', 'two', 'three']) {
      await session.prompt()
      session.answer({ text })
    }
  })

  const events = await ask(model(claude), hello, forced)

  expect(textOf(events)).toBe('three')
  expect(stopOf(events)).toBe('endTurn')
  expect(claude.sessions[0]!.prompts).toHaveLength(3)
  expect(usageOf(events).outputTokens).toBe(15)
})

test('a cut answer is not asked again', async () => {
  const claude = fakeClaude(async (session) => {
    await session.prompt()
    session.say({ text: 'cu', stop: 'max_tokens' })
  })

  const events = await ask(model(claude), hello, forced)

  expect(stopOf(events)).toBe('maxTokens')
  expect(claude.sessions[0]!.prompts).toHaveLength(1)
})

const results = (...ids: string[]) =>
  new Message({ role: 'user', content: ids.map((id) => new ToolResultBlock({ toolUseId: id, status: 'success', content: [new TextBlock(`result of ${id}`)] })) })

async function turnsWithTwoCalls(script: Parameters<typeof fakeClaude>[0]) {
  const claude = fakeClaude(script)
  const bridge = model(claude)
  const first = await ask(bridge, hello, { toolSpecs: specs })
  expect(stopOf(first)).toBe('toolUse')
  const content = first.flatMap((event) => (event.start ? [new ToolUseBlock({ name: event.start.name, toolUseId: event.start.toolUseId, input: {} })] : []))
  const reply = new Message({ role: 'assistant', content })
  return { claude, bridge, history: [...hello, reply] }
}

test('calls started one at a time get their results, also when delivered before the call starts', async () => {
  let got: string[] = []
  const { bridge, history, claude } = await turnsWithTwoCalls(async (session) => {
    await session.prompt()
    session.say({ calls: [['r1', 'read'], ['r2', 'read']] })
    const one = await session.call('r1', 'read')
    // Only now does Claude Code start the second, whose result is already there.
    const two = await session.call('r2', 'read')
    got = [one, two].map((result) => result.content[0].text)
    session.answer({ text: 'done' })
  })

  const events = await ask(bridge, [...history, results('r1', 'r2')], { toolSpecs: specs })

  expect(textOf(events)).toBe('done')
  expect(got).toEqual(['result of r1', 'result of r2'])
  expect(claude.sessions).toHaveLength(1)
})

test('calls already waiting get their results, in any order, and an error stays one', async () => {
  let got: any[] = []
  const { bridge, history } = await turnsWithTwoCalls(async (session) => {
    await session.prompt()
    session.say({ calls: [['r1', 'read'], ['r2', 'read']] })
    got = await Promise.all([session.call('r2', 'read'), session.call('r1', 'read')])
    session.answer({ text: 'done' })
  })
  await Bun.sleep(5)
  const given = new Message({
    role: 'user',
    content: [
      new ToolResultBlock({ toolUseId: 'r1', status: 'error', content: [new TextBlock('no')] }),
      new ToolResultBlock({ toolUseId: 'r2', status: 'success', content: [new TextBlock('yes')] }),
    ],
  })

  await ask(bridge, [...history, given], { toolSpecs: specs })

  expect(got.map((result) => [result.content[0].text, result.isError ?? false])).toEqual([['yes', false], ['no', true]])
})

test('results of only some of the calls are not delivered: a new query starts', async () => {
  const { bridge, history, claude } = await turnsWithTwoCalls(async (session) => {
    await session.prompt()
    if (session.prompts[0] === 'Hi') session.say({ calls: [['r1', 'read'], ['r2', 'read']] })
    else session.answer({ text: 'new' })
  })

  await ask(bridge, [...history, results('r1')], { toolSpecs: specs })

  expect(claude.sessions).toHaveLength(2)
})

test('the tokens of a turn: input, cache read and written, and output', async () => {
  const claude = fakeClaude(async (session) => {
    await session.prompt()
    session.answer({ text: 'ok', usage: spent })
  })

  const events = await ask(model(claude), hello)

  // Strands adds the cache to inputTokens itself, so it is not counted in it.
  expect(usageOf(events)).toEqual({ inputTokens: 10, outputTokens: 5, totalTokens: 135, cacheReadInputTokens: 100, cacheWriteInputTokens: 20 })
})
