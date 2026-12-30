// S3 and S4: the tools of the host over MCP, and what the package registers.
import { Model } from '@strands-agents/sdk'
import { expect, test } from 'bun:test'
import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import extension from '../src/index.ts'
import manifest from '../package.json'
import sdk from '../node_modules/@anthropic-ai/claude-agent-sdk/package.json'
import { Message, TextBlock } from '@strands-agents/sdk'
import { ask, fakeClaude, model } from './fake-claude.ts'

test('the provider claude, with opus, sonnet and haiku, and a new model each time', async () => {
  const providers: any[] = []
  await extension({ Model, provider: (given: unknown) => void providers.push(given) })

  const [{ id, models, create }] = providers
  expect(id).toBe('claude')
  expect(models.map((one: any) => [one.id, one.contextWindow, one.maxTokens])).toEqual([
    ['opus', 1_000_000, 128_000],
    ['sonnet', 1_000_000, 128_000],
    ['haiku', 1_000_000, 128_000],
  ])
  const made = create('opus')
  expect(made).toBeInstanceOf(Model)
  expect(create('opus')).not.toBe(made)
  made.updateConfig({ contextWindowLimit: 50_000 })
  expect(made.getConfig()).toMatchObject({ modelId: 'opus', contextWindowLimit: 50_000, maxTokens: 128_000 })
})

test('its login is the one of Claude Code, and it takes no secret', async () => {
  const providers: any[] = []
  await extension({ Model, provider: (given: unknown) => void providers.push(given) })

  const { login } = providers[0]
  expect(Object.keys(login).sort()).toEqual(['how', 'name', 'status'])
  expect(login.name).toBe('Anthropic (Claude Code)')
  expect(login.how).toContain('claude auth login')
})

test('the tools are offered with their schemas, flat at the top, which Claude Code needs', async () => {
  const claude = fakeClaude(async (session) => {
    await session.prompt()
    session.answer({ text: 'ok' })
  })
  const nested = { type: 'object', properties: { edits: { type: 'array', items: { anyOf: [{ const: 'a' }] } } }, required: ['edits'] }
  const either = { $defs: { a: { properties: { a: { type: 'string' } }, required: ['a'] } }, anyOf: [{ $ref: '#/$defs/a' }, { properties: { b: { type: 'number' } }, required: ['b'] }] }

  await ask(model(claude), [new Message({ role: 'user', content: [new TextBlock('Hi')] })], {
    toolSpecs: [
      { name: 'edit', description: 'Edits', inputSchema: nested as never },
      { name: 'pick', description: 'Picks', inputSchema: either as never },
      { name: 'none', description: 'Nothing' },
    ],
  })

  const [edit, pick, none] = await claude.sessions[0]!.tools()
  expect(edit).toMatchObject({ name: 'edit', description: 'Edits', inputSchema: nested })
  expect(pick!.inputSchema).toMatchObject({ type: 'object', properties: { a: { type: 'string' }, b: { type: 'number' } } })
  expect(pick!.inputSchema).not.toHaveProperty('anyOf')
  expect(pick!.description).toContain('at least one of: (a) or (b)')
  expect(none!.inputSchema).toEqual({ type: 'object' })
})

test('Strands is only imported for its types, as the host gives the class', async () => {
  const root = join(import.meta.dir, '..', 'src')
  for (const file of (await readdir(root)).filter((name) => name.endsWith('.ts'))) {
    const imports = (await Bun.file(join(root, file)).text()).split('\n').filter((line) => line.includes("'@strands-agents/sdk'"))
    for (const line of imports) expect(line).toStartWith('import type ')
  }
})

test('every binary the Agent SDK would download is replaced by the empty package', () => {
  expect(Object.keys(manifest.overrides).sort()).toEqual(Object.keys(sdk.optionalDependencies).sort())
  expect(manifest.dependencies['@anthropic-ai/claude-agent-sdk']).toBe(sdk.version)
})
