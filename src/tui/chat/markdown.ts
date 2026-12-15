/**
 * Just enough Markdown for the secretary's replies to read well in a
 * terminal: headings, bullets and numbered lists, **bold**, `code` and
 * fenced code blocks. Everything else is shown as written.
 */
export type Span = { text: string; bold?: boolean; code?: boolean };

export interface RenderedLine {
  spans: Span[];
  kind: "text" | "heading" | "bullet" | "code" | "blank";
  /** For bullets and numbered items: the marker to draw, e.g. "•" or "2." */
  marker?: string;
  indent: number;
}

export function inlineSpans(text: string): Span[] {
  const spans: Span[] = [];
  const re = /(\*\*[^*]+\*\*|`[^`]+`)/g;
  let last = 0;
  for (const m of text.matchAll(re)) {
    if (m.index! > last) spans.push({ text: text.slice(last, m.index) });
    const token = m[0];
    if (token.startsWith("**")) spans.push({ text: token.slice(2, -2), bold: true });
    else spans.push({ text: token.slice(1, -1), code: true });
    last = m.index! + token.length;
  }
  if (last < text.length) spans.push({ text: text.slice(last) });
  return spans.length ? spans : [{ text: "" }];
}

export function renderMarkdown(text: string): RenderedLine[] {
  const out: RenderedLine[] = [];
  let inFence = false;
  for (const raw of text.replace(/\r\n?/g, "\n").split("\n")) {
    if (/^\s*```/.test(raw)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) {
      out.push({ kind: "code", spans: [{ text: raw, code: true }], indent: 2 });
      continue;
    }
    if (raw.trim() === "") {
      out.push({ kind: "blank", spans: [{ text: "" }], indent: 0 });
      continue;
    }
    const indent = raw.length - raw.trimStart().length;
    const line = raw.trimStart();
    const heading = /^#{1,6}\s+(.*)$/.exec(line);
    if (heading) {
      out.push({ kind: "heading", spans: inlineSpans(heading[1]!).map((s) => ({ ...s, bold: true })), indent: 0 });
      continue;
    }
    const bullet = /^[-*+]\s+(.*)$/.exec(line);
    if (bullet) {
      out.push({ kind: "bullet", marker: "•", spans: inlineSpans(bullet[1]!), indent });
      continue;
    }
    const numbered = /^(\d+[.)])\s+(.*)$/.exec(line);
    if (numbered) {
      out.push({ kind: "bullet", marker: numbered[1]!.replace(")", "."), spans: inlineSpans(numbered[2]!), indent });
      continue;
    }
    out.push({ kind: "text", spans: inlineSpans(line), indent });
  }
  // Drop blank lines at the ends and collapse runs of them.
  return out.filter((l, i, all) => l.kind !== "blank" || (i > 0 && i < all.length - 1 && all[i - 1]!.kind !== "blank"));
}
