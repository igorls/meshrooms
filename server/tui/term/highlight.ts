/**
 * Small syntax highlighter for fenced code in the terminal transcript.
 *
 * Lexer-based highlighting for comments, strings, numbers, keywords, calls,
 * and diffs. Zero external dependencies.
 */

import type { Tone } from "./theme";

export interface CodeToken {
  readonly text: string;
  readonly tone?: Tone;
}

interface LanguageSpec {
  readonly keywords: ReadonlySet<string>;
  readonly lineComment?: readonly string[];
  readonly blockComment?: readonly [string, string];
  readonly backtickStrings?: boolean;
}

const words = (list: string): ReadonlySet<string> => new Set(list.split(" "));

const C_LIKE = words(
  "abstract as async await break case catch class const continue debugger default delete do else enum export extends " +
    "false finally for from function get if implements import in instanceof interface let new null of package private " +
    "protected public readonly return satisfies set static super switch this throw true try type typeof undefined var " +
    "void while yield struct fn pub use mod impl trait match mut ref self Self crate where loop func go defer chan map " +
    "range select nil int string bool float double char long short unsigned final throws namespace using template " +
    "virtual override sizeof",
);
const PYTHON = words(
  "and as assert async await break class continue def del elif else except False finally for from global if import " +
    "in is lambda None nonlocal not or pass raise return True try while with yield self match case",
);
const SHELL = words(
  "if then else elif fi for while until do done case esac in function return exit export local readonly set unset " +
    "echo cd source alias sudo",
);
const SQL = words(
  "select from where and or not null is in like join left right inner outer on group by order having limit offset " +
    "insert into values update set delete create table index view drop alter add column primary key foreign " +
    "references as distinct union all exists between case when then else end with returning begin commit rollback",
);

const LANGUAGES: Record<string, LanguageSpec> = {
  c: { keywords: C_LIKE, lineComment: ["//"], blockComment: ["/*", "*/"], backtickStrings: true },
  python: { keywords: PYTHON, lineComment: ["#"] },
  shell: { keywords: SHELL, lineComment: ["#"] },
  sql: { keywords: SQL, lineComment: ["--"], blockComment: ["/*", "*/"] },
  data: { keywords: words("true false null yes no on off"), lineComment: ["#", "//"] },
  plain: { keywords: new Set(), lineComment: [] },
};

const ALIASES: Record<string, string> = {
  ts: "c",
  tsx: "c",
  typescript: "c",
  js: "c",
  jsx: "c",
  javascript: "c",
  mjs: "c",
  cjs: "c",
  java: "c",
  kotlin: "c",
  swift: "c",
  go: "c",
  rust: "c",
  rs: "c",
  c: "c",
  cpp: "c",
  "c++": "c",
  cs: "c",
  csharp: "c",
  php: "c",
  dart: "c",
  css: "c",
  scss: "c",
  py: "python",
  python: "python",
  rb: "python",
  ruby: "python",
  sh: "shell",
  bash: "shell",
  zsh: "shell",
  shell: "shell",
  console: "shell",
  powershell: "shell",
  ps1: "shell",
  dockerfile: "shell",
  sql: "sql",
  sqlite: "sql",
  json: "data",
  json5: "data",
  jsonc: "data",
  yaml: "data",
  yml: "data",
  toml: "data",
  ini: "data",
  env: "data",
};

export function isDiffLanguage(language: string): boolean {
  const normalized = language.trim().toLowerCase();
  return normalized === "diff" || normalized === "patch";
}

export function highlightCode(source: string, language: string): CodeToken[][] {
  const lines = source.split("\n");
  if (isDiffLanguage(language)) return lines.map(highlightDiffLine);

  const spec = LANGUAGES[ALIASES[language.trim().toLowerCase()] ?? "plain"] ?? LANGUAGES["plain"];
  if (!spec) return lines.map((line) => [{ text: line }]);

  let openBlock: string | null = null;
  return lines.map((line) => {
    const tokens: CodeToken[] = [];
    let plain = "";
    const flush = (): void => {
      if (!plain) return;
      pushWords(tokens, plain, spec);
      plain = "";
    };

    let index = 0;
    while (index < line.length) {
      if (openBlock) {
        const end = line.indexOf(openBlock, index);
        const stop = end < 0 ? line.length : end + openBlock.length;
        tokens.push({ text: line.slice(index, stop), tone: openBlock === "`" ? "synString" : "synComment" });
        if (end >= 0) openBlock = null;
        index = stop;
        continue;
      }

      const rest = line.slice(index);
      const lineComment = spec.lineComment?.find((marker) => rest.startsWith(marker));
      if (lineComment) {
        flush();
        tokens.push({ text: rest, tone: "synComment" });
        index = line.length;
        break;
      }
      if (spec.blockComment && rest.startsWith(spec.blockComment[0])) {
        flush();
        openBlock = spec.blockComment[1];
        const end = line.indexOf(openBlock, index + spec.blockComment[0].length);
        const stop = end < 0 ? line.length : end + openBlock.length;
        tokens.push({ text: line.slice(index, stop), tone: "synComment" });
        if (end >= 0) openBlock = null;
        index = stop;
        continue;
      }

      const char = line[index] ?? "";
      if (char === '"' || char === "'" || (char === "`" && spec.backtickStrings)) {
        flush();
        let end = index + 1;
        while (end < line.length && line[end] !== char) end += line[end] === "\\" ? 2 : 1;
        const closed = end < line.length;
        tokens.push({ text: line.slice(index, Math.min(line.length, end + 1)), tone: "synString" });
        if (!closed && char === "`") openBlock = "`";
        index = Math.min(line.length, end + 1);
        continue;
      }

      plain += char;
      index += 1;
    }
    flush();
    return tokens.length > 0 ? tokens : [{ text: "" }];
  });
}

function pushWords(tokens: CodeToken[], text: string, spec: LanguageSpec): void {
  const pattern = /[A-Za-z_$][\w$]*|\d[\d_.]*(?:e[+-]?\d+)?[a-z%]*|\s+|./gi;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text)) !== null) {
    const word = match[0];
    const first = word[0] ?? "";
    let tone: Tone | undefined;
    if (/\d/.test(first)) tone = "synNumber";
    else if (/[A-Za-z_$]/.test(first)) {
      if (spec.keywords.has(word) || spec.keywords.has(word.toLowerCase())) tone = "synKeyword";
      else if (text[match.index + word.length] === "(") tone = "synFunction";
    }
    const last = tokens.at(-1);
    if (last && last.tone === tone) tokens[tokens.length - 1] = { text: last.text + word, tone };
    else tokens.push(tone ? { text: word, tone } : { text: word });
  }
}

function highlightDiffLine(line: string): CodeToken[] {
  if (line.startsWith("+++") || line.startsWith("---")) return [{ text: line, tone: "muted" }];
  if (line.startsWith("@@")) return [{ text: line, tone: "accent" }];
  if (line.startsWith("+")) return [{ text: line, tone: "success" }];
  if (line.startsWith("-")) return [{ text: line, tone: "danger" }];
  return [{ text: line }];
}
