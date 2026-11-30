import * as vscode from 'vscode';

function makeId(length: number) {
  let result = '';
  const characters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  for (let i = 0; i < length; i++) {
    result += characters.charAt(Math.floor(Math.random() * characters.length));
  }
  return `[${result}]`;
}

export class HSnippetUtils {
  private placeholders: [string, string, string][];

  constructor() {
    this.placeholders = [];
  }

  tabstop(tabstop: number, placeholder?: string) {
    const id = makeId(10);

    let text = '';
    if (placeholder) {
      text = `\${${tabstop}:${placeholder}}`;
    } else {
      text = `$${tabstop}`;
    }
    this.placeholders.push([id, text, placeholder ?? '']);

    return id;
  }

  static format(value: string, utils: HSnippetUtils, inserting: boolean) {
    // Interpolation returns literal text. Expand explicit tab stops after escaping it.
    if (inserting) value = new vscode.SnippetString().appendText(value).value;
    for (const [id, text, fallback] of utils.placeholders) {
      // VS Code can add a tab stop when inserting a template. A live block refresh is a text edit.
      value = value.split(id).join(inserting ? text : fallback);
    }

    return value;
  }
}
