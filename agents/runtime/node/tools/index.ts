import { createToolRegistry } from '../../../core/index.ts'
import { createCheckLengthTool } from './checkLength.ts'
import { createEchoTool } from './echo.ts'
import { createEditBlockTool } from './editBlock.ts'
import { createRenderCheckTool } from './renderCheck.ts'

/** Caller-bound values from the CLI input `tool_context`; tools read the keys they need. */
export type NodeToolContext = Record<string, unknown>

/** Tools the Node CLI can enable by name. Add a factory here after writing its tool file. */
export const nodeTools = createToolRegistry<NodeToolContext>({
  check_length: createCheckLengthTool,
  echo: createEchoTool,
  render_check: createRenderCheckTool,
  edit_block: createEditBlockTool,
})
