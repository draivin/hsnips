const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const vscode = require('vscode');

const definitions = [
  'context context.scopes.length === 0',
  'snippet mat "matrix"', 'matrix', 'endsnippet',
  'snippet `(\\S*)\\.log` "postfix"', '``rv = m[1]``', 'endsnippet',
  'snippet `(\\()([\\S ]+)(\\))\'lr` "literal interpolation" i', '``rv = m[1] + m[2] + m[3]``', 'endsnippet',
  'snippet OO "outer" A', '[$1] [$2] [$3]$0', 'endsnippet',
  'snippet ii "inner" Ai', '<$1>$0', 'endsnippet',
  'snippet nn "manual inner" i', '<$1>$0', 'endsnippet',
  'snippet mm "mirrored" A', '<$1> <$1> <$2>$0', 'endsnippet',
  'snippet qq "symbol" Ai', 'symbol$0', 'endsnippet',
  'snippet // "fraction" A', '\\frac{$1}{$2}$0', 'endsnippet',
  'snippet `\\b([a-zA-Z])bar\\b` "bar" A', '``rv = "\\\\bar{" + m[1] + "}"``$0', 'endsnippet',
  'snippet dd "dynamic outer" A', '[$1] [$2] ``rv = t[0].length``$0', 'endsnippet',
  'snippet pp "defaults and choices" A', '${1:seed} ${2|red,blue|} ``rv = t[0] + "/" + t[1]`` $10$0', 'endsnippet',
  'snippet gg "generated stop" A', '``rv = snip.tabstop(1, "seed")`` ``rv = t[0]``$0', 'endsnippet',
  'snippet bb "late generated stop" A', '[$1] ``rv = t[0] ? snip.tabstop(2, "okay") : ""``$0', 'endsnippet',
  'snippet ! "automatic undo" A', '($1)$0', 'endsnippet',
].join('\n');

async function run() {
  const command = vscode.commands.executeCommand;
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'hsnips-editor-test-'));
  const configuration = vscode.workspace.getConfiguration('hsnips');
  const oldPath = configuration.inspect('hsnipsPath')?.globalValue;
  const failures = [];
  const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  function positions(editor) {
    return editor.selections.map((selection) => selection.active.character);
  }
  async function expect(editor, text, cursor) {
    for (let attempt = 0; attempt < 40; attempt++) {
      if (editor.document.getText() === text &&
          (!cursor || positions(editor).join() === cursor.join())) return;
      await pause(30);
    }
    assert.deepEqual(
      [editor.document.getText(), ...(cursor ? [positions(editor)] : [])],
      [text, ...(cursor ? [cursor] : [])]
    );
  }
  async function open(content = '') {
    await command('hsnips.leaveSnippet');
    const document = await vscode.workspace.openTextDocument({ language: 'plaintext', content });
    return vscode.window.showTextDocument(document);
  }
  async function type(editor, text) {
    for (const character of text) {
      // Dispatch the same document-change events as typing without relying on window focus.
      assert(await editor.edit((edit) => {
        for (const selection of editor.selections) edit.replace(selection, character);
      }));
      await pause(65);
    }
  }
  const tab = () => command('hsnips.expandOrTab', true);
  const check = async (name, body) => {
    try {
      await body();
      console.log('PASS ' + name);
    } catch (error) {
      failures.push(name + ': ' + error.stack);
    }
  };

  try {
    await vscode.extensions.getExtension('draivin.hscopes')?.activate();
    await vscode.extensions.getExtension('draivin.hsnips').activate();
    const vim = vscode.extensions.getExtension('vscodevim.vim');
    if (vim) {
      await vim.activate();
      console.log('VSCodeVim is active for the Tab regression suite');
    }
    await fs.writeFile(path.join(directory, 'all.hsnips'), definitions);
    await configuration.update('hsnipsPath', directory, vscode.ConfigurationTarget.Global);
    await command('hsnips.reloadSnippets');

    await check('literal and postfix Tab expansion', async () => {
      const matrix = await open('mat');
      matrix.selection = new vscode.Selection(0, 3, 0, 3);
      await command('hsnips.expandOrTab');
      await expect(matrix, 'matrix');
      const postfix = await open('prefix value.log');
      postfix.selection = new vscode.Selection(0, 16, 0, 16);
      await command('hsnips.expandOrTab');
      await expect(postfix, 'prefix value');
      await command('undo');
      await expect(postfix, 'prefix value.log');
    });

    await check('regex captures retain literal snippet metacharacters', async () => {
      const literal = String.raw`( \} \\ \$ $1 )`;
      const editor = await open(literal + "'lr");
      const end = editor.document.lineAt(0).range.end;
      editor.selection = new vscode.Selection(end, end);
      await command('hsnips.expandOrTab');
      await expect(editor, literal);
    });

    await check('Tab without a trigger falls back to indentation', async () => {
      const editor = await open('abc');
      editor.options = { insertSpaces: true, tabSize: 4 };
      editor.selection = new vscode.Selection(0, 3, 0, 3);
      await command('hsnips.expandOrTab');
      await expect(editor, 'abc ', [4]);
    });

    await check('nested automatic expansion and navigation in both directions', async () => {
      const editor = await open();
      await type(editor, 'OO');
      await expect(editor, '[] [] []', [1]);
      await type(editor, 'ii');
      await expect(editor, '[<>] [] []', [2]);
      await type(editor, 'x');
      await expect(editor, '[<x>] [] []', [3]);
      await tab();
      await expect(editor, '[<x>] [] []', [4]);
      await tab();
      await expect(editor, '[<x>] [] []', [7]);
      await command('hsnips.prevPlaceholder');
      await expect(editor, '[<x>] [] []', [4]);
      await tab();
      await tab();
      await expect(editor, '[<x>] [] []', [10]);
    });

    await check('a manual nested trigger expands on Tab before navigating the outer snippet', async () => {
      const editor = await open();
      await type(editor, 'OOnn');
      await expect(editor, '[nn] [] []', [3]);
      await tab();
      await expect(editor, '[<>] [] []', [2]);
      await tab();
      await tab();
      await expect(editor, '[<>] [] []', [6]);
    });

    await check('a nested symbol updates all mirrored occurrences and keeps the next stop', async () => {
      const editor = await open();
      await type(editor, 'mm');
      await expect(editor, '<> <> <>', [1, 4]);
      await type(editor, 'qq');
      await expect(editor, '<symbol> <symbol> <>', [7, 16]);
      await tab();
      await expect(editor, '<symbol> <symbol> <>', [19]);
    });

    await check('nested postfix expansion uses the actual replacement location', async () => {
      const editor = await open();
      await type(editor, '//');
      await expect(editor, '\\frac{}{}', [6]);
      await type(editor, 'tbar');
      await expect(editor, '\\frac{\\bar{t}}{}');
      await tab();
      await expect(editor, '\\frac{\\bar{t}}{}', [15]);
    });

    await check('an ancestor interpolates edits to its nested snippet', async () => {
      const editor = await open();
      await type(editor, 'dd');
      await expect(editor, '[] [] 0', [1]);
      await type(editor, 'ii');
      await expect(editor, '[<>] [] 2', [2]);
      await type(editor, 'x');
      await expect(editor, '[<x>] [] 3', [3]);
      await tab();
      await tab();
      await expect(editor, '[<x>] [] 3', [7]);
    });

    await check('defaults and choices supply t values, with numeric Tab order', async () => {
      const editor = await open();
      await type(editor, 'pp');
      await expect(editor, 'seed red seed/red ', [4]);
      await type(editor, 'x');
      await expect(editor, 'x red x/red ', [1]);
      await tab();
      await expect(editor, 'x red x/red ', [5]);
      await type(editor, 'b');
      await expect(editor, 'x b x/b ', [3]);
      await tab();
      await expect(editor, 'x b x/b ', [8]);
    });

    await check('generated tab stops are tracked, and late blocks render plain fallback text', async () => {
      const editor = await open();
      await type(editor, 'gg');
      await expect(editor, 'seed ', [4]);
      await type(editor, 'x');
      await expect(editor, 'x x', [1]);
      const late = await open();
      await type(late, 'bb');
      await expect(late, '[] ', [1]);
      await type(late, 'x');
      await expect(late, '[x] okay', [2]);
    });

    await check('undo restores an automatic trigger without re-expanding it', async () => {
      const editor = await open();
      await type(editor, '!');
      await expect(editor, '()', [1]);
      await command('undo');
      await expect(editor, '!');
    });

    await check('opening a split preserves interpolation and tab stops in the active editor', async () => {
      const editor = await open();
      await type(editor, 'dd');
      await expect(editor, '[] [] 0', [1]);
      await type(editor, 'x');
      await expect(editor, '[x] [] 1', [2]);

      const sideDocument = await vscode.workspace.openTextDocument({ language: 'plaintext', content: 'side pane' });
      const sideEditor = await vscode.window.showTextDocument(sideDocument, {
        viewColumn: vscode.ViewColumn.Beside,
        preserveFocus: true,
      });
      assert.equal(vscode.window.activeTextEditor, editor);
      assert.ok(vscode.window.visibleTextEditors.includes(sideEditor));

      await type(editor, 'y');
      await expect(editor, '[xy] [] 2', [3]);
      await tab();
      await expect(editor, '[xy] [] 2', [6]);
    });
  } finally {
    await command('hsnips.leaveSnippet');
    await configuration.update('hsnipsPath', oldPath, vscode.ConfigurationTarget.Global);
    await fs.rm(directory, { recursive: true, force: true });
  }

  assert.equal(failures.length, 0, failures.join('\n\n'));
}

module.exports = { run };
