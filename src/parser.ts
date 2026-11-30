import { compileFunction } from 'node:vm';
import { HSnippet, IHSnippetHeader, GeneratorFunction, ContextFilter } from './hsnippet';
import { getInitialTabstopContents } from './snippetLayout';

const CODE_DELIMITER = '``';
const CODE_DELIMITER_REGEX = /``(?!`)/;
const HEADER_REGEXP = /^snippet ?(?:`([^`]+)`|(\S+))?(?: "([^"]+)")?(?: ([AMiwb]*))?/;
const GENERATED_SOURCE = 'hsnips-generated.js';

interface SourceLine {
  text: string;
  line: number;
}

export class SnippetParseError extends Error {
  constructor(error: unknown, readonly line: number) {
    super(error instanceof Error ? error.message : String(error));
    this.name = 'SnippetParseError';
  }
}

function parseSnippetHeader(header: SourceLine): IHSnippetHeader {
  let match = HEADER_REGEXP.exec(header.text);
  if (!match) throw new SnippetParseError('Invalid snippet header', header.line);

  let trigger: string | RegExp = match[2];
  if (match[1]) {
    // The trigger must end at the cursor, even if a pattern has alternatives or uses
    // multiline line anchors. A trailing $ alone also matches earlier line endings.
    try {
      trigger = new RegExp('(?:' + match[1] + ')(?![\\s\\S])', 'm');
    } catch (error) {
      throw new SnippetParseError(error, header.line);
    }
  }

  return {
    trigger,
    description: match[3] || '',
    flags: match[4] || '',
  };
}

interface IHSnippetInfo {
  body: SourceLine[];
  initialTabstops: string[];
  contextFilter?: SourceLine;
  header: IHSnippetHeader;
}

interface IHSnippetParseResult {
  contextFilter?: ContextFilter;
  generatorFunction: GeneratorFunction;
}

function sourceLine(error: unknown, script: SourceLine[], offset: number) {
  const location = error instanceof Error && error.stack?.split(`${GENERATED_SOURCE}:`)[1];
  const index = location ? Number.parseInt(location, 10) - offset - 1 : -1;
  return script[index]?.line ?? 1;
}

function evaluateScript(script: SourceLine[]): IHSnippetParseResult[] {
  const code = script.map(({ text }) => text).join('\n');
  let factory: (resolveModule: typeof require) => IHSnippetParseResult[];
  try {
    factory = new Function('require', `${code}\n//# sourceURL=${GENERATED_SOURCE}`) as typeof factory;
  } catch (error) {
    // Function omits syntax error locations. Ask V8 for the generated line without running it again.
    try {
      compileFunction(code, ['require'], { filename: GENERATED_SOURCE });
    } catch (locatedError) {
      throw new SnippetParseError(error, sourceLine(locatedError, script, 0));
    }
    throw new SnippetParseError(error, 1);
  }

  try {
    return factory(require);
  } catch (error) {
    // Function wraps the body in a two-line preamble.
    throw new SnippetParseError(error, sourceLine(error, script, 2));
  }
}

// First replacement handles backslash characters, as the string will be inserted using vscode's
// snippet engine, we should double down on every backslash, the second replacement handles double
// quotes, as our snippet will be transformed into a javascript string surrounded by double quotes.
function escapeString(string: string) {
  return string.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function parseSnippet(headerLine: SourceLine, lines: SourceLine[]): IHSnippetInfo {
  let header = parseSnippetHeader(headerLine);

  const script: SourceLine[] = [];
  const emit = (text: string, line = headerLine.line) => script.push({ text, line });
  emit(`generatorFunction: (t, m, w, path, snip) => {`);
  emit(`let rv = "";`);
  emit(`let _result = [];`);
  emit(`let _blockResults = [];`);

  let isCode = false;
  let hasCode = false;
  const staticParts: string[] = [];
  let lastLine = headerLine.line;

  while (lines.length > 0) {
    const { text, line } = lines.shift()!;
    lastLine = line;

    if (isCode) {
      if (!text.includes(CODE_DELIMITER)) {
        emit(text.trim(), line);
      } else {
        let [code, ...rest] = text.split(CODE_DELIMITER_REGEX);
        emit(code.trim(), line);
        lines.unshift({ text: rest.join(CODE_DELIMITER), line });
        emit(`_result.push({block: _blockResults.length});`, line);
        emit(`_blockResults.push(String(rv));`, line);
        isCode = false;
      }
    } else {
      if (text.startsWith('endsnippet')) {
        break;
      } else if (!text.includes(CODE_DELIMITER)) {
        staticParts.push(text, '\n');
        emit(`_result.push("${escapeString(text)}");`, line);
        emit(`_result.push("\\n");`, line);
      } else {
        let [literal, ...rest] = text.split(CODE_DELIMITER_REGEX);
        staticParts.push(literal);
        hasCode = true;
        emit(`_result.push("${escapeString(literal)}");`, line);
        emit(`rv = "";`, line);
        lines.unshift({ text: rest.join(CODE_DELIMITER), line });
        isCode = true;
      }
    }
  }

  // Remove extra newline at the end.
  script.pop();
  emit(`return [_result, _blockResults];`, lastLine);
  emit(`}`, lastLine);

  return {
    body: script,
    header,
    initialTabstops: hasCode ? getInitialTabstopContents(staticParts.join('')) : [],
  };
}

// Transforms an hsnips file into a single function where the global context lives, every snippet is
// transformed into a local function inside this and the list of all snippet functions is returned
// so we can build the approppriate HSnippet objects.
export function parse(content: string): HSnippet[] {
  const lines = content.split(/\r?\n/).map((text, index) => ({ text, line: index + 1 }));
  const lastLine = lines.length;

  const snippetInfos: IHSnippetInfo[] = [];
  const script: SourceLine[] = [];
  let isCode = false;
  let priority = 0;
  let context: SourceLine | undefined;

  while (lines.length > 0) {
    const source = lines.shift()!;
    const { text, line } = source;

    if (isCode) {
      if (text.startsWith('endglobal')) {
        isCode = false;
      } else {
        script.push(source);
      }
    } else if (text.startsWith('#')) {
      continue;
    } else if (text.startsWith('global')) {
      isCode = true;
    } else if (text.startsWith('priority ')) {
      priority = Number(text.substring('priority '.length).trim()) || 0;
    } else if (text.startsWith('context ')) {
      const expression = text.substring('context '.length).trim();
      context = expression ? { text: expression, line } : undefined;
    } else if (text.match(HEADER_REGEXP)) {
      let info = parseSnippet(source, lines);
      info.header.priority = priority;
      info.contextFilter = context;
      snippetInfos.push(info);

      priority = 0;
      context = undefined;
    }
  }

  script.push({ text: `return [`, line: lastLine });
  for (let snippet of snippetInfos) {
    const line = snippet.body[0].line;
    script.push({ text: '{', line });
    if (snippet.contextFilter) {
      script.push({
        text: `contextFilter: (context) => (${snippet.contextFilter.text}),`,
        line: snippet.contextFilter.line,
      });
    }
    for (const statement of snippet.body) script.push(statement);
    script.push({ text: '},', line });
  }
  script.push({ text: ']', line: lastLine });

  const generators = evaluateScript(script);
  return snippetInfos.map(
    (s, i) => new HSnippet(s.header, generators[i].generatorFunction, generators[i].contextFilter, s.initialTabstops)
  );
}
