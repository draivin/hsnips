import * as vscode from 'vscode';
import { lineRange } from './utils';
import { ContextInfo, HSnippet } from './hsnippet';
import { HScopesAPI } from '../types/hscopes';

const WHITESPACE = /\s/;

export class CompletionInfo {
  range: vscode.Range;
  completionRange: vscode.Range;
  snippet: HSnippet;
  label: string;
  groups: string[];

  constructor(snippet: HSnippet, label: string, range: vscode.Range, groups: string[]) {
    this.snippet = snippet;
    this.label = label;
    this.range = range;
    this.completionRange = new vscode.Range(range.start, range.start.translate(0, label.length));
    this.groups = groups;
  }

  toCompletionItem() {
    let completionItem = new vscode.CompletionItem(this.label);
    completionItem.range = this.range;
    completionItem.detail = this.snippet.description;
    completionItem.insertText = this.label;
    completionItem.command = {
      command: 'hsnips.expand',
      title: 'expand',
      arguments: [this],
    };

    return completionItem;
  }
}

function matchSuffixPrefix(context: string, trigger: string) {
  while (trigger.length) {
    if (context.endsWith(trigger)) return trigger;
    trigger = trigger.substring(0, trigger.length - 1);
  }

  return null;
}

function getSnippetContext(document: vscode.TextDocument, position: vscode.Position): ContextInfo | null {
  const hscopes = vscode.extensions.getExtension<HScopesAPI>('draivin.hscopes')?.exports;
  const result = hscopes?.getScopeAtResult?.(document, position);
  if (result?.status === 'ready') return { scopes: result.token.scopes };
  if (result?.status === 'no-grammar') return { scopes: [] };
  // Leave context-filtered snippets out until HyperScopes has current tokens.
  if (result?.status === 'pending') return null;

  // Older HyperScopes releases only provide the synchronous lookup.
  if (document.languageId === 'plaintext') return { scopes: [] };
  const token = hscopes?.getScopeAt(document, position);
  return token ? { scopes: token.scopes } : null;
}

export function getCompletions(
  document: vscode.TextDocument,
  position: vscode.Position,
  snippets: HSnippet[]
): CompletionInfo[] | CompletionInfo;
export function getCompletions(
  document: vscode.TextDocument,
  position: vscode.Position,
  snippets: HSnippet[],
  mode: 'automatic' | 'tab'
): CompletionInfo | undefined;
export function getCompletions(
  document: vscode.TextDocument,
  position: vscode.Position,
  snippets: HSnippet[],
  mode: 'suggest' | 'automatic' | 'tab' = 'suggest'
): CompletionInfo[] | CompletionInfo | undefined {
  const exactOnly = mode !== 'suggest';
  const line = document.getText(lineRange(0, position));
  // Walk backwards so a long token earlier on the line is never rescanned.
  let contextStart = line.length;
  while (contextStart > 0 && !WHITESPACE.test(line[contextStart - 1])) contextStart--;
  const contextRange = lineRange(contextStart, position);
  const context = line.slice(contextStart);
  let isPrecedingContextWhitespace: boolean | undefined;
  let wordContext: string | undefined;
  let longContext: string | undefined;
  let snippetContext: ContextInfo | null | undefined;
  const completions: CompletionInfo[] | undefined = exactOnly ? undefined : [];

  for (const snippet of snippets) {
    if (snippet.contextFilter) {
      if (snippetContext === undefined) {
        snippetContext = getSnippetContext(document, position);
      }
      if (!snippetContext || !snippet.contextFilter(snippetContext)) continue;
    }

    let snippetMatches = false;
    let snippetRange = contextRange;
    let prefixMatches = false;

    let matchGroups: string[] = [];
    let label = snippet.trigger;

    if (snippet.trigger) {
      let matchingPrefix = null;

      if (snippet.inword) {
        snippetMatches = context.endsWith(snippet.trigger);
        if (snippetMatches) matchingPrefix = snippet.trigger;
        else if (!exactOnly) matchingPrefix = matchSuffixPrefix(context, snippet.trigger);
      } else if (snippet.wordboundary) {
        if (wordContext === undefined) {
          const wordRange = document.getWordRangeAtPosition(position);
          wordContext = wordRange ? line.slice(wordRange.start.character) : context;
        }
        snippetMatches = wordContext == snippet.trigger;
        matchingPrefix = snippet.trigger.startsWith(wordContext) ? wordContext : null;
      } else {
        snippetMatches = context == snippet.trigger;
        matchingPrefix = snippet.trigger.startsWith(context) ? context : null;
      }

      if (snippet.beginningofline && (snippetMatches || matchingPrefix)) {
        if (isPrecedingContextWhitespace === undefined) {
          isPrecedingContextWhitespace = /^\s*$/.test(line.slice(0, contextStart));
        }
        if (!isPrecedingContextWhitespace || (matchingPrefix ?? snippet.trigger) !== context) {
          snippetMatches = false;
          matchingPrefix = null;
        }
      }

      if (matchingPrefix && (!exactOnly || snippetMatches)) {
        snippetRange = new vscode.Range(position.translate(0, -matchingPrefix.length), position);
        prefixMatches = true;
      }
    } else if (snippet.regexp) {
      let regexContext = line;

      if (snippet.multiline) {
        if (longContext === undefined) {
          let numberPrevLines = vscode.workspace
            .getConfiguration('hsnips')
            .get('multiLineContext') as number;

          longContext = document
            .getText(
              new vscode.Range(
                new vscode.Position(Math.max(position.line - numberPrevLines, 0), 0),
                position
              )
            )
            .replace(/\r/g, '');
        }

        regexContext = longContext;
      }

      let match = snippet.regexp.exec(regexContext);
      if (match) {
        const previousLineBreak = match.index === 0 ? -1 : regexContext.lastIndexOf('\n', match.index - 1);
        let charOffset = match.index - previousLineBreak - 1;
        let lineOffset = match[0].split('\n').length - 1;

        snippetRange = new vscode.Range(
          new vscode.Position(position.line - lineOffset, charOffset),
          position
        );
        snippetMatches = true;
        prefixMatches = true;
        matchGroups = Array.from(match);
        label = match[0];
      }
    }

    const shouldExpand =
      snippetMatches && (mode === 'tab' ? !snippetRange.isEmpty : snippet.automatic);
    if (!shouldExpand && (!completions || !prefixMatches)) continue;

    const completion = new CompletionInfo(snippet, label, snippetRange, matchGroups);
    if (shouldExpand) return completion;
    completions?.push(completion);
  }

  return completions;
}
