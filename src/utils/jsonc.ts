/**
 * JSONC lexical primitives for the config file: shared by `hotdog rescue`,
 * the boot peek, extension manifest diagnostics and the settings editor.
 * Two offset disciplines:
 * - stripJsonc NORMALIZES (JSONC-isms vanish, offsets shift): feed the
 *   result to JSON.parse.
 * - maskJsonc/maskJsoncComments blank to SAME-LENGTH whitespace (offsets
 *   1:1, so a range located in masked text points at the shipped file).
 *   maskJsoncComments is comments-only: a BOM and trailing commas ride.
 */


export interface JsoncIssue {
  kind: "comment" | "trailing-comma" | "bom";
  line: number;
}

/**
 * Replace JSONC-isms with whitespace (newlines preserved so line numbers stay
 * aligned) and report each repair. String-aware: `"http://x"` is untouched.
 */
export function stripJsonc(src: string): { text: string; issues: JsoncIssue[] } {
  const issues: JsoncIssue[] = [];
  const n = src.length;
  let out = "";
  let i = 0;
  let line = 1;

  if (src.charCodeAt(0) === 0xfeff) {
    issues.push({ kind: "bom", line: 1 });
    i = 1;
  }

  while (i < n) {
    const c = src[i]!;
    if (c === '"') {
      out += c;
      i++;
      while (i < n) {
        const s = src[i]!;
        out += s;
        i++;
        if (s === "\\" && i < n) {
          if (src[i] === "\n") line++;
          out += src[i]!;
          i++;
          continue;
        }
        if (s === "\n") line++;
        if (s === '"') break;
      }
      continue;
    }
    if (c === "/" && src[i + 1] === "/") {
      const at = line;
      while (i < n && src[i] !== "\n") i++;
      issues.push({ kind: "comment", line: at });
      continue;
    }
    if (c === "/" && src[i + 1] === "*") {
      const at = line;
      i += 2;
      while (i < n && !(src[i] === "*" && src[i + 1] === "/")) {
        if (src[i] === "\n") {
          line++;
          out += "\n";
        }
        i++;
      }
      i += 2;
      issues.push({ kind: "comment", line: at });
      continue;
    }
    if (c === ",") {
      let j = i + 1;
      while (j < n && /\s/.test(src[j]!)) j++;
      if (src[j] === "}" || src[j] === "]") {
        issues.push({ kind: "trailing-comma", line });
        out += " ";
        i++;
        continue;
      }
    }
    if (c === "\n") line++;
    out += c;
    i++;
  }
  return { text: out, issues };
}

/** Recursion ceiling for the text scanners (findJsonError, the enum walker);
 *  config files nest in the tens. */
export const MAX_SCAN_DEPTH = 2000;

/**
 * Engine-independent syntax locator: returns the index of the first token
 * that violates JSON grammar, or null when the text parses (or nests too
 * deeply to scan). JSON.parse error messages carry no position, so rescue
 * needs its own scan to point at the offending line.
 */
export function findJsonError(text: string): number | null {
  const n = text.length;
  let i = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  let failAt = i;
  let depth = 0;
  let gaveUp = false;

  const note = (pos: number): false => {
    if (pos >= failAt) failAt = pos;
    return false;
  };
  const isWs = (c: string | undefined): boolean =>
    c === " " || c === "\t" || c === "\n" || c === "\r";
  const ws = () => {
    while (i < n && isWs(text[i])) i++;
  };
  const eat = (word: string): boolean => {
    if (text.startsWith(word, i)) {
      i += word.length;
      return true;
    }
    return note(i);
  };

  const parseString = (): boolean => {
    if (text[i] !== '"') return note(i);
    i++;
    while (i < n) {
      const c = text[i]!;
      if (c === '"') {
        i++;
        return true;
      }
      if (c === "\\") {
        i++;
        const e = text[i];
        if (!e || !'"\\/bfnrtu'.includes(e)) return note(i);
        if (e === "u") {
          for (let k = 1; k <= 4; k++) {
            const h = text[i + k];
            if (!h || !/[0-9a-fA-F]/.test(h)) return note(i + k);
          }
          i += 4;
        }
        i++;
        continue;
      }
      if (c.charCodeAt(0) < 0x20) return note(i);
      i++;
    }
    return note(n); // unterminated string
  };

  const parseNumber = (): boolean => {
    const start = i;
    if (text[i] === "-") i++;
    if (text[i] === "0") {
      i++;
      if (text[i] && /[0-9]/.test(text[i]!)) return note(i); // leading zero
    } else if (text[i] && /[1-9]/.test(text[i]!)) {
      while (text[i] && /[0-9]/.test(text[i]!)) i++;
    } else {
      return note(start);
    }
    if (text[i] === ".") {
      i++;
      if (!text[i] || !/[0-9]/.test(text[i]!)) return note(i);
      while (text[i] && /[0-9]/.test(text[i]!)) i++;
    }
    if (text[i] === "e" || text[i] === "E") {
      i++;
      if (text[i] === "+" || text[i] === "-") i++;
      if (!text[i] || !/[0-9]/.test(text[i]!)) return note(i);
      while (text[i] && /[0-9]/.test(text[i]!)) i++;
    }
    return true;
  };

  const parseValue = (): boolean => {
    // Depth guard: recursive descent blows the JS stack somewhere past 10k
    // (JSON.parse handles 20k+) -- it RangeError'd out of rescue instead of
    // reporting. Too deep to scan = verdict null, like any unlocatable grammar.
    if (depth >= MAX_SCAN_DEPTH) {
      gaveUp = true;
      return true;
    }
    depth++;
    const ok = parseNested();
    depth--;
    return ok;
  };

  const parseNested = (): boolean => {
    ws();
    const c = text[i];
    if (c === undefined) return note(n);
    if (c === "{") return parseObject();
    if (c === "[") return parseArray();
    if (c === '"') return parseString();
    if (c === "-" || /[0-9]/.test(c)) return parseNumber();
    if (c === "t") return eat("true");
    if (c === "f") return eat("false");
    if (c === "n") return eat("null");
    return note(i);
  };

  const parseObject = (): boolean => {
    i++; // {
    ws();
    if (text[i] === "}") {
      i++;
      return true;
    }
    for (;;) {
      ws();
      if (!parseString()) return false;
      ws();
      if (text[i] !== ":") return note(i);
      i++;
      if (!parseValue()) return false;
      ws();
      if (text[i] === ",") {
        i++;
        continue;
      }
      if (text[i] === "}") {
        i++;
        return true;
      }
      return note(i);
    }
  };

  const parseArray = (): boolean => {
    i++; // [
    ws();
    if (text[i] === "]") {
      i++;
      return true;
    }
    for (;;) {
      if (!parseValue()) return false;
      ws();
      if (text[i] === ",") {
        i++;
        continue;
      }
      if (text[i] === "]") {
        i++;
        return true;
      }
      return note(i);
    }
  };

  const parsed = parseValue();
  if (gaveUp) return null;
  if (!parsed) return failAt;
  ws();
  if (i < n) {
    note(i); // trailing garbage
    return failAt;
  }
  return null;
}

/** Quoted keys at object depth 1 (string-aware); used for unknown/duplicate checks. */
export function scanTopLevelKeys(text: string): Array<{ key: string; line: number }> {
  return scanKeys(text, 1);
}

/** Quoted keys at object depth 1..maxDepth (string-aware), each with its
 *  depth. maxDepth > 1 feeds the REMOVED_KEYS tombstone stage: retired keys
 *  lived nested, a top-level-only scan would miss them. */
export function scanKeys(text: string, maxDepth: number): Array<{ key: string; line: number; depth: number }> {
  const keys: Array<{ key: string; line: number; depth: number }> = [];
  const n = text.length;
  let i = 0;
  let depth = 0;
  let line = 1;
  while (i < n) {
    const c = text[i]!;
    if (c === "\n") {
      line++;
      i++;
      continue;
    }
    if (c === '"') {
      const startLine = line;
      let j = i + 1;
      while (j < n) {
        const s = text[j]!;
        if (s === "\\") {
          if (text[j + 1] === "\n") line++;
          j += 2;
          continue;
        }
        if (s === "\n") line++;
        if (s === '"') break;
        j++;
      }
      let k = j + 1;
      while (k < n && /\s/.test(text[k]!)) k++;
      if (depth >= 1 && depth <= maxDepth && text[k] === ":") {
        keys.push({ key: text.slice(i + 1, j), line: startLine, depth });
      }
      i = j + 1;
      continue;
    }
    if (c === "{" || c === "[") depth++;
    if (c === "}" || c === "]") depth--;
    i++;
  }
  return keys;
}

/**
 * Every string VALUE in the file (not keys, not strings nested inside them):
 * opening-quote index and line, depth. Comments and trailing commas are not
 * masked here -- callers pass maskJsonc(text) when they need positions that
 * match the shipped bytes.
 */
export function scanStringValues(
  text: string,
  maxDepth: number,
): Array<{ value: string; line: number; index: number; depth: number }> {
  const values: Array<{ value: string; line: number; index: number; depth: number }> = [];
  const n = text.length;
  let i = 0;
  let depth = 0;
  let line = 1;
  while (i < n) {
    const c = text[i]!;
    if (c === "\n") {
      line++;
      i++;
      continue;
    }
    if (c === '"') {
      const startLine = line;
      const start = i;
      let j = i + 1;
      while (j < n) {
        const s = text[j]!;
        if (s === "\\") {
          if (text[j + 1] === "\n") line++;
          j += 2;
          continue;
        }
        if (s === "\n") line++;
        if (s === '"') break;
        j++;
      }
      let k = j + 1;
      while (k < n && /\s/.test(text[k]!)) k++;
      // A key is a string followed by ':' -- everything else at object/array
      // depth is a value.
      if (depth >= 1 && depth <= maxDepth && text[k] !== ":") {
        values.push({ value: text.slice(start + 1, j), line: startLine, index: start, depth });
      }
      i = j + 1;
      continue;
    }
    if (c === "{" || c === "[") depth++;
    if (c === "}" || c === "]") depth--;
    i++;
  }
  return values;
}

export function lineColAt(text: string, index: number): { line: number; column: number } {
  let line = 1;
  let lineStart = 0;
  for (let i = 0; i < index && i < text.length; i++) {
    if (text[i] === "\n") {
      line++;
      lineStart = i + 1;
    }
  }
  return { line, column: index - lineStart + 1 };
}

/** Excerpt of the offending line with a caret under the column. */
export function errorExcerpt(text: string, index: number): string {
  const { line, column } = lineColAt(text, index);
  const lines = text.split("\n");
  const snippet = (lines[line - 1] ?? "").replace(/\t/g, " ");
  const num = String(line);
  return (
    `  line ${num}:\n` +
    `  ${snippet}\n` +
    `  ${" ".repeat(Math.max(0, column - 1))}^`
  );
}

/** Comments -> SAME-LENGTH spaces (newlines kept) so offsets map 1:1 back.
 *  Strings are walked untouched (their braces and slashes are content). A
 *  BOM stays and trailing commas survive: the settings locator relies on
 *  this grace and fails closed on a BOM. */
export function maskJsoncComments(src: string): string {
  const n = src.length;
  const chars = src.split("");
  let i = src.charCodeAt(0) === 0xfeff ? 1 : 0;
  while (i < n) {
    const c = src[i]!;
    if (c === '"') {
      i++;
      while (i < n) {
        const s = src[i]!;
        if (s === "\\") {
          i += 2;
          continue;
        }
        i++;
        if (s === '"') break;
      }
      continue;
    }
    if (c === "/" && src[i + 1] === "/") {
      while (i < n && src[i] !== "\n") {
        chars[i] = " ";
        i++;
      }
      continue;
    }
    if (c === "/" && src[i + 1] === "*") {
      chars[i] = " ";
      chars[i + 1] = " ";
      i += 2;
      while (i < n && !(src[i] === "*" && src[i + 1] === "/")) {
        if (src[i] !== "\n") chars[i] = " ";
        i++;
      }
      if (i < n) {
        chars[i] = " ";
        i++;
        if (i < n) {
          chars[i] = " ";
          i++;
        }
      }
      continue;
    }
    i++;
  }
  return chars.join("");
}

/** All JSONC-isms -> SAME-LENGTH whitespace (comments, trailing commas and
 *  the BOM blanked in place, offsets 1:1): JSON.parse(mask) yields exactly
 *  the value loadConfig sees after stripping. */
export function maskJsonc(src: string): string {
  const chars = maskJsoncComments(src).split("");
  if (chars[0] === "\uFEFF") chars[0] = " ";
  // Trailing commas (outside strings): stripJsonc's rule (next significant
  // char is } or ]), blanked in place.
  let inStr = false;
  for (let p = 0; p < chars.length; p++) {
    const ch = chars[p]!;
    if (inStr) {
      if (ch === "\\") p++;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') {
      inStr = true;
      continue;
    }
    if (ch === ",") {
      let q = p + 1;
      while (q < chars.length && /\s/.test(chars[q]!)) q++;
      if (chars[q] === "}" || chars[q] === "]") chars[p] = " ";
    }
  }
  return chars.join("");
}

/** t[i] must be a '"' -> index just past the closing quote, or -1 (unterminated). */
export function stringEnd(t: string, i: number): number {
  if (t[i] !== '"') return -1;
  let j = i + 1;
  while (j < t.length) {
    const s = t[j]!;
    if (s === "\\") {
      j += 2;
      continue;
    }
    if (s === '"') return j + 1;
    j++;
  }
  return -1;
}
