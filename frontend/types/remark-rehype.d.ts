// Type declarations for remark and rehype plugins
declare module 'remark-gfm' {
  import { Plugin } from 'unified'
  const remarkGfm: Plugin
  export default remarkGfm
}

declare module 'remark-math' {
  import { Plugin } from 'unified'
  const remarkMath: Plugin
  export default remarkMath
}

declare module 'rehype-katex' {
  import { Plugin } from 'unified'
  const rehypeKatex: Plugin
  export default rehypeKatex
}

declare module 'rehype-highlight' {
  import { Plugin } from 'unified'
  const rehypeHighlight: Plugin
  export default rehypeHighlight
}

declare module 'rehype-raw' {
  import { Plugin } from 'unified'
  const rehypeRaw: Plugin
  export default rehypeRaw
}
