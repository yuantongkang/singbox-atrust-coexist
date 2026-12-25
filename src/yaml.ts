/**
 * Minimal, strict, zero-dependency YAML parser and serializer for coexist.yaml.
 * Supports nested mappings, sequences (block and flow), quoted/unquoted scalars,
 * block scalars (`|` and `>`), comments, and line-numbered diagnostics.
 */

interface RawLine {
  lineno: number;
  indent: number;
  text: string;
}

function stripInlineComment(value: string): string {
  let quote: '"' | "'" | null = null;
  let escaped = false;
  for (let i = 0; i < value.length; i++) {
    const ch = value[i];
    if (quote === '"') {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        quote = null;
      }
      continue;
    }
    if (quote === "'") {
      if (ch === "'" && value[i + 1] === "'") {
        i++;
      } else if (ch === "'") {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "#" && (i === 0 || /\s/.test(value[i - 1]))) {
      return value.slice(0, i).trimEnd();
    }
  }
  return value.trimEnd();
}

function splitKeyValue(text: string): [string, string] | null {
  let quote: '"' | "'" | null = null;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote === '"') {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        quote = null;
      }
      continue;
    }
    if (quote === "'") {
      if (ch === "'" && text[i + 1] === "'") {
        i++;
      } else if (ch === "'") {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === ":" && (i + 1 === text.length || /\s/.test(text[i + 1]))) {
      const key = text.slice(0, i).trim();
      const rest = text.slice(i + 1).trim();
      return [key, rest];
    }
  }
  return null;
}

function parseQuotedString(raw: string, lineno: number): string {
  const quote = raw[0];
  if (raw.length < 2 || raw[raw.length - 1] !== quote) {
    throw new Error(`YAML line ${lineno}: unterminated quoted string`);
  }
  const inner = raw.slice(1, -1);
  if (quote === "'") {
    return inner.replace(/''/g, "'");
  }
  let out = "";
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (ch === "\\" && i + 1 < inner.length) {
      const next = inner[++i];
      if (next === "n") out += "\n";
      else if (next === "r") out += "\r";
      else if (next === "t") out += "\t";
      else if (next === '"') out += '"';
      else if (next === "\\") out += "\\";
      else out += "\\" + next;
    } else {
      out += ch;
    }
  }
  return out;
}

function splitFlowItems(inner: string, lineno: number): string[] {
  const parts: string[] = [];
  let cur = "";
  let quote: '"' | "'" | null = null;
  let escaped = false;
  let depth = 0;

  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (quote === '"') {
      cur += ch;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') quote = null;
      continue;
    }
    if (quote === "'") {
      cur += ch;
      if (ch === "'" && inner[i + 1] === "'") {
        cur += inner[++i];
      } else if (ch === "'") {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === "[" || ch === "{") {
      depth++;
      cur += ch;
      continue;
    }
    if (ch === "]" || ch === "}") {
      depth--;
      if (depth < 0) throw new Error(`YAML line ${lineno}: unbalanced flow delimiter`);
      cur += ch;
      continue;
    }
    if (ch === "," && depth === 0) {
      parts.push(cur.trim());
      cur = "";
      continue;
    }
    cur += ch;
  }
  if (quote !== null || depth !== 0) {
    throw new Error(`YAML line ${lineno}: unterminated flow collection`);
  }
  if (cur.trim().length > 0) {
    parts.push(cur.trim());
  }
  return parts;
}

function parseScalar(raw: string, lineno: number): unknown {
  const cleaned = stripInlineComment(raw).trim();
  if (cleaned === "" || cleaned === "null" || cleaned === "~") return null;
  if (cleaned === "true") return true;
  if (cleaned === "false") return false;
  if (cleaned === "[]") return [];
  if (cleaned === "{}") return {};

  if ((cleaned.startsWith('"') && cleaned.endsWith('"')) || (cleaned.startsWith("'") && cleaned.endsWith("'"))) {
    return parseQuotedString(cleaned, lineno);
  }
  if (cleaned.startsWith("[") && cleaned.endsWith("]")) {
    const inner = cleaned.slice(1, -1).trim();
    if (!inner) return [];
    return splitFlowItems(inner, lineno).map((item) => parseScalar(item, lineno));
  }
  if (cleaned.startsWith("{") && cleaned.endsWith("}")) {
    const inner = cleaned.slice(1, -1).trim();
    if (!inner) return {};
    const obj: Record<string, unknown> = {};
    for (const item of splitFlowItems(inner, lineno)) {
      const kv = splitKeyValue(item);
      if (!kv) throw new Error(`YAML line ${lineno}: invalid flow mapping entry ${JSON.stringify(item)}`);
      const key = unquoteKey(kv[0], lineno);
      obj[key] = parseScalar(kv[1], lineno);
    }
    return obj;
  }
  if (/^-?(?:0|[1-9][0-9]*)$/.test(cleaned)) {
    const n = Number(cleaned);
    if (Number.isSafeInteger(n)) return n;
  }
  if (/^-?(?:0|[1-9][0-9]*)\.[0-9]+$/.test(cleaned)) {
    return Number(cleaned);
  }
  return cleaned;
}

function unquoteKey(rawKey: string, lineno: number): string {
  const k = rawKey.trim();
  if (!k) throw new Error(`YAML line ${lineno}: empty mapping key`);
  if ((k.startsWith('"') && k.endsWith('"')) || (k.startsWith("'") && k.endsWith("'"))) {
    return parseQuotedString(k, lineno);
  }
  return k;
}

function tokenize(source: string): RawLine[] {
  const out: RawLine[] = [];
  const rawLines = source.replace(/\r\n/g, "\n").split("\n");
  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i];
    if (line.trim() === "" || line.trim().startsWith("#")) continue;
    let indent = 0;
    while (indent < line.length && line[indent] === " ") indent++;
    if (line[indent] === "\t") {
      throw new Error(`YAML line ${i + 1}: tabs are not allowed for indentation`);
    }
    out.push({ lineno: i + 1, indent, text: line.slice(indent) });
  }
  return out;
}

function parseBlockScalar(
  rawLines: string[],
  startLineIdx: number,
  parentIndent: number,
  style: "|" | ">",
): { value: string; nextRawIdx: number } {
  const collected: string[] = [];
  let blockIndent: number | null = null;
  let idx = startLineIdx;
  while (idx < rawLines.length) {
    const line = rawLines[idx];
    if (line.trim() === "") {
      collected.push("");
      idx++;
      continue;
    }
    let indent = 0;
    while (indent < line.length && line[indent] === " ") indent++;
    if (indent <= parentIndent) break;
    if (blockIndent === null) blockIndent = indent;
    collected.push(line.slice(Math.min(blockIndent, indent)));
    idx++;
  }
  while (collected.length > 0 && collected[collected.length - 1] === "") {
    collected.pop();
  }
  const value = style === "|" ? collected.join("\n") : collected.join(" ");
  return { value, nextRawIdx: idx };
}

export function parseYaml(source: string): unknown {
  const rawLines = source.replace(/\r\n/g, "\n").split("\n");
  const lines = tokenize(source);
  if (lines.length === 0) return {};

  let pos = 0;

  function consumeBlockScalar(parentIndent: number, afterLineno: number, style: "|" | ">"): string {
    const { value, nextRawIdx } = parseBlockScalar(rawLines, afterLineno, parentIndent, style);
    while (pos < lines.length && lines[pos].lineno <= nextRawIdx) {
      pos++;
    }
    return value;
  }

  function parseNode(expectedIndent: number): unknown {
    if (pos >= lines.length) return null;
    const cur = lines[pos];
    if (cur.indent < expectedIndent) return null;
    if (cur.text === "-" || cur.text.startsWith("- ")) {
      return parseSequence(cur.indent);
    }
    if (splitKeyValue(cur.text) !== null) {
      return parseMapping(cur.indent);
    }
    pos++;
    return parseScalar(cur.text, cur.lineno);
  }

  function parseSequence(indent: number): unknown[] {
    const arr: unknown[] = [];
    while (pos < lines.length) {
      const cur = lines[pos];
      if (cur.indent < indent) break;
      if (cur.indent > indent) {
        throw new Error(`YAML line ${cur.lineno}: unexpected indentation in sequence`);
      }
      if (cur.text !== "-" && !cur.text.startsWith("- ")) break;
      const rest = cur.text === "-" ? "" : cur.text.slice(2).trim();
      const lineno = cur.lineno;
      pos++;

      if (rest === "" || rest.startsWith("#")) {
        if (pos < lines.length && lines[pos].indent > indent) {
          arr.push(parseNode(lines[pos].indent));
        } else {
          arr.push(null);
        }
        continue;
      }
      if (rest === "|" || rest === ">") {
        arr.push(consumeBlockScalar(indent, lineno, rest));
        continue;
      }

      const inlineKv = splitKeyValue(rest);
      if (inlineKv !== null) {
        const obj: Record<string, unknown> = {};
        const key = unquoteKey(inlineKv[0], lineno);
        const valRaw = stripInlineComment(inlineKv[1]).trim();
        if (valRaw === "|" || valRaw === ">") {
          obj[key] = consumeBlockScalar(indent + 2, lineno, valRaw);
        } else if (valRaw === "") {
          if (pos < lines.length && lines[pos].indent > indent + 1) {
            obj[key] = parseNode(lines[pos].indent);
          } else {
            obj[key] = null;
          }
        } else {
          obj[key] = parseScalar(valRaw, lineno);
        }
        if (pos < lines.length && lines[pos].indent > indent) {
          const itemIndent = lines[pos].indent;
          const extra = parseMapping(itemIndent);
          Object.assign(obj, extra);
        }
        arr.push(obj);
        continue;
      }

      arr.push(parseScalar(rest, lineno));
    }
    return arr;
  }

  function parseMapping(indent: number): Record<string, unknown> {
    const obj: Record<string, unknown> = {};
    while (pos < lines.length) {
      const cur = lines[pos];
      if (cur.indent < indent) break;
      if (cur.indent > indent) {
        throw new Error(`YAML line ${cur.lineno}: unexpected indentation in mapping`);
      }
      if (cur.text === "-" || cur.text.startsWith("- ")) break;
      const kv = splitKeyValue(cur.text);
      if (!kv) {
        throw new Error(`YAML line ${cur.lineno}: expected key: value`);
      }
      const key = unquoteKey(kv[0], cur.lineno);
      const valRaw = stripInlineComment(kv[1]).trim();
      const lineno = cur.lineno;
      pos++;

      if (valRaw === "|" || valRaw === ">") {
        obj[key] = consumeBlockScalar(indent, lineno, valRaw);
      } else if (valRaw === "") {
        if (pos < lines.length && lines[pos].indent > indent) {
          obj[key] = parseNode(lines[pos].indent);
        } else if (
          pos < lines.length &&
          lines[pos].indent === indent &&
          (lines[pos].text === "-" || lines[pos].text.startsWith("- "))
        ) {
          obj[key] = parseSequence(indent);
        } else {
          obj[key] = null;
        }
      } else {
        obj[key] = parseScalar(valRaw, lineno);
      }
    }
    return obj;
  }

  const result = parseNode(lines[0].indent);
  if (pos < lines.length) {
    throw new Error(`YAML line ${lines[pos].lineno}: trailing content`);
  }
  return result;
}

function formatScalar(val: unknown): string {
  if (val === null || val === undefined) return "null";
  if (typeof val === "boolean" || typeof val === "number") return String(val);
  const str = String(val);
  if (
    str === "" ||
    str === "true" ||
    str === "false" ||
    str === "null" ||
    str === "~" ||
    /^-?\d+(\.\d+)?$/.test(str) ||
    /[:#[\]{},&*!|>'"%@`?]/.test(str) ||
    /^\s|\s$/.test(str) ||
    str.includes("\n")
  ) {
    return JSON.stringify(str);
  }
  return str;
}

export function stringifyYaml(value: unknown, indent = 0): string {
  const pad = " ".repeat(indent);
  if (Array.isArray(value)) {
    if (value.length === 0) return "[]";
    return value
      .map((item) => {
        if (item !== null && typeof item === "object") {
          const nested = stringifyYaml(item, indent + 2);
          const trimmed = nested.replace(/^ +/, "");
          return `${pad}- ${trimmed}`;
        }
        return `${pad}- ${formatScalar(item)}`;
      })
      .join("\n");
  }
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>);
    if (entries.length === 0) return "{}";
    return entries
      .map(([k, v]) => {
        const keyStr = /^[A-Za-z0-9_.-]+$/.test(k) ? k : JSON.stringify(k);
        if (Array.isArray(v)) {
          if (v.length === 0) return `${pad}${keyStr}: []`;
          return `${pad}${keyStr}:\n${stringifyYaml(v, indent + 2)}`;
        }
        if (v !== null && typeof v === "object") {
          if (Object.keys(v as Record<string, unknown>).length === 0) return `${pad}${keyStr}: {}`;
          return `${pad}${keyStr}:\n${stringifyYaml(v, indent + 2)}`;
        }
        return `${pad}${keyStr}: ${formatScalar(v)}`;
      })
      .join("\n");
  }
  return `${pad}${formatScalar(value)}`;
}
