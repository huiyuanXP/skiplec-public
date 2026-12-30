import type { AgentTool, AgentToolResult } from '@mariozechner/pi-agent-core'
import type { TUnsafe } from 'typebox'
import type {
  createOperationClient,
  OperationDefinition,
  OperationInput,
  OperationName,
  OperationOutput,
} from '../../sdk/ts/client/src/client.ts'

/** Builds one tool; `context` carries caller-bound values (resource scope, file paths) the model never controls. */
export type ToolFactory<Context> = (context: Context) => AgentTool

export interface ToolRegistry<Context> {
  names(): string[]
  /** Build the named tools in order; an unknown name throws. */
  resolve(names: readonly string[], context: Context): AgentTool[]
}

/** Register tool factories by the tool name the model sees. */
export function createToolRegistry<Context>(factories: Record<string, ToolFactory<Context>>): ToolRegistry<Context> {
  return {
    names: () => Object.keys(factories),
    resolve: (names, context) =>
      names.map((name) => {
        const factory = Object.prototype.hasOwnProperty.call(factories, name) ? factories[name] : undefined
        if (!factory) throw new Error(`Unknown agent tool: ${name}`)
        const tool = factory(context)
        if (tool.name !== name) throw new Error(`Agent tool registered as ${name} is named ${tool.name}`)
        return tool
      }),
  }
}

type OperationClient = ReturnType<typeof createOperationClient>

export interface OperationToolOptions<N extends OperationName, TBound extends Partial<OperationInput<N>>, TDetails> {
  readonly name: string
  readonly label: string
  readonly bound: TBound
  readonly toResult: (output: OperationOutput<N>) => AgentToolResult<TDetails>
}

type SchemaObject = Record<string, unknown>

function collectDefRefs(value: unknown, refs: Set<string>): void {
  if (Array.isArray(value)) {
    for (const item of value) collectDefRefs(item, refs)
    return
  }
  if (!value || typeof value !== 'object') return
  for (const [key, child] of Object.entries(value)) {
    if (key === '$ref' && typeof child === 'string' && child.startsWith('#/$defs/')) {
      refs.add(child.slice('#/$defs/'.length))
    } else if (key !== '$defs') {
      collectDefRefs(child, refs)
    }
  }
}

function pruneUnreferencedDefs(schema: SchemaObject): void {
  const defs = schema.$defs
  if (!defs || typeof defs !== 'object' || Array.isArray(defs)) return
  const definitions = defs as SchemaObject
  const reachable = new Set<string>()
  const pending: unknown[] = [schema]
  while (pending.length > 0) {
    const refs = new Set<string>()
    collectDefRefs(pending.pop(), refs)
    for (const ref of refs) {
      if (reachable.has(ref)) continue
      reachable.add(ref)
      if (ref in definitions) pending.push(definitions[ref])
    }
  }
  for (const name of Object.keys(definitions)) {
    if (!reachable.has(name)) delete definitions[name]
  }
  if (Object.keys(definitions).length === 0) delete schema.$defs
}

export function operationParameters(inputSchema: Record<string, unknown>, boundKeys: readonly string[]): SchemaObject {
  const schema = structuredClone(inputSchema) as SchemaObject
  if (Array.isArray(schema.required)) {
    const required = schema.required.filter((key) => !boundKeys.includes(String(key)))
    if (required.length === 0) delete schema.required
    else schema.required = required
  }
  const properties = schema.properties
  if (properties && typeof properties === 'object' && !Array.isArray(properties)) {
    for (const key of boundKeys) delete (properties as SchemaObject)[key]
  }
  pruneUnreferencedDefs(schema)
  return schema
}

/** Builds a tool from an Operation definition; caller-bound inputs are hidden from the model and always win. */
export function createOperationTool<N extends OperationName, TBound extends Partial<OperationInput<N>>, TDetails>(
  client: Pick<OperationClient, 'call'>,
  definition: OperationDefinition<N>,
  options: OperationToolOptions<N, TBound, TDetails>,
): AgentTool<TUnsafe<Omit<OperationInput<N>, keyof TBound>>, TDetails> {
  const bound = options.bound
  const parameters = operationParameters(definition.inputSchema, Object.keys(bound))
  return {
    name: options.name,
    label: options.label,
    description: definition.description,
    parameters: parameters as unknown as TUnsafe<Omit<OperationInput<N>, keyof TBound>>,
    execute: async (_toolCallId, params, signal) => {
      const input = { ...params, ...bound } as OperationInput<N>
      const output = await client.call(definition.name, input, { signal })
      return options.toResult(output)
    },
  }
}
