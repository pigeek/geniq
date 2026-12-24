/** What a channel's row says about it. Deep in the tree there is little room: it goes on in the next line, between two items and never inside one. */
export function AllocSummary({ items }: { items: (string | false | undefined)[] }) {
  return <span className="alloc-summary">{items.filter(Boolean).map((item) => String(item).replaceAll(" ", "\u00a0")).join("\u00a0· ")}</span>;
}
