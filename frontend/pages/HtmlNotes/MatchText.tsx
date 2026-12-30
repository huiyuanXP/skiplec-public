/** Renders `text` with the first case-insensitive occurrence of `query` highlighted. */
export function MatchText({ text, query }: { text: string; query: string }): JSX.Element {
  const index = query ? text.toLocaleLowerCase().indexOf(query.toLocaleLowerCase()) : -1
  return index < 0 ? (
    <>{text}</>
  ) : (
    <>
      {text.slice(0, index)}
      <mark className="rounded-sm bg-amber-200/50 text-inherit">{text.slice(index, index + query.length)}</mark>
      {text.slice(index + query.length)}
    </>
  )
}
