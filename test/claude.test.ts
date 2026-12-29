// S5: the Claude Code of the person. S6: nothing of theirs or of the project runs with it. S10: its process ends.
import { Message, TextBlock } from '@strands-agents/sdk'
import { expect, test } from 'bun:test'
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { childEnv, findClaude, ownProcess } from '../src/claude.ts'
import { ask, fakeClaude, model } from './fake-claude.ts'

async function folder(run: (path: string) => unknown) {
  const path = await mkdtemp(join(tmpdir(), 'xcb-test-'))
  try {
    await run(path)
  } finally {
    await rm(path, { recursive: true, force: true })
  }
}

test('it runs the claude of PATH, or the one in XSIDIAN_CLAUDE_PATH', () =>
  folder(async (path) => {
    const found = join(path, 'claude')
    const chosen = join(path, 'other-claude')
    for (const file of [found, chosen]) {
      await writeFile(file, '#!/bin/sh\n')
      await chmod(file, 0o755)
    }

    expect(findClaude({ PATH: path })).toBe(found)
    expect(findClaude({ PATH: path, XSIDIAN_CLAUDE_PATH: chosen })).toBe(chosen)
    // It runs in another folder, so a relative one is made whole.
    expect(findClaude({ XSIDIAN_CLAUDE_PATH: relative(process.cwd(), chosen) })).toBe(chosen)
    expect(() => findClaude({ PATH: path, XSIDIAN_CLAUDE_PATH: join(path, 'gone') })).toThrow('XSIDIAN_CLAUDE_PATH')
  }))

test('without Claude Code the first use says to install it and log in', async () => {
  const claude = fakeClaude(() => {})
  const bridge = model(claude, 'haiku', { XSIDIAN_CLAUDE_PATH: '', PATH: '' })

  await expect(ask(bridge, [new Message({ role: 'user', content: [new TextBlock('Hi')] })])).rejects.toThrow(/Install Claude Code.*log in/)

  expect(claude.sessions).toHaveLength(0)
})

test('the query runs none of the settings, tools, servers or sessions of the person', async () => {
  const claude = fakeClaude(async (session) => {
    await session.prompt()
    session.answer({ text: 'ok' })
  })
  const specs = [{ name: 'read', description: 'Reads', inputSchema: { type: 'object' as const } }]

  await ask(model(claude, 'sonnet'), [new Message({ role: 'user', content: [new TextBlock('Hi')] })], { toolSpecs: specs, systemPrompt: [new TextBlock('One.'), new TextBlock('Two.')] })

  const { options } = claude.sessions[0]!
  expect(options).toMatchObject({
    tools: [],
    allowedTools: ['mcp__xsidian__read'],
    settingSources: [],
    strictMcpConfig: true,
    persistSession: false,
    includePartialMessages: true,
    cwd: tmpdir(),
    pathToClaudeCodeExecutable: process.execPath,
    model: 'claude-sonnet-5-6[1m]',
    systemPrompt: 'One.\nTwo.',
  })
  expect(options.permissionMode).toBeUndefined()
  expect(options.env).toMatchObject({ ENABLE_CLAUDEAI_MCP_SERVERS: '0', DISABLE_AUTO_COMPACT: '1', ENABLE_TOOL_SEARCH: 'false', CLAUDE_CODE_MAX_OUTPUT_TOKENS: '128000' })
})

test('the environment is that of the person, without the marks of a Claude Code it was started from', () => {
  const inside = childEnv({ CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: 'x', ANTHROPIC_BASE_URL: 'u', DISABLE_AUTO_COMPACT: '0' }, 1000)

  expect(inside.CLAUDECODE).toBeUndefined()
  expect(inside.CLAUDE_CODE_SESSION_ID).toBeUndefined()
  expect(inside.ANTHROPIC_BASE_URL).toBe('u')
  expect(inside.DISABLE_AUTO_COMPACT).toBe('1')
  expect(childEnv({ CLAUDE_CODE_ENTRYPOINT: 'cli' }, 1000).CLAUDE_CODE_ENTRYPOINT).toBe('cli')
})

const spawned = (code: string) => ({ command: process.execPath, args: ['-e', code], env: {}, signal: new AbortController().signal })
const alive = (pid: number) => {
  try {
    return process.kill(pid, 0)
  } catch {
    return false
  }
}

test('stopping waits until the process is gone, also one that ignores the request', async () => {
  for (const code of ['setInterval(() => {}, 1000)', 'process.on("SIGTERM", () => {}); process.stdout.write("."); setInterval(() => {}, 1000)']) {
    const own = ownProcess(200)
    const child = own.spawn(spawned(code)) as import('node:child_process').ChildProcess
    if (code.includes('SIGTERM')) await new Promise((ready) => child.stdout!.once('data', ready))

    await Promise.all([own.stop(), own.stop()])

    expect(alive(child.pid!)).toBe(false)
  }
})

test('stopping what never started, or already ended, ends at once', async () => {
  await ownProcess().stop()
  const own = ownProcess()
  const child = own.spawn(spawned('')) as import('node:child_process').ChildProcess
  await new Promise((ended) => child.once('exit', ended))
  await own.stop()
  expect(() => own.spawn(spawned(''))).toThrow()
})

test('a path that is not a program says so, and what to do', () =>
  folder(async (path) => {
    const file = join(path, 'notes')
    await writeFile(file, 'x')

    for (const wrong of [path, file]) expect(() => findClaude({ XSIDIAN_CLAUDE_PATH: wrong })).toThrow(/not a program.*log in/)
  }))

test('a broken stream is not asked again without one', () => {
  expect(childEnv({}, 1).CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK).toBe('1')
})
