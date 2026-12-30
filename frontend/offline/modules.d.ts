declare module 'virtual:offline-note-template' {
  const url: string
  export default url
}
declare module 'virtual:offline-pdf-resources' {
  export const cmaps: Record<string, string>
  export const fonts: Record<string, string>
}
