// The tools of the host, served to Claude Code by an MCP server in this process. It runs none: each call waits until
// the host gives its result. The flattening is adapted from pi-claude-bridge (MIT, Eli Dickinson).
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { CallToolRequestSchema, ListToolsRequestSchema, type CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import type { ToolSpec } from '@strands-agents/sdk'

export const SERVER = 'xsidian'
/** How Claude Code names the tools of this server. */
export const PREFIX = `mcp__${SERVER}__`

const STOPPED: CallToolResult = { content: [{ type: 'text', text: 'Stopped.' }], isError: true }

type Schema = Record<string, unknown>
const isRecord = (value: unknown): value is Schema => typeof value === 'object' && value !== null && !Array.isArray(value)

function resolved(branch: unknown, root: Schema): unknown {
  if (!isRecord(branch) || typeof branch.$ref !== 'string') return branch
  const [, group, name] = /^#\/(\$defs|definitions)\/([^/]+)$/.exec(branch.$ref) ?? []
  const defs = group ? root[group] : undefined
  return (name && isRecord(defs) ? defs[name] : undefined) ?? branch
}

/**
 * Claude Code drops a tool whose schema has anyOf, oneOf or allOf at its top. Such a tool is offered as one object
 * with every property, and the lost rule is told in its description. The host still checks the whole schema.
 */
function flat(schema: Schema): { schema: Schema; rule?: string } {
  const { anyOf, oneOf, allOf, ...rest } = schema
  if (!anyOf && !oneOf && !allOf) return { schema: { type: 'object', ...schema } }

  const branches = (list: unknown) => (Array.isArray(list) ? list.map((branch) => resolved(branch, schema)).filter(isRecord) : [])
  const all = [schema, ...[anyOf, oneOf, allOf].flatMap(branches)]
  const properties: Schema = {}
  for (const branch of all) {
    for (const [key, value] of Object.entries(isRecord(branch.properties) ? branch.properties : {})) properties[key] ??= value
  }
  const required = [schema, ...branches(allOf)].flatMap((branch) => (Array.isArray(branch.required) ? branch.required : []))

  const groups = branches(oneOf ?? anyOf).map((branch) => {
    const keys = Array.isArray(branch.required) && branch.required.length ? branch.required : Object.keys(isRecord(branch.properties) ? branch.properties : {})
    return `(${keys.join(', ')})`
  })
  const rule = groups.length
    ? `Input constraint: provide parameters for ${oneOf ? 'exactly' : 'at least'} one of: ${[...new Set(groups)].join(' or ')}.`
    : 'Input constraint: all listed parameters apply together.'

  delete rest.required
  return { schema: { ...rest, type: 'object', properties, ...(required.length ? { required: [...new Set(required)] } : {}) }, rule }
}

function listed({ name, description, inputSchema }: ToolSpec) {
  const { schema, rule } = flat((inputSchema ?? {}) as Schema)
  return { name, description: [rule, description].filter(Boolean).join('\n\n'), inputSchema: schema }
}

export function createToolServer(specs: ToolSpec[]) {
  const waiting = new Map<string, (result: CallToolResult) => void>()
  /** Results of calls not started yet: Claude Code may start them one at a time. */
  const ready = new Map<string, CallToolResult>()
  let closed = false
  // Without McpServer.registerTool, which takes only Zod and would lose what is nested in a JSON Schema.
  const instance = new McpServer({ name: SERVER, version: '1.0.0' }, { capabilities: { tools: {} } })

  instance.server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: specs.map(listed) }) as never)
  instance.server.setRequestHandler(CallToolRequestSchema, (request, { signal }) => {
    // Claude Code says which tool_use a call is of. The order of the calls does not.
    const id = request.params._meta?.['claudecode/toolUseId']
    if (typeof id !== 'string') throw new Error('The call does not say which tool use it is of')
    if (closed) return STOPPED
    const early = ready.get(id)
    if (early) {
      ready.delete(id)
      return early
    }
    return new Promise<CallToolResult>((resolve) => {
      waiting.set(id, resolve)
      // Claude Code gave the call up, as after an interrupt.
      signal.addEventListener('abort', () => (waiting.delete(id), resolve(STOPPED)), { once: true })
    })
  })

  return {
    instance,
    deliver(id: string, result: CallToolResult) {
      const resolve = waiting.get(id)
      if (!resolve) return void ready.set(id, result)
      waiting.delete(id)
      resolve(result)
    },
    close() {
      closed = true
      for (const resolve of waiting.values()) resolve(STOPPED)
      waiting.clear()
      ready.clear()
    },
  }
}
