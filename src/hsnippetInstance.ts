import * as vscode from 'vscode';
import { DynamicRange, GrowthType, IChangeInfo } from './dynamicRange';
import { applyOffset, getWorkspaceUri } from './utils';
import { HSnippet, GeneratorResult } from './hsnippet';
import { HSnippetUtils } from './hsnippetUtils';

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
  blockParts: HSnippetPart[];
  blockChanged: boolean;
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
    this.blockChanged = false;

    let generatorResult = this.runCodeBlocks(true);

    // For a lack of creativity, I'm referring to the parts of the array that are returned by the
    // snippet function as 'sections', and the result of the interpolated javascript in the snippets
    // are referred to as 'blocks', as in code blocks.
    let [sections, blocks] = generatorResult;

    this.parts = [];
    this.blockParts = [];

    let start = position;
    let snippetString = '';
    const indentLevel = editor.document.lineAt(position.line).firstNonWhitespaceCharacterIndex;

    for (let section of sections) {
      let rawSection = section;

      if (typeof rawSection != 'string') {
        let block = blocks[rawSection.block];
        let endPosition = applyOffset(position, block, indentLevel);
        let range = new DynamicRange(position, endPosition);

        let part = new HSnippetPart(HSnippetPartType.Block, range, block);
        this.parts.push(part);
        this.blockParts.push(part);

        snippetString += block;
        position = endPosition;
        continue;
      }

      snippetString += rawSection;

      // TODO: Handle snippets with default content in a placeholder.
      let PLACEHOLDER_REGEX = /\$(\d+)|\$\{(\d+)\}/;
      let match;
      while ((match = PLACEHOLDER_REGEX.exec(rawSection))) {
        let text = rawSection.substring(0, match.index);
        position = applyOffset(position, text, indentLevel);
        let range = new DynamicRange(position, position);

        let placeholderId = Number(match[1] || match[2]);
        if (!this.placeholderIds.includes(placeholderId)) this.placeholderIds.push(placeholderId);
        this.parts.push(new HSnippetPart(HSnippetPartType.Placeholder, range, '', placeholderId));

        rawSection = rawSection.substring(match.index + match[0].length);
      }

      position = applyOffset(position, rawSection, indentLevel);
    }

    this.snippetString = new vscode.SnippetString(snippetString);
    this.range = new DynamicRange(start, position);

    this.placeholderIds.sort();
    if (this.placeholderIds[0] == 0) this.placeholderIds.shift();
    this.placeholderIds.push(0);
    this.selectedPlaceholder = this.placeholderIds[0];
  }

  runCodeBlocks(stripDollars = true, placeholderContents?: string[]) {
    let generatorResult: GeneratorResult = [[], []];
    let hsnippetUtils = new HSnippetUtils();

    // TODO, update parser so only the block that threw the error does not expand, perhaps replace
    // the block with the error message.
    try {
      generatorResult = this.type.generator(
        new Proxy(placeholderContents || [], {
          get(target, key) {
            let index = Number(key);
            if (target[index]) return target[index];
            else return '';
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
      if (stripDollars) {
        block = block.replace(/\$/g, '\\$');
      }

      block = HSnippetUtils.format(block, hsnippetUtils);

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

  // Updates the location of all the placeholder blocks and code blocks, and if any change happened
  // to the placeholder blocks then run the generator function again with the updated values so the
  // code blocks are updated.
  update(changes: readonly vscode.TextDocumentContentChangeEvent[]) {
    let ordChanges = [...changes];
    ordChanges.sort((a, b) => {
      if (a.range.end.isBefore(b.range.end)) return -1;
      else if (a.range.end.isEqual(b.range.end)) return 0;
      else return 1;
    });

    let changedPlaceholders = [];
    let currentPart = 0;

    // Expand ranges from left to right, preserving relative part positions.
    for (let change of ordChanges) {
      if (!change) continue;

      let part = this.parts[currentPart];

      while (currentPart < this.parts.length) {
        if (part.range.range.end.isAfterOrEqual(change.range.end)) {
          break;
        }

        currentPart++;
        part = this.parts[currentPart];
      }

      if (currentPart >= this.parts.length) break;

      while (part.range.contains(change.range)) {
        if (
          (part.type == HSnippetPartType.Placeholder &&
            part.id == this.selectedPlaceholder &&
            !this.blockChanged) ||
          (part.type == HSnippetPartType.Block && this.blockChanged && part.content == change.text)
        ) {
          if (part.type == HSnippetPartType.Placeholder) changedPlaceholders.push(part);
          part.updates.push({ change, growth: GrowthType.Grow });
          currentPart++;
          part = this.parts[currentPart];
          break;
        }

        currentPart++;
        part = this.parts[currentPart];
      }

      for (let i = currentPart; i < this.parts.length; i++) {
        this.parts[i].updates.push({ change, growth: GrowthType.FixRight });
      }
    }

    this.range.update(ordChanges.map((c) => ({ change: c, growth: GrowthType.Grow })));
    this.parts.forEach((p) => p.updateRange());

    if (this.blockChanged) this.blockChanged = false;
    if (!changedPlaceholders.length || !this.blockParts.length) return;

    changedPlaceholders.forEach((p) => (p.content = this.editor.document.getText(p.range.range)));
    let placeholderContents = this.parts
      .filter((p) => p.type == HSnippetPartType.Placeholder)
      .map((p) => p.content);

    let blocks = this.runCodeBlocks(false, placeholderContents)[1];

    const replacements: { part: HSnippetPart; content: string }[] = [];
    for (let i = 0; i < blocks.length; i++) {
      const part = this.blockParts[i];
      if (blocks[i] !== part.content) replacements.push({ part, content: blocks[i] });
    }
    if (!replacements.length) return;

    this.blockChanged = true;
    this.editor.edit((edit) => {
      for (const { part, content } of replacements) {
        edit.replace(part.range.range, content);
      }
    });

    for (const { part, content } of replacements) part.content = content;
  }
}
