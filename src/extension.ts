import * as vscode from 'vscode';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync } from 'fs';
import * as path from 'path';
import openExplorer = require('open-file-explorer');
import { HSnippet } from './hsnippet';
import { HSnippetInstance } from './hsnippetInstance';
import { parse } from './parser';
import { getOldGlobalSnippetDir, getSnippetDirInfo, SnippetDirType } from './utils';
import { getCompletions, CompletionInfo } from './completion';
import { COMPLETIONS_TRIGGERS } from './consts';

interface LanguageSnippets {
  all: HSnippet[];
  automatic: HSnippet[];
  manual: HSnippet[];
}

const SNIPPETS_BY_LANGUAGE = new Map<string, LanguageSnippets>();
const SNIPPET_STACK: HSnippetInstance[] = [];

let insertingSnippet = false;
let refreshingBlocks = false;

function dropEditorSnippets(editor: vscode.TextEditor) {
  for (let index = SNIPPET_STACK.length - 1; index >= 0; index--) {
    if (SNIPPET_STACK[index].editor === editor) SNIPPET_STACK.splice(index, 1);
  }
}

function getActiveSnippet(editor: vscode.TextEditor) {
  return SNIPPET_STACK.find((instance) =>
    instance.editor === editor && instance.range.contains(editor.selection)
  );
}

async function refreshSnippetBlocks(editor: vscode.TextEditor) {
  if (!SNIPPET_STACK.length || insertingSnippet || refreshingBlocks) return;
  const instances = SNIPPET_STACK.filter((instance) => instance.editor === editor);
  const edits = instances.flatMap((instance) => instance.getBlockEdits());
  if (!edits.length) return;
  refreshingBlocks = true;
  try {
    await editor.edit(
      (edit) => { for (const { range, text } of edits) edit.replace(range, text); },
      { undoStopBefore: false, undoStopAfter: false }
    );
  } finally {
    for (const instance of instances) instance.finishBlockEdits();
    refreshingBlocks = false;
  }
  // A refreshed block in a child snippet can also change an ancestor's tab stop.
  await refreshSnippetBlocks(editor);
}

function getLanguageSnippets(document: vscode.TextDocument) {
  return SNIPPETS_BY_LANGUAGE.get(document.languageId.toLowerCase()) ?? SNIPPETS_BY_LANGUAGE.get('all');
}

function updateTabContext(editor = vscode.window.activeTextEditor) {
  return vscode.commands.executeCommand(
    'setContext',
    'hsnips.hasSnippets',
    !!editor && !!getLanguageSnippets(editor.document)?.manual.length
  );
}

async function loadSnippets(context: vscode.ExtensionContext) {
  SNIPPETS_BY_LANGUAGE.clear();
  const snippetsByLanguage = new Map<string, HSnippet[]>();

  const snippetDirInfo = getSnippetDirInfo(context);
  if (snippetDirInfo === null) {
    updateTabContext();
    return;
  }

  const snippetDirPath = snippetDirInfo.path;

  if (!existsSync(snippetDirPath)) {
    mkdirSync(snippetDirPath, { recursive: true });
  }

  for (let file of readdirSync(snippetDirPath)) {
    if (path.extname(file).toLowerCase() != '.hsnips') continue;

    let filePath = path.join(snippetDirPath, file);
    let fileData = readFileSync(filePath, 'utf8');

    let language = path.basename(file, '.hsnips').toLowerCase();

    snippetsByLanguage.set(language, parse(fileData));
  }

  let globalSnippets = snippetsByLanguage.get('all');
  if (globalSnippets) {
    for (let [language, snippetList] of snippetsByLanguage) {
      if (language != 'all') snippetList.push(...globalSnippets);
    }
  }

  // Sort snippets by descending priority.
  for (const [language, snippetList] of snippetsByLanguage) {
    snippetList.sort((a, b) => b.priority - a.priority);
    SNIPPETS_BY_LANGUAGE.set(language, {
      all: snippetList,
      automatic: snippetList.filter((snippet) => snippet.automatic),
      manual: snippetList.filter((snippet) => !snippet.automatic),
    });
  }
  updateTabContext();
}

// This function may be called after a snippet expansion, in which case the original text was
// replaced by the snippet label, or it may be called directly, as in the case of an automatic
// expansion. Depending on which case it is, we have to delete a different editor range before
// triggering the real hsnip expansion.
export async function expandSnippet(
  completion: CompletionInfo,
  editor: vscode.TextEditor,
  snippetExpansion = false,
  matches = [completion]
) {
  if (insertingSnippet) return false;
  let snippetInstance = new HSnippetInstance(
    completion.snippet,
    editor,
    completion.range.start,
    completion.groups
  );

  const ranges = matches.map((match) => snippetExpansion ? match.completionRange : match.range);
  const nested = SNIPPET_STACK.some((instance) =>
    instance.editor === editor && ranges.every((range) => instance.range.contains(range))
  );
  if (!nested && ranges.length > 1) return false;
  insertingSnippet = true;
  try {
    if (nested && snippetInstance.snippetString.value) {
      // FIXME: Use TextEditor.insertSnippet once microsoft/vscode#322010 is fixed in supported
      // versions. The editor action merges its template into the active snippet session.
      if (vscode.window.activeTextEditor !== editor) return false;
      const selections = editor.selections;
      editor.selections = ranges.map((range) => new vscode.Selection(range.start, range.end));
      const version = editor.document.version;
      await vscode.commands.executeCommand('editor.action.insertSnippet', {
        snippet: snippetInstance.snippetString.value,
      });
      if (editor.document.version === version) {
        editor.selections = selections;
        return false;
      }
    } else {
      // Keep trigger deletion separate for VSCodeVim compatibility. See #28 and #36.
      const deleted = await editor.edit(
        (edit) => { for (const range of ranges) edit.delete(range); },
        { undoStopAfter: false, undoStopBefore: !snippetExpansion }
      );
      if (!deleted) return false;
      if (snippetInstance.snippetString.value) {
        const inserted = await editor.insertSnippet(snippetInstance.snippetString, completion.range.start, {
          undoStopAfter: false,
          undoStopBefore: false,
        });
        if (!inserted) return false;
      }
    }

    if (!nested) dropEditorSnippets(editor);
    if (snippetInstance.selectedPlaceholder !== 0) SNIPPET_STACK.unshift(snippetInstance);
    return true;
  } finally {
    insertingSnippet = false;
    void refreshSnippetBlocks(editor);
  }
}

function getMatchingCompletions(
  document: vscode.TextDocument,
  positions: readonly vscode.Position[],
  snippets: HSnippet[],
  mode: 'automatic' | 'tab'
) {
  const matches = positions.map((position) => getCompletions(document, position, snippets, mode));
  const first = matches[0];
  if (!first) return undefined;
  // VS Code needs a common template for the selections of a mirrored placeholder.
  if (!matches.every((match) =>
    match?.snippet === first.snippet &&
    match.groups.length === first.groups.length &&
    match.groups.every((group, index) => group === first.groups[index])
  )) return undefined;
  return matches as CompletionInfo[];
}

function getEditedPositions(document: vscode.TextDocument, changes: readonly vscode.TextDocumentContentChangeEvent[]) {
  let delta = 0;
  return [...changes].sort((a, b) => a.rangeOffset - b.rangeOffset).map((change) => {
    const position = document.positionAt(change.rangeOffset + delta + change.text.length);
    delta += change.text.length - change.rangeLength;
    return position;
  });
}

export function activate(context: vscode.ExtensionContext) {
  vscode.extensions.getExtension('draivin.hscopes')?.activate();

  // migrating from the old, hardcoded directory to the new one. TODO: remove this at some point
  const oldGlobalSnippetDir = getOldGlobalSnippetDir();
  if (existsSync(oldGlobalSnippetDir)) {
    // only the global directory needs to be migrated, which is why `ignoreWorkspace` is set to `true` here
    const newSnippetDirInfo = getSnippetDirInfo(context, { ignoreWorkspace: true });

    if (newSnippetDirInfo.type == SnippetDirType.Global) {
      mkdirSync(path.dirname(newSnippetDirInfo.path), { recursive: true });
      renameSync(oldGlobalSnippetDir, newSnippetDirInfo.path);
    }
  }

  loadSnippets(context);
  context.subscriptions.push(vscode.window.onDidChangeActiveTextEditor((editor) => updateTabContext(editor)));

  context.subscriptions.push(
    vscode.commands.registerCommand('hsnips.openSnippetsDir', () =>
      openExplorer(getSnippetDirInfo(context).path)
    )
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('hsnips.openSnippetFile', async () => {
      let snippetDirPath = getSnippetDirInfo(context).path;
      let files = readdirSync(snippetDirPath);
      let selectedFile = await vscode.window.showQuickPick(files);

      if (selectedFile) {
        let document = await vscode.workspace.openTextDocument(
          path.join(snippetDirPath, selectedFile)
        );
        vscode.window.showTextDocument(document);
      }
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('hsnips.reloadSnippets', () => loadSnippets(context))
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('hsnips.leaveSnippet', () => {
      while (SNIPPET_STACK.length) SNIPPET_STACK.pop();
      vscode.commands.executeCommand('leaveSnippet');
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('hsnips.expandOrTab', async (inSnippet = false) => {
      const editor = vscode.window.activeTextEditor;
      if (!editor) return;
      const snippets = getLanguageSnippets(editor.document);
      if (snippets?.manual.length && editor.selections.every((selection) => selection.isEmpty)) {
        const matches = getMatchingCompletions(
          editor.document, editor.selections.map((selection) => selection.active), snippets.manual, 'tab'
        );
        if (matches && (matches.length === 1 || inSnippet) &&
            await expandSnippet(matches[0], editor, false, matches)) return;
      }
      if (inSnippet) return vscode.commands.executeCommand('hsnips.nextPlaceholder');

      if (vscode.workspace.getConfiguration('editor', editor.document.uri).get('tabCompletion') === 'on') {
        const position = editor.selection.active;
        const word = editor.document.getWordRangeAtPosition(position);
        if (word?.end.isEqual(position)) return vscode.commands.executeCommand('insertBestCompletion');
      }
      return vscode.commands.executeCommand('tab');
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('hsnips.nextPlaceholder', async () => {
      const editor = vscode.window.activeTextEditor;
      const active = editor && getActiveSnippet(editor);
      const root = editor && SNIPPET_STACK.filter((instance) => instance.editor === editor).pop();
      const finishedRoot = active && !active.nextPlaceholder() && active === root;
      await vscode.commands.executeCommand('jumpToNextSnippetPlaceholder');
      if (editor && finishedRoot) dropEditorSnippets(editor);
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('hsnips.prevPlaceholder', () => {
      const editor = vscode.window.activeTextEditor;
      if (editor) getActiveSnippet(editor)?.prevPlaceholder();
      return vscode.commands.executeCommand('jumpToPrevSnippetPlaceholder');
    })
  );

  context.subscriptions.push(
    vscode.workspace.onDidSaveTextDocument((document) => {
      if (document.languageId == 'hsnips') {
        loadSnippets(context);
      }
    })
  );

  context.subscriptions.push(
    vscode.commands.registerTextEditorCommand(
      'hsnips.expand',
      (editor, _, completion: CompletionInfo) => {
        expandSnippet(completion, editor, true);
      }
    )
  );

  // Forward all document changes so that the active snippet can update its related blocks.
  context.subscriptions.push(
    vscode.workspace.onDidChangeTextDocument((e) => {
      if (e.contentChanges.length === 0) return;

      for (const instance of SNIPPET_STACK) {
        if (instance.editor.document === e.document) instance.update(e.contentChanges);
      }

      const editor = vscode.window.activeTextEditor;
      if (!editor || editor.document !== e.document || insertingSnippet || refreshingBlocks) return;

      const mainChange = e.contentChanges[0];
      if (e.reason === undefined && mainChange.text.length === 1) {
        const automatic = getLanguageSnippets(e.document)?.automatic;
        if (automatic?.length) {
          const changes = e.contentChanges;
          if (changes.length === 1 || !getActiveSnippet(editor)) {
            const position = mainChange.range.start.translate(0, mainChange.text.length);
            const completion = getCompletions(e.document, position, automatic, 'automatic');
            if (completion) {
              void expandSnippet(completion, editor);
              return;
            }
          } else if (changes.every((change) => change.text === mainChange.text)) {
            const matches = getMatchingCompletions(
              e.document, getEditedPositions(e.document, changes), automatic, 'automatic'
            );
            if (matches) {
              void expandSnippet(matches[0], editor, false, matches);
              return;
            }
          }
        }
      }

      if (e.reason === undefined) void refreshSnippetBlocks(editor);
    })
  );

  // Remove any stale snippet instances.
  context.subscriptions.push(
    vscode.window.onDidChangeVisibleTextEditors(() => {
      while (SNIPPET_STACK.length) SNIPPET_STACK.pop();
    })
  );

  context.subscriptions.push(
    vscode.window.onDidChangeTextEditorSelection((e) => {
      if (insertingSnippet) return;
      const instances = SNIPPET_STACK.filter((instance) => instance.editor === e.textEditor);
      const root = instances[instances.length - 1];
      if (!root) return;
      if (!e.selections.some((selection) => root.range.contains(selection))) {
        dropEditorSnippets(e.textEditor);
        return;
      }
      for (const instance of instances) instance.selectPlaceholder(e.selections);
    })
  );

  context.subscriptions.push(
    vscode.languages.registerCompletionItemProvider(
      [{ pattern: '**' }],
      {
        provideCompletionItems(document: vscode.TextDocument, position: vscode.Position) {
          const snippets = getLanguageSnippets(document);
          if (!snippets) return;

          // When getCompletions returns an array it means no auto-expansion was matched for the
          // current context, in this case show the snippet list to the user.
          let completions = getCompletions(document, position, snippets.all);
          if (Array.isArray(completions)) {
            return completions.map((c) => c.toCompletionItem());
          }
        },
      },
      ...COMPLETIONS_TRIGGERS
    )
  );
}
