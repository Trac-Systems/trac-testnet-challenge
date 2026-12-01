// Reads a custom mission's `export const meta = { ... }` as plain data. Saving or loading a mission never runs its code;
// the module is imported only when the user starts it with mission_run.

const metaStart = /^export\s+const\s+meta\s*=\s*/gm;
const runExport = /^export\s+(?:async\s+function\s+run\s*\(|const\s+run\s*=\s*async\b)/m;
const maxDepth = 8;
const literalError = "Write meta as a plain literal: export const meta = { id: '...', area: '...', ... };";

export function readPluginMeta(source) {
  if (!runExport.test(source)) throw new Error('Export an async run(kit) function.');
  const starts = [...source.matchAll(metaStart)];
  if (starts.length !== 1) throw new Error('Export meta with the mission ID, a listed area, a label and a description.');
  const reader = new LiteralReader(source, starts[0].index + starts[0][0].length);
  const meta = reader.value(0);
  if (!/^[ \t]*(?:;|\r?\n|\/\/|\/\*|$)/.test(source.slice(reader.at, reader.at + 64))) throw new Error(literalError);
  return meta;
}

class LiteralReader {
  constructor(source, at) {
    this.source = source;
    this.at = at;
  }

  space() {
    for (;;) {
      const rest = this.source.slice(this.at, this.at + 2);
      if (/^\s/.test(rest)) this.at++;
      else if (rest === '//') this.at = this.#find('\n', this.at);
      else if (rest === '/*') this.at = this.#find('*/', this.at + 2) + 2;
      else return;
    }
  }

  #find(text, from) {
    const index = this.source.indexOf(text, from);
    return index === -1 ? this.source.length : index;
  }

  value(depth) {
    if (depth > maxDepth) throw new Error(literalError);
    this.space();
    const char = this.source[this.at];
    if (char === '{') return this.#object(depth);
    if (char === '[') return this.#array(depth);
    if (char === '"' || char === "'") return this.#string();
    const word = /^(?:true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)(?![\w$])/.exec(this.source.slice(this.at, this.at + 64));
    if (!word) throw new Error(literalError);
    this.at += word[0].length;
    return JSON.parse(word[0]);
  }

  #object(depth) {
    const result = Object.create(null);
    this.at++;
    for (;;) {
      this.space();
      if (this.source[this.at] === '}') { this.at++; return { ...result }; }
      let key;
      const char = this.source[this.at];
      if (char === '"' || char === "'") key = this.#string();
      else {
        const name = /^[A-Za-z_$][\w$]*/.exec(this.source.slice(this.at, this.at + 128));
        if (!name) throw new Error(literalError);
        key = name[0];
        this.at += key.length;
      }
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') throw new Error(literalError);
      this.space();
      if (this.source[this.at++] !== ':') throw new Error(literalError);
      result[key] = this.value(depth + 1);
      if (!this.#separator('}')) return { ...result };
    }
  }

  #array(depth) {
    const result = [];
    this.at++;
    for (;;) {
      this.space();
      if (this.source[this.at] === ']') { this.at++; return result; }
      if (result.length >= 256) throw new Error(literalError);
      result.push(this.value(depth + 1));
      if (!this.#separator(']')) return result;
    }
  }

  // Returns true to continue with another entry, false after consuming the closing bracket.
  #separator(close) {
    this.space();
    const char = this.source[this.at++];
    if (char === ',') return true;
    if (char === close) return false;
    throw new Error(literalError);
  }

  #string() {
    const quote = this.source[this.at++];
    let text = '';
    for (;;) {
      const char = this.source[this.at++];
      if (char === undefined || char === '\n') throw new Error(literalError);
      if (char === quote) return text;
      if (char !== '\\') { text += char; continue; }
      const escaped = this.source[this.at++];
      const simple = { n: '\n', t: '\t', r: '\r', '\\': '\\', "'": "'", '"': '"', '/': '/', b: '\b', f: '\f' }[escaped];
      if (simple !== undefined) { text += simple; continue; }
      const unicode = escaped === 'u' && /^[0-9a-fA-F]{4}/.exec(this.source.slice(this.at, this.at + 4));
      if (!unicode) throw new Error(literalError);
      text += String.fromCharCode(parseInt(unicode[0], 16));
      this.at += 4;
    }
  }
}
