// What Claude thinks is given to the host, which shows it, and does not get in the way of going on with the query.
import { Agent, ReasoningBlock, tool } from '@strands-agents/sdk'
import { expect, test } from 'bun:test'
import { z } from 'zod'
import { fakeClaude, model, type Say } from './fake-claude.ts'

/** The blocks a real Strands agent keeps of one answer. */
async function blocksOf(say: Say) {
  const claude = fakeClaude(async (session) => {
    await session.prompt()
    session.answer(say)
  })
  const agent = new Agent({ model: model(claude), printer: false })
  await agent.invoke('Hi')
  return agent.messages.at(-1)!.content
}

test('a thought reaches the host whole and signed, before the words', async () => {
  const [thought, words, ...more] = await blocksOf({ thinking: 'They greet me', text: 'Hello' })

  expect(thought).toBeInstanceOf(ReasoningBlock)
  expect(thought).toMatchObject({ text: 'They greet me', signature: 's' })
  expect(words).toMatchObject({ type: 'textBlock', text: 'Hello' })
  expect(more).toEqual([])
})

test('a thought without its text is still told, as the host says it was hidden', async () => {
  const [thought] = await blocksOf({ thinking: '', text: 'Hello' })

  expect(thought).toBeInstanceOf(ReasoningBlock)
  expect((thought as ReasoningBlock).text ?? '').toBe('')
  expect((thought as ReasoningBlock).signature).toBe('s')
})

test('an encrypted thought reaches the host as one', async () => {
  const [thought, words] = await blocksOf({ redacted: Buffer.from('sealed').toString('base64'), text: 'Hello' })

  expect(thought).toBeInstanceOf(ReasoningBlock)
  expect(Buffer.from((thought as ReasoningBlock).redactedContent!).toString()).toBe('sealed')
  expect(words).toMatchObject({ type: 'textBlock', text: 'Hello' })
})

test('the query goes on after thoughts, through a tool and the next prompt', async () => {
  const claude = fakeClaude(async (session) => {
    await session.prompt()
    session.say({ thinking: 'I need it', calls: [['t1', 'lookup']] })
    await session.call('t1', 'lookup')
    session.answer({ thinking: 'Got it', text: 'Four' })
    await session.prompt()
    session.answer({ text: 'Bye' })
  })
  const lookup = tool({ name: 'lookup', description: 'Finds a number', inputSchema: z.object({}), callback: () => '4' })
  const agent = new Agent({ model: model(claude), tools: [lookup], printer: false })

  await agent.invoke('How many?')
  await agent.invoke('Thanks')

  expect(claude.sessions).toHaveLength(1)
  expect(claude.sessions[0]!.prompts).toEqual(['How many?', 'Thanks'])
  const thoughts = agent.messages.flatMap((message) => message.content).flatMap((block) => (block.type === 'reasoningBlock' ? [block.text] : []))
  expect(thoughts).toEqual(['I need it', 'Got it'])
})
