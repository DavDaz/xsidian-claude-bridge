// The Claude Code of the person: where it is, what it is told by its environment, and its process.
import type { SpawnOptions } from '@anthropic-ai/claude-agent-sdk'
import { spawn, type ChildProcess } from 'node:child_process'
import { accessSync, constants, statSync } from 'node:fs'
import { resolve } from 'node:path'

const INSTALL = 'Install Claude Code, run `claude` and log in with /login'

function isProgram(path: string): boolean {
  try {
    accessSync(path, constants.X_OK)
    return statSync(path).isFile()
  } catch {
    return false
  }
}

export function findClaude(env: NodeJS.ProcessEnv): string {
  const chosen = env.XSIDIAN_CLAUDE_PATH
  if (chosen) {
    // Absolute, as Claude Code is run from another folder.
    if (isProgram(chosen)) return resolve(chosen)
    throw new Error(`XSIDIAN_CLAUDE_PATH names ${chosen}, which is not a program. ${INSTALL}, or correct it`)
  }
  const found = Bun.which('claude', { PATH: env.PATH ?? '' })
  if (found) return found
  throw new Error(`Claude Code was not found. ${INSTALL}, or set XSIDIAN_CLAUDE_PATH to it`)
}

const STATUS_MS = 10_000

/** With what it is logged in. Its answer also has the address and the organization of the person, which stay here. */
function accountOf({ authMethod, subscriptionType }: { authMethod?: unknown; subscriptionType?: unknown }): string {
  if (typeof subscriptionType === 'string' && subscriptionType) return `with your ${subscriptionType} subscription`
  if (authMethod === 'claude.ai') return 'with your Claude account'
  return authMethod === 'api_key' ? 'with an API key, which is billed apart' : ''
}

/** Asks Claude Code whether the person is logged in. It calls no model. */
export async function loginStatus(env: NodeJS.ProcessEnv): Promise<{ loggedIn: boolean; detail: string }> {
  const child = Bun.spawn([findClaude(env), 'auth', 'status', '--json'], {
    env: withoutSession(env),
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'ignore',
    timeout: STATUS_MS,
  })
  const said = await new Response(child.stdout).text()
  await child.exited
  try {
    const answer = JSON.parse(said)
    // Not logged in is an error for it, so its exit code says nothing more.
    if (typeof answer.loggedIn === 'boolean') return { loggedIn: answer.loggedIn, detail: answer.loggedIn ? accountOf(answer) : '' }
  } catch {
    // Said below, without what it answered.
  }
  throw new Error('Claude Code did not say whether it is logged in: it may be too old')
}

/** What a Claude Code sets for its own children. Passed on, ours would take itself for part of that session. */
const PARENT_SESSION = [
  'CLAUDECODE', 'CLAUDE_CODE_CHILD_SESSION', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_CODE_SESSION_ATTENDED', 'CLAUDE_PID',
  'CLAUDE_EFFORT', 'TRACEPARENT', 'CLAUDE_CODE_INVOKED_SKILLS', 'CLAUDE_ENV_FILE', 'CLAUDE_CODE_ENTRYPOINT',
  'CLAUDE_AGENT_SDK_VERSION', 'CLAUDE_CODE_EXECPATH', 'CLAUDE_CODE_SSE_PORT', 'CLAUDE_CODE_MESSAGING_SOCKET',
  'CLAUDE_CODE_MESSAGING_TOKEN',
]

function withoutSession(parent: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env = { ...parent }
  if (parent.CLAUDECODE) for (const name of PARENT_SESSION) delete env[name]
  return env
}

/** The host decides what the model reads, so Claude Code adds, keeps and fetches as little as it can. */
const GUARDS = {
  ENABLE_CLAUDEAI_MCP_SERVERS: '0',
  // The host compacts. Claude Code doing it too would leave it with another history.
  DISABLE_AUTO_COMPACT: '1',
  CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
  CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1',
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  // A call waits here while the host runs the tool, which may take long, and it is not to go on without it.
  CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1',
  MCP_TOOL_TIMEOUT: '86400000',
  // Every tool up front: there is no tool to search for the others with.
  ENABLE_TOOL_SEARCH: 'false',
  // Neither a result nor a description is cut short of what the host sends.
  MAX_MCP_OUTPUT_TOKENS: '200000',
  CLAUDE_CODE_MAX_MCP_DESCRIPTION_LENGTH: '16384',
  // It would repeat a request whose stream broke without one, and what is read here is the stream.
  CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK: '1',
  // Reminders it would add to the conversation on its own.
  CLAUDE_CODE_SILENT_TURN_REMINDER: '0',
  CLAUDE_CODE_TOTAL_TOKENS_REMINDER: 'off',
}

/** The rest of the environment passes, as it may say how the person reaches Claude. */
export function childEnv(parent: NodeJS.ProcessEnv, maxTokens: number): NodeJS.ProcessEnv {
  return { ...withoutSession(parent), ...GUARDS, CLAUDE_CODE_MAX_OUTPUT_TOKENS: String(maxTokens) }
}

const GRACE_MS = 2000

async function end(child: ChildProcess | undefined, grace: number): Promise<void> {
  // Without a pid it never ran.
  if (child?.pid === undefined || child.exitCode !== null || child.signalCode !== null) return
  const exited = new Promise<void>((done) => child.once('exit', () => done()))
  child.kill('SIGTERM')
  const late = setTimeout(() => child.kill('SIGKILL'), grace)
  await exited
  clearTimeout(late)
}

/** The process of one query, started by the SDK through this so that its end can be waited for. */
export function ownProcess(grace = GRACE_MS) {
  let child: ChildProcess | undefined
  let stopping: Promise<void> | undefined
  return {
    spawn: ({ command, args, cwd, env, signal }: SpawnOptions) => {
      if (stopping || child) throw new Error('Claude Code is started once for each query')
      const started = spawn(command, args, { cwd, env, signal, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
      // What it writes there is not shown, but a full pipe would stop it.
      started.stderr.resume()
      // Without a listener, a command that cannot run would end the program.
      started.on('error', () => {})
      child = started
      return started
    },
    /** Whether it was started and is gone, though nobody ended it. */
    gone: () => child !== undefined && (child.exitCode !== null || child.signalCode !== null),
    stop: (): Promise<void> => (stopping ??= end(child, grace)),
  }
}
