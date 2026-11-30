const assert = require('node:assert/strict');
const path = require('node:path');

class Position {
  constructor(line, character) {
    this.line = line;
    this.character = character;
  }

  translate(lineDelta, characterDelta) {
    if (typeof lineDelta === 'object') {
      ({ lineDelta, characterDelta } = lineDelta);
    }
    return new Position(this.line + lineDelta, this.character + characterDelta);
  }

  with(line, character) {
    return new Position(line, character);
  }

  isEqual(other) {
    return this.line === other.line && this.character === other.character;
  }

  isBefore(other) {
    return this.line < other.line || (this.line === other.line && this.character < other.character);
  }

  isAfter(other) {
    return other.isBefore(this);
  }

  isAfterOrEqual(other) {
    return !this.isBefore(other);
  }
}

class Range {
  constructor(start, end, endLine, endCharacter) {
    this.start = start instanceof Position ? start : new Position(start, end);
    this.end = start instanceof Position ? end : new Position(endLine, endCharacter);
  }

  with(start, end) {
    return new Range(start, end);
  }

  get isEmpty() {
    return this.start.isEqual(this.end);
  }

  contains(other) {
    return !other.start.isBefore(this.start) && !other.end.isAfter(this.end);
  }
}

class Selection extends Range {
  constructor(anchor, active) {
    super(anchor, active);
    this.active = active;
  }
}

class Document {
  constructor(text = '', languageId = 'latex') {
    this.text = text;
    this.languageId = languageId;
    this.version = 1;
    this.uri = { toString: () => 'file:///test.' + languageId };
    this.textReads = 0;
    this.wordReads = 0;
  }

  lineAt(line) {
    const text = this.text.split(/\r?\n/)[line];
    return { text, firstNonWhitespaceCharacterIndex: text.search(/\S|$/) };
  }

  offsetAt(position) {
    const lines = this.text.split('\n');
    let offset = 0;
    for (let i = 0; i < position.line; i++) offset += lines[i].length + 1;
    return offset + Math.min(position.character, this.lineAt(position.line).text.length);
  }

  positionAt(offset) {
    const lines = this.text.split('\n');
    let line = 0;
    while (line < lines.length - 1 && offset > lines[line].length) {
      offset -= lines[line].length + 1;
      line++;
    }
    return new Position(line, offset);
  }

  getText(range) {
    this.textReads++;
    return range ? this.text.slice(this.offsetAt(range.start), this.offsetAt(range.end)) : this.text;
  }

  getWordRangeAtPosition(position) {
    this.wordReads++;
    for (const match of this.lineAt(position.line).text.matchAll(/\w+/g)) {
      const end = match.index + match[0].length;
      if (match.index <= position.character && position.character <= end) {
        return new Range(position.line, match.index, position.line, end);
      }
    }
  }
}

class Editor {
  constructor(document, onChange) {
    this.document = document;
    this.onChange = onChange;
    this.editCalls = [];
    this.insertions = [];
    const end = document.positionAt(document.text.length);
    this.selections = [new Selection(end, end)];
  }

  get selection() {
    return this.selections[0];
  }

  change(changes) {
    const recorded = changes.map(({ range, text }) => {
      const rangeOffset = this.document.offsetAt(range.start);
      return { range, text, rangeOffset, rangeLength: this.document.offsetAt(range.end) - rangeOffset };
    });
    const ordered = [...recorded].sort((a, b) => b.rangeOffset - a.rangeOffset);

    for (const { rangeOffset, rangeLength, text } of ordered) {
      this.document.text = this.document.text.slice(0, rangeOffset) + text +
        this.document.text.slice(rangeOffset + rangeLength);
    }
    this.document.version++;
    this.onChange({ document: this.document, contentChanges: recorded });
  }

  edit(apply) {
    const changes = [];
    const replace = (range, text) => changes.push({ range, text });
    apply({ replace, delete: (range) => replace(range, '') });
    this.editCalls.push(changes);
    return Promise.resolve().then(() => {
      if (changes.length) this.change(changes);
      return true;
    });
  }

  insertSnippet(snippet, position) {
    this.insertions.push(snippet.value);
    // The fixtures use bare tab stops, which initially insert no text.
    const text = snippet.value.replace(/\$\d+|\$\{\d+\}/g, '');
    return Promise.resolve().then(() => {
      this.change([{ range: new Range(position, position), text }]);
      return true;
    });
  }
}

function createHost() {
  const storagePath = path.resolve('test-global-storage');
  const snippetsPath = path.join(storagePath, 'hsnips');
  const commands = new Map();
  const changeListeners = [];
  const saveListeners = [];
  const visibleEditorListeners = [];
  const ignore = () => ({ dispose() {} });
  const subscribe = (listeners) => (callback) => {
    listeners.push(callback);
    return { dispose: () => listeners.splice(listeners.indexOf(callback), 1) };
  };
  const registerCommand = (name, callback) => {
    commands.set(name, callback);
    return { dispose: () => commands.delete(name) };
  };

  const host = {
    context: { globalStorageUri: { fsPath: storagePath }, subscriptions: [] },
    files: {},
    diagnostics: new Map(),
    warnings: [],
    scopes: ['text.tex.latex'],
    scopeReads: 0,
    scopeResult: undefined,
    cachedScopeReads: 0,
    multiLineContext: 20,
    provider: undefined,
    vscode: {
      Position,
      Range,
      Selection,
      Uri: { file: (fsPath) => ({ fsPath }) },
      Diagnostic: class {
        constructor(range, message) {
          this.range = range;
          this.message = message;
        }
      },
      CompletionItem: class {
        constructor(label) { this.label = label; }
      },
      SnippetString: class {
        constructor(value = '') { this.value = value; }
        appendText(value) {
          this.value += value.replace(/[\\$}]/g, '\\$&');
          return this;
        }
      },
      commands: {
        registerCommand,
        registerTextEditorCommand: registerCommand,
        executeCommand: (name, ...args) => commands.get(name)?.(...args),
      },
      extensions: {
        getExtension(id) {
          assert.equal(id, 'draivin.hscopes');
          return {
            activate: () => Promise.resolve(),
            exports: {
              getScopeAtResult: host.scopeResult === undefined ? undefined : () => {
                host.cachedScopeReads++;
                return host.scopeResult;
              },
              getScopeAt() {
                host.scopeReads++;
                return host.scopes === null ? null : { scopes: host.scopes };
              },
            },
          };
        },
      },
      languages: {
        createDiagnosticCollection() {
          return {
            clear: () => host.diagnostics.clear(),
            set(entries) {
              for (const [uri, diagnostics] of entries) host.diagnostics.set(uri.fsPath, diagnostics);
            },
            dispose: () => host.diagnostics.clear(),
          };
        },
        registerCompletionItemProvider(_, provider) {
          host.provider = provider;
          return { dispose: () => { host.provider = undefined; } };
        },
      },
      window: {
        activeTextEditor: undefined,
        showWarningMessage: (message) => { host.warnings.push(message); },
        onDidChangeActiveTextEditor: ignore,
        onDidChangeVisibleTextEditors: subscribe(visibleEditorListeners),
        onDidChangeTextEditorSelection: ignore,
      },
      workspace: {
        getConfiguration: () => ({
          get: (key) => key === 'multiLineContext' ? host.multiLineContext : null,
        }),
        onDidChangeTextDocument: subscribe(changeListeners),
        onDidSaveTextDocument: subscribe(saveListeners),
      },
    },
    fs: {
      existsSync: (file) => file === snippetsPath,
      readdirSync(dir) {
        assert.equal(dir, snippetsPath);
        return Object.keys(host.files);
      },
      readFileSync(file) {
        assert.equal(path.dirname(file), snippetsPath);
        return host.files[path.basename(file)];
      },
    },
    editor(text, languageId) {
      const editor = new Editor(new Document(text, languageId), (event) => {
        for (const listener of changeListeners) listener(event);
      });
      host.vscode.window.activeTextEditor = editor;
      return editor;
    },
    save(document) {
      for (const listener of saveListeners) listener(document);
    },
    close() {
      for (const listener of visibleEditorListeners) listener([]);
      for (const subscription of host.context.subscriptions.splice(0)) subscription.dispose();
      host.vscode.window.activeTextEditor = undefined;
    },
  };

  return host;
}

module.exports = { createHost, Document, Position, Range };
