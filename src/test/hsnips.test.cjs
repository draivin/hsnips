const assert = require('node:assert/strict');
const fs = require('node:fs');
const Module = require('node:module');
const path = require('node:path');
const { afterEach, beforeEach, test } = require('node:test');
const { createHost, Document, Position, Range } = require('./vscode.cjs');

const host = createHost();
const extensionPath = require.resolve('../../out/extension');
const load = Module._load;
let activate;
let getCompletions;
let parse;
try {
  Module._load = function (id, parent, ...args) {
    if (id === 'vscode') return host.vscode;
    if (id === 'fs' && parent.filename === extensionPath) return host.fs;
    return load.call(this, id, parent, ...args);
  };
  ({ activate } = require(extensionPath));
  ({ getCompletions } = require('../../out/completion'));
  ({ parse } = require('../../out/parser'));
} finally {
  Module._load = load;
}

beforeEach(() => {
  host.files = {};
  host.warnings.length = 0;
  host.scopes = ['text.tex.latex'];
  host.scopeReads = 0;
  host.scopeResult = undefined;
  host.cachedScopeReads = 0;
  host.multiLineContext = 20;
});
afterEach(() => host.close());

function snippet(trigger, body, flags = '', context) {
  const definition = ['snippet ' + trigger + (flags ? ' ' + flags : ''), body, 'endsnippet'];
  if (context) definition.unshift('context ' + context);
  return definition.join('\n');
}

function start(files) {
  host.files = files;
  activate(host.context);
}

function cursor(document) {
  const lines = document.text.split(/\r?\n/);
  return new Position(lines.length - 1, lines[lines.length - 1].length);
}

function type(editor, text, position = cursor(editor.document)) {
  editor.change([{ range: new Range(position, position), text }]);
  return new Promise((resolve) => setImmediate(resolve));
}

function fixture(file) {
  return fs.readFileSync(path.join(__dirname, 'expansions', file), 'utf8').replace(/\r\n/g, '\n').trimEnd();
}

test('literal suggestions respect ordinary, in-word, word-boundary and line-start triggers', () => {
  const cases = [
    ['', 'say alp', 'alpha', 4],
    ['', 'say.alp', undefined],
    ['i', 'say.alp', 'alpha', 4],
    ['w', 'say.alp', 'alpha', 4],
    ['b', '\t  alp', 'alpha', 3],
    ['b', 'say alp', undefined],
  ];

  for (const [flags, text, label, start] of cases) {
    const [definition] = parse(snippet('alpha', 'expanded', flags));
    const doc = new Document(text);
    const results = getCompletions(doc, cursor(doc), [definition]);
    assert.deepEqual(results.map((result) => result.label), label ? [label] : [], text);
    if (label) {
      assert.deepEqual(results[0].range, new Range(0, start, 0, text.length));
    }
  }

  const doc = new Document('say.alphabet');
  const defs = parse(snippet('alpha', 'expanded', 'w'));
  const [result] = getCompletions(doc, new Position(0, 7), defs);
  assert.equal(result.label, 'alpha');
  assert.deepEqual(result.range, new Range(0, 4, 0, 7));
});

test('a long earlier token and Unicode whitespace preserve the literal replacement range', () => {
  const prefix = 'x'.repeat(12000) + '\u00a0';
  const doc = new Document(prefix + 'alp');
  const [result] = getCompletions(doc, cursor(doc), parse(snippet('alpha', 'expanded')));

  assert.deepEqual(result.range, new Range(0, prefix.length, 0, prefix.length + 3));
  assert.equal(doc.textReads, 1);
  assert.equal(doc.wordReads, 0);
  assert.equal(host.scopeReads, 0);
});

test('manual regex triggers retain capture groups and multiline replacement ranges', () => {
  const single = new Document('left x12');
  const [result] = getCompletions(single, cursor(single), parse(snippet('`([a-z])(\\d+)`', '$1')));
  assert.deepEqual(result.groups, ['x12', 'x', '12']);
  assert.deepEqual(result.range, new Range(0, 5, 0, 8));

  const multi = new Document('prefix\r\nopen first\r\nclose last');
  const defs = parse(snippet('`open (first)\\nclose (last)`', '$1', 'M'));
  const [match] = getCompletions(multi, cursor(multi), defs);
  assert.deepEqual(match.groups, ['open first\nclose last', 'first', 'last']);
  assert.deepEqual(match.range, new Range(1, 0, 2, 10));

  host.multiLineContext = 0;
  assert.deepEqual(getCompletions(multi, cursor(multi), defs), []);
});

test('Tab requires a complete trigger ending at the cursor', () => {
  const defs = parse([
    snippet('alpha', 'literal'),
    snippet('`(\\S*)\\.log`', 'postfix'),
    snippet('`first|second$`', 'multiline', 'M'),
  ].join('\n'));
  for (const text of ['alp', 'first extra', 'first\nunrelated']) {
    const doc = new Document(text);
    assert.equal(getCompletions(doc, cursor(doc), defs, 'tab'), undefined);
  }
  const doc = new Document('first\nvalue.log');
  const match = getCompletions(doc, cursor(doc), defs, 'tab');
  assert.deepEqual(match.groups, ['value.log', 'value']);
  assert.deepEqual(match.range, new Range(1, 0, 1, 9));
});

test('line-start restrictions combine with word-boundary triggers', async () => {
  start({ 'latex.hsnips': snippet('go', 'expanded', 'Abw') });
  const midLine = host.editor('text g');
  await type(midLine, 'o');
  assert.equal(midLine.document.text, 'text go');
  const afterPunctuation = host.editor('.g');
  await type(afterPunctuation, 'o');
  assert.equal(afterPunctuation.document.text, '.go');
  const indented = host.editor('  g');
  await type(indented, 'o');
  assert.equal(indented.document.text, '  expanded');
});

test('context filters share one scope lookup and a missing grammar leaves unscoped suggestions available', () => {
  const definitions = parse([
    snippet('alpha', 'math', '', 'context.scopes.includes("meta.math")'),
    snippet('alpine', 'prose', '', '!context.scopes.includes("meta.math")'),
    snippet('alps', 'anywhere'),
  ].join('\n'));
  const doc = new Document('alp');

  const suggest = () => getCompletions(doc, cursor(doc), definitions).map((result) => result.label);
  assert.deepEqual(suggest(), ['alpine', 'alps']);
  assert.equal(host.scopeReads, 1);
  host.scopes = ['text.tex.latex', 'meta.math'];
  assert.deepEqual(suggest(), ['alpha', 'alps']);
  assert.equal(host.scopeReads, 2);
  host.scopes = null;
  assert.deepEqual(suggest(), ['alps']);
  assert.equal(host.scopeReads, 3);
});

test('plaintext passes empty scopes to context filters without querying HyperScopes', () => {
  const doc = new Document('alp', 'plaintext');
  const defs = parse(snippet('alpha', 'expanded', '', 'context.scopes.length === 0'));
  assert.deepEqual(getCompletions(doc, cursor(doc), defs).map((result) => result.label), ['alpha']);
  assert.equal(host.scopeReads, 0);
});

test('cached scope lookups distinguish pending, ready and no grammar', () => {
  const definitions = parse([
    snippet('alpha', 'math', '', 'context.scopes.includes("meta.math")'),
    snippet('alpine', 'no grammar', '', 'context.scopes.length === 0'),
    snippet('alps', 'anywhere'),
  ].join('\n'));
  const doc = new Document('alp');
  const suggest = () => getCompletions(doc, cursor(doc), definitions).map((result) => result.label);

  host.scopeResult = { status: 'pending' };
  assert.deepEqual(suggest(), ['alps']);
  host.scopeResult = { status: 'ready', token: { scopes: ['meta.math'] } };
  assert.deepEqual(suggest(), ['alpha', 'alps']);
  host.scopeResult = { status: 'no-grammar' };
  assert.deepEqual(suggest(), ['alpine', 'alps']);
  assert.equal(host.cachedScopeReads, 3);
  assert.equal(host.scopeReads, 0);
});

test('typing skips manual matchers, and the completion provider still offers manual snippets', async () => {
  start({
    'latex.hsnips': [
      snippet('`(man)`', 'manual', '', 'context.scopes.includes("text.tex.latex")'),
      snippet('auto', 'automatic', 'A'),
    ].join('\n'),
  });
  const editor = host.editor('ma');
  await type(editor, 'n');
  assert.equal(editor.document.text, 'man');
  assert.equal(host.scopeReads, 0);

  const [item] = host.provider.provideCompletionItems(editor.document, cursor(editor.document));
  assert.equal(item.label, 'man');
  assert.equal(host.scopeReads, 1);
  await host.vscode.commands.executeCommand(item.command.command, editor, undefined, ...item.command.arguments);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(editor.document.text, 'manual');
});

test('typing skips files with no automatic snippets and edits in inactive documents', async () => {
  start({ 'latex.hsnips': snippet('man', 'manual'), 'all.hsnips': snippet('man', 'global') });
  const manual = host.editor('ma');
  await type(manual, 'n');
  assert.equal(manual.document.textReads, 0);

  host.files['all.hsnips'] = snippet('go', 'expanded', 'A');
  await host.vscode.commands.executeCommand('hsnips.reloadSnippets');
  const background = host.editor('g', 'javascript');
  host.editor('', 'latex');
  await type(background, 'o');
  assert.equal(background.document.text, 'go');
  assert.equal(background.document.textReads, 0);
});

test('automatic expansion respects priority across language and global snippets, with global fallback', async () => {
  const render = 'global\nconst render = (letter, digit) => letter.toUpperCase() + digit;\nendglobal\n';
  start({
    'latex.hsnips': render + 'priority 20\n' + snippet('`([a-z])(\\d)`', '``rv = render(m[1], m[2])``', 'A'),
    'all.hsnips': 'priority 10\n' + snippet('x2', 'global', 'A'),
  });
  const latex = host.editor('x');
  await type(latex, '2');
  assert.equal(latex.document.text, 'X2');
  assert.equal(host.scopeReads, 0);

  const javascript = host.editor('x', 'javascript');
  await type(javascript, '2');
  assert.equal(javascript.document.text, 'global');
});

test('automatic literal triggers respect word boundaries and indentation', async () => {
  start({
    'latex.hsnips': [
      snippet('bare', 'DEFAULT', 'A'),
      snippet('iw', 'INWORD', 'Ai'),
      snippet('bd', 'BOUNDARY', 'Aw'),
      snippet('bl', 'LINE', 'Ab'),
    ].join('\n'),
  });
  const cases = [
    ['text.bar', 'e', 'text.bare'],
    ['text bar', 'e', 'text DEFAULT'],
    ['texti', 'w', 'textINWORD'],
    ['text.b', 'd', 'text.BOUNDARY'],
    ['textb', 'd', 'textbd'],
    ['  b', 'l', '  LINE'],
    ['text b', 'l', 'text bl'],
  ];
  for (const [before, key, after] of cases) {
    const editor = host.editor(before);
    await type(editor, key);
    assert.equal(editor.document.text, after);
  }
});

test('automatic multiline expansion checks scope and replaces the entire trigger', async () => {
  start({
    'latex.hsnips': snippet(
      '`open\\n(en)d`',
      '``rv = m[1].toUpperCase()``',
      'AM',
      'context.scopes.includes("meta.math")'
    ),
  });
  const prose = host.editor('keep\nopen\nen');
  await type(prose, 'd');
  assert.equal(prose.document.text, 'keep\nopen\nend');

  host.scopes = ['text.tex.latex', 'meta.math'];
  const math = host.editor('keep\nopen\nen');
  await type(math, 'd');
  assert.equal(math.document.text, 'keep\nEN');
  assert.equal(host.scopeReads, 2);
});

test('a matching automatic trigger suppresses the corresponding suggestion pass', () => {
  start({
    'latex.hsnips': [snippet('auto', 'automatic', 'A'), snippet('automatic', 'manual')].join('\n'),
  });
  const doc = new Document('auto');
  assert.equal(host.provider.provideCompletionItems(doc, cursor(doc)), undefined);
});

test('reload and snippet saves rebuild the automatic trigger list', async () => {
  start({ 'latex.hsnips': snippet('do', 'manual') });
  host.files['latex.hsnips'] = snippet('do', 'automatic', 'A');
  await host.vscode.commands.executeCommand('hsnips.reloadSnippets');

  const first = host.editor('d');
  await type(first, 'o');
  assert.equal(first.document.text, 'automatic');

  host.files['latex.hsnips'] = snippet('do', 'manual');
  host.save(new Document('', 'hsnips'));
  const second = host.editor('d');
  await type(second, 'o');
  assert.equal(second.document.text, 'do');
  assert.equal(second.document.textReads, 0);
});

test('a broken snippet file keeps its last good definitions while valid files reload', async () => {
  start({ 'latex.hsnips': snippet('alpine', 'local'), 'all.hsnips': snippet('alpha', 'global') });
  const document = new Document('al');
  const labels = () => host.provider.provideCompletionItems(document, cursor(document)).map((item) => item.label);
  const reload = () => host.vscode.commands.executeCommand('hsnips.reloadSnippets');
  assert.deepEqual(labels(), ['alpine', 'alpha']);

  host.files['latex.hsnips'] = ['# first line', '', 'snippet broken', '``rv = ;``', 'endsnippet'].join('\r\n');
  host.files['all.hsnips'] = snippet('alps', 'new global');
  await reload();
  await reload();
  assert.deepEqual(labels(), ['alpine', 'alps']);
  const filename = path.join(host.context.globalStorageUri.fsPath, 'hsnips', 'latex.hsnips');
  const [diagnostic] = host.diagnostics.get(filename);
  assert.equal(diagnostic.range.start.line, 3);
  assert.match(diagnostic.message, /Unexpected token/);
  assert.match(host.warnings[0], /latex\.hsnips:4/);

  host.files['latex.hsnips'] = snippet('algebra', 'repaired');
  await reload();
  assert.deepEqual(labels(), ['algebra', 'alps']);
  assert.equal(host.diagnostics.size, 0);

  delete host.files['latex.hsnips'];
  await reload();
  assert.deepEqual(labels(), ['alps']);
});

test('parser errors report input lines for global code, context and regex headers', () => {
  const cases = [
    [4, ['# comment', 'global', 'const value = 1;', 'throw new Error("bad global");', 'endglobal']],
    [2, ['# comment', 'context ()', 'snippet example', 'text', 'endsnippet']],
    [2, ['# comment', 'snippet `(`', 'text', 'endsnippet']],
  ];
  for (const [line, source] of cases) {
    assert.throws(() => parse(source.join('\n')), { name: 'SnippetParseError', line });
  }
});

test('plain tab stops remain editable without submitting block edits', async () => {
  start({ 'latex.hsnips': snippet('go', '$1/$2', 'A') });
  const editor = host.editor('g');
  await type(editor, 'o');
  editor.editCalls.length = 0;

  await type(editor, 'a', new Position(0, 0));
  host.vscode.commands.executeCommand('hsnips.nextPlaceholder');
  await type(editor, 'b', new Position(0, 2));
  assert.equal(editor.document.text, 'a/b');
  assert.equal(editor.editCalls.length, 0);
});

test('unchanged JavaScript output does not submit an empty editor edit', async () => {
  start({ 'latex.hsnips': snippet('go', '$1 ``rv = "unchanged"``', 'A') });
  const editor = host.editor('g');
  await type(editor, 'o');
  editor.editCalls.length = 0;
  await type(editor, 'a', new Position(0, 0));

  assert.equal(editor.document.text, 'a unchanged');
  assert.equal(editor.editCalls.length, 0);
});

test('the box snippet still updates both JavaScript blocks while its tab stop is edited', async () => {
  start({ 'latex.hsnips': fixture('box.hsnips') });
  const input = fixture('box.input.txt');
  const editor = host.editor(input.slice(0, 2));
  await type(editor, input[2]);
  const placeholder = [...input.slice(3)];
  editor.editCalls.length = 0;

  for (const [index, character] of placeholder.entries()) {
    await type(editor, character, new Position(1, 2 + index));
  }

  assert.equal(editor.document.text, fixture('box.output.txt'));
  assert.deepEqual(editor.editCalls.map((changes) => changes.length), [2, 2, 2, 2]);
});
