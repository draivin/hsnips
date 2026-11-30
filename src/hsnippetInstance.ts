import * as vscode from 'vscode';
import { DynamicRange, GrowthType, IChangeInfo } from './dynamicRange';
import { applyOffset, getWorkspaceUri } from './utils';
import { HSnippet, GeneratorResult } from './hsnippet';
import { HSnippetUtils } from './hsnippetUtils';
import { getSnippetLayout } from './snippetLayout';

enum HSnippetPartType {
  Placeholder,
  Block,
}

class HSnippetPart {
  type: HSnippetPartType;
  range: DynamicRange;
  content: string;
  id?: number;
  updates: IChangeInfo[];
  pendingText?: string;

  constructor(type: HSnippetPartType, range: DynamicRange, content: string, id?: number) {
    this.type = type;
    this.range = range;
    this.content = content;
    this.id = id;
    this.updates = [];
  }

  updateRange() {
    if (this.updates.length == 0) return;
    this.range.update(this.updates);
    this.updates = [];
  }
}

export class HSnippetInstance {
  type: HSnippet;
  matchGroups: string[];
  editor: vscode.TextEditor;
  range: DynamicRange;
  placeholderIds: number[];
  selectedPlaceholder: number;
  parts: HSnippetPart[];
  blockParts = new Map<number, HSnippetPart>();
  private placeholdersChanged = false;
  snippetString: vscode.SnippetString;

  constructor(
    type: HSnippet,
    editor: vscode.TextEditor,
    position: vscode.Position,
    matchGroups: string[]
  ) {
    this.type = type;
    this.editor = editor;
    this.matchGroups = matchGroups;
    this.selectedPlaceholder = 0;
    this.placeholderIds = [];
    const { template, text, parts } = getSnippetLayout(this.runCodeBlocks(true, [...type.initialTabstops]));
    const indentLevel = editor.document.lineAt(position.line).firstNonWhitespaceCharacterIndex;
    const offsets = new Set([text.length, ...parts.flatMap((part) => [part.start, part.end])]);
    const positions = new Map<number, vscode.Position>();
    const start = position;
    let previous = 0;
    for (const offset of [...offsets].sort((a, b) => a - b)) {
      position = applyOffset(position, text.slice(previous, offset), indentLevel);
      positions.set(offset, position);
      previous = offset;
    }
    this.parts = parts.map(({ start, end, tabstop, block }) => {
      const range = new DynamicRange(positions.get(start)!, positions.get(end)!);
      const content = text.slice(start, end);
      if (block !== undefined) {
        const part = new HSnippetPart(HSnippetPartType.Block, range, content);
        this.blockParts.set(block, part);
        return part;
      }
      if (tabstop && !this.placeholderIds.includes(tabstop)) this.placeholderIds.push(tabstop);
      return new HSnippetPart(HSnippetPartType.Placeholder, range, content, tabstop);
    });
    this.snippetString = new vscode.SnippetString(template);
    this.range = new DynamicRange(start, positions.get(text.length)!);

    this.placeholderIds.sort((a, b) => a - b);
    this.placeholderIds.push(0);
    this.selectedPlaceholder = this.placeholderIds[0];
  }

  runCodeBlocks(inserting: boolean, placeholderContents: string[]) {
    let generatorResult: GeneratorResult = [[], []];
    let hsnippetUtils = new HSnippetUtils();

    // TODO, update parser so only the block that threw the error does not expand, perhaps replace
    // the block with the error message.
    try {
      generatorResult = this.type.generator(
        new Proxy(placeholderContents, {
          get(target, key, receiver) {
            if (typeof key === 'string' && /^\d+$/.test(key)) return target[Number(key)] ?? '';
            return Reflect.get(target, key, receiver);
          },
        }),
        this.matchGroups,
        getWorkspaceUri(),
        this.editor.document.uri.toString(),
        hsnippetUtils
      );
    } catch (e: unknown) {
      if (e instanceof Error) {
        vscode.window.showWarningMessage(
          `Snippet ${this.type.description} failed to expand with error: ${e.message}`
        );
      }
    }

    generatorResult[1] = generatorResult[1].map((block) => {
      if (inserting) {
        block = block.replace(/\$/g, '\\$');
      }

      block = HSnippetUtils.format(block, hsnippetUtils, inserting);

      return block;
    });

    return generatorResult;
  }

  nextPlaceholder() {
    let currentIndex = this.placeholderIds.indexOf(this.selectedPlaceholder);
    this.selectedPlaceholder = this.placeholderIds[currentIndex + 1];
    return this.selectedPlaceholder != undefined && this.selectedPlaceholder != 0;
  }

  prevPlaceholder() {
    let currentIndex = this.placeholderIds.indexOf(this.selectedPlaceholder);
    this.selectedPlaceholder = this.placeholderIds[currentIndex - 1];
    return this.selectedPlaceholder != undefined && this.selectedPlaceholder != 0;
  }

  selectPlaceholder(selections: readonly vscode.Selection[]) {
    const selected = this.parts.filter((part) =>
      part.type === HSnippetPartType.Placeholder && selections.some((selection) => part.range.contains(selection))
    );
    if (!selected.some((part) => part.id === this.selectedPlaceholder) && selected[0]?.id !== undefined) {
      this.selectedPlaceholder = selected[0].id;
    }
  }

  debugLog() {
    let parts = this.parts;
    for (let i = 0; i < parts.length; i++) {
      let range = parts[i].range.range;
      let start = range.start;
      let end = range.end;
      console.log(
        `Tabstop ${i}: "${parts[i].content}" (${start.line}, ${start.character})..(${end.line}, ${end.character})`
      );
    }
  }

  // Track ranges for both the current snippet and its ancestors. A child snippet's
  // edit is also an edit to the active placeholder of its parent.
  update(changes: readonly vscode.TextDocumentContentChangeEvent[]) {
    const snippetUpdates: IChangeInfo[] = [];
    for (const change of changes) {
      const blockIndex = this.parts.findIndex((part) =>
        part.pendingText === change.text &&
        part.range.range.start.isEqual(change.range.start) && part.range.range.end.isEqual(change.range.end)
      );
      const ownerIndex = blockIndex >= 0 ? blockIndex : this.parts.findIndex((part) =>
        part.type === HSnippetPartType.Placeholder &&
        part.id === this.selectedPlaceholder && part.range.contains(change.range)
      );
      const owner = this.parts[ownerIndex];
      if (blockIndex >= 0) {
        owner.content = change.text;
        owner.pendingText = undefined;
      }
      const growth = owner ? GrowthType.Grow :
        (this.range.range.start.isAfterOrEqual(change.range.end) ? GrowthType.FixRight : GrowthType.FixLeft);
      snippetUpdates.push({ change, growth });
      this.parts.forEach((part, index) => {
        const enclosing = owner && part.type === HSnippetPartType.Placeholder &&
          part.range.contains(owner.range.range) &&
          !(part.range.range.start.isEqual(owner.range.range.start) &&
            part.range.range.end.isEqual(owner.range.range.end));
        const grows = index === ownerIndex || enclosing;
        if (grows && part.type === HSnippetPartType.Placeholder) this.placeholdersChanged = true;
        part.updates.push({
          change,
          growth: grows ? GrowthType.Grow
            : (owner ? index < ownerIndex : !part.range.range.end.isAfter(change.range.start))
              ? GrowthType.FixLeft
              : GrowthType.FixRight,
        });
      });
    }
    this.range.update(snippetUpdates);
    this.parts.forEach((p) => p.updateRange());
  }

  getBlockEdits(): { range: vscode.Range; text: string }[] {
    if (!this.placeholdersChanged || !this.blockParts.size) return [];
    this.placeholdersChanged = false;
    const placeholderContents = this.parts
      .filter((p) => p.type == HSnippetPartType.Placeholder)
      .map((p) => this.editor.document.getText(p.range.range));
    const blocks = this.runCodeBlocks(false, placeholderContents)[1];
    const edits = [];
    for (const [index, part] of this.blockParts) {
      const text = blocks[index];
      if (text === undefined || part.content === text) continue;
      part.pendingText = text;
      edits.push({ range: part.range.range, text });
    }
    return edits;
  }

  finishBlockEdits() {
    for (const part of this.blockParts.values()) {
      part.pendingText = undefined;
    }
  }
}
