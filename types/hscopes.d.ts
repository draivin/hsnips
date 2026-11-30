import * as vscode from 'vscode';

/**
 * A grammar
 */

export interface IGrammar {
  /**
   * Tokenize `lineText` using previous line state `prevState`.
   */
  tokenizeLine(lineText: string, prevState: StackElement | null): ITokenizeLineResult;
}

export interface ITokenizeLineResult {
  readonly tokens: IToken[];
  /**
   * The `prevState` to be passed on to the next line tokenization.
   */
  readonly ruleStack: StackElement;
}

export interface IToken {
  startIndex: number;
  readonly endIndex: number;
  readonly scopes: string[];
}

export interface StackElement {
  _stackElementBrand: void;
  readonly depth: number;
  clone(): StackElement;
  equals(other: StackElement): boolean;
}

export interface Token {
  range: vscode.Range;
  text: string;
  scopes: string[];
}

export type ScopeLookupResult =
  | { status: 'ready'; token: Token }
  | { status: 'no-grammar' }
  | { status: 'pending' };

export interface HScopesAPI {
  getScopeAt(document: vscode.TextDocument, position: vscode.Position): Token | null;
  getScopeAtResult?(document: vscode.TextDocument, position: vscode.Position): ScopeLookupResult;
  getGrammar(scopeName: string): Promise<IGrammar | null>;
  getScopeForLanguage(language: string): string | null;
}
