import { Placeholder, SnippetParser, TextmateSnippet } from '@qualified/vscode-snippet-parser';
import { GeneratorResult } from './hsnippet';

export function getInitialTabstopContents(template: string): string[] {
  return new SnippetParser().parse(template).placeholders.map((placeholder) => placeholder.toString());
}

interface LayoutPart {
  start: number;
  end: number;
  tabstop?: number;
  block?: number;
}

function getTabstops(snippet: TextmateSnippet): LayoutPart[] {
  const tabstops: LayoutPart[] = [];
  let offset = 0;
  snippet.walk((marker) => {
    if (marker instanceof Placeholder) {
      tabstops.push({ start: offset, end: offset + snippet.fullLen(marker), tabstop: marker.index });
    }
    offset += marker.len();
    return true;
  });
  return tabstops;
}

export function getSnippetLayout([sections, blocks]: GeneratorResult) {
  const template = sections
    .map((section) => typeof section === 'string' ? section : blocks[section.block])
    .join('');
  const parser = new SnippetParser();
  const original = parser.parse(template);
  const text = original.toString();
  const nativeLayout = { template, text, parts: getTabstops(original) };
  if (blocks.length === 0) return nativeLayout;

  // The layout parser renders VS Code's placeholder syntax. Mark interpolation boundaries in
  // that layout only, so we can still locate the ranges to update after native snippet insertion.
  let separator = '\0';
  while (template.includes(separator)) separator += '\0';
  const markedTemplate = sections.map((section) => {
    if (typeof section === 'string') return section;
    const index = section.block;
    return separator + index + 's' + separator + blocks[index] + separator + index + 'e' + separator;
  }).join('');
  const parsed = parser.parse(markedTemplate);
  const markers: { offset: number; removed: number }[] = [];
  const blockRanges = new Map<number, LayoutPart>();
  let removed = 0;
  const markedText = parsed.toString().replace(
    new RegExp(separator + '(\\d+)([se])' + separator, 'g'),
    (marker: string, index: string, kind: string, offset: number) => {
      const block = Number(index);
      if (kind === 's' && !blockRanges.has(block)) {
        blockRanges.set(block, { start: offset, end: offset, block });
      }
      const range = blockRanges.get(block);
      if (kind === 'e' && range && range.start === range.end) range.end = offset;
      removed += marker.length;
      markers.push({ offset, removed });
      return '';
    }
  );

  // An escape or a placeholder spanning a block boundary can make the marked template
  // different from the native one. Only track blocks when the two layouts agree.
  if (markedText !== text || original.placeholders.length !== parsed.placeholders.length) return nativeLayout;

  let markerIndex = 0;
  function renderOffset(offset: number) {
    // Endpoints can be requested out of order for nested placeholders.
    while (markerIndex > 0 && markers[markerIndex - 1].offset >= offset) markerIndex--;
    while (markerIndex < markers.length && markers[markerIndex].offset < offset) markerIndex++;
    const marker = markers[markerIndex - 1];
    return offset - (marker?.removed ?? 0);
  }

  const tabstops = getTabstops(parsed);
  const parts: LayoutPart[] = [...tabstops, ...[...blockRanges.values()].filter((range) => {
    // A generated block that creates tab stops is part of the active native template.
    // Replacing the whole block as text would overwrite those tab stops and their edits.
    return !tabstops.some((tabstop) => tabstop.start > range.start && tabstop.start <= range.end);
  })].sort((a, b) => a.start - b.start);

  return {
    template,
    text,
    parts: parts.map((part) => ({ ...part, start: renderOffset(part.start), end: renderOffset(part.end) })),
  };
}
