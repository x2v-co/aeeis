/**
 * Hiding credential values and secret-looking tokens in what leaves the login browser (credential vault design §5.4,
 * §8). One table per Run, in memory only: every value the Run used, in the forms a page or a log is likely to show it
 * (as typed, JSON-escaped, URL-encoded, HTML-escaped, base64 at any alignment). A hit becomes `[已隐藏：<label>]` and
 * is reported, because a hit means some other layer leaked.
 *
 * The streaming form for the relay (§6) comes with the relay in stage 6b.
 */

/** Formats of secrets a site may hand out after login (§5.4). Replaced whether or not they came from the vault. */
export const SECRET_FORMATS: ReadonlyArray<{ name: string; pattern: RegExp }> = [
  { name: 'github', pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/g },
  { name: 'gitlab', pattern: /\bglpat-[A-Za-z0-9_-]{20,}/g },
  { name: 'api-key', pattern: /\bsk-[A-Za-z0-9_-]{16,}/g },
  { name: 'slack', pattern: /\bxox[abp]-[A-Za-z0-9-]{10,}/g },
  { name: 'aws', pattern: /\bAKIA[0-9A-Z]{16}\b/g },
  { name: 'jwt', pattern: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g },
  // A private key block, or its start when the end never came: everything after BEGIN is hidden.
  { name: 'private-key', pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----(?:[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----|[\s\S]*$)/g },
];
export const FORMAT_LABEL = '疑似密钥';

export interface RedactionHit { label: string; kind: 'value' | 'format'; name?: string }
export interface Redacted { text: string; hits: RedactionHit[] }

const MIN_FORM = 8;
const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * The stretch of base64 that does not depend on the bytes around the value, for each of the three alignments the
 * value can have inside a longer encoded string; both alphabets.
 */
function base64Cores(value: string): string[] {
  const bytes = Buffer.from(value, 'utf8');
  const cores: string[] = [];
  for (const offset of [0, 1, 2]) {
    const padded = Buffer.concat([Buffer.alloc(offset), bytes]);
    const encoded = padded.toString('base64');
    // Characters mixing the zero padding in front, and the last group that mixes what comes after, are dropped.
    const start = offset === 0 ? 0 : offset + 1;
    const end = Math.floor(padded.length / 3) * 4;
    const core = encoded.slice(start, end);
    cores.push(core, core.replace(/\+/g, '-').replace(/\//g, '_'));
  }
  // At offset 0 a value whose length is a multiple of three ends cleanly, padding and all.
  if (bytes.length % 3 !== 0) cores.push(bytes.toString('base64'), bytes.toString('base64url'));
  return cores;
}

/** The forms one value is looked for in. */
export function valueForms(value: string): string[] {
  const json = JSON.stringify(value).slice(1, -1);
  const asciiJson = json.replace(/[\u007f-￿]/g, char => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`);
  const url = encodeURIComponent(value);
  const html = value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  const forms = [
    value, json, asciiJson, asciiJson.replace(/\\u([0-9a-f]{4})/g, (_, hex: string) => `\\u${hex.toUpperCase()}`), json.replace(/\//g, '\\/'),
    url, url.replace(/%20/g, '+'), url.replace(/%[0-9A-F]{2}/g, code => code.toLowerCase()), html,
    ...base64Cores(value),
  ];
  return [...new Set(forms)].filter(form => form.length >= MIN_FORM);
}

export class RedactionTable {
  private readonly entries = new Map<string, string>();
  private pattern: RegExp | undefined;

  /** Adds a value under the label the placeholder shows (the credential's name, never the value). */
  add(label: string, value: string): void {
    for (const form of valueForms(value)) if (!this.entries.has(form)) this.entries.set(form, label);
    this.pattern = undefined;
  }
  get size(): number { return this.entries.size; }
  clear(): void { this.entries.clear(); this.pattern = undefined; }

  /** Longest form first, so a JSON-escaped value is not left half-replaced by the raw one. */
  private compiled(): RegExp | undefined {
    if (!this.entries.size) return undefined;
    this.pattern ??= new RegExp([...this.entries.keys()].sort((a, b) => b.length - a.length).map(escapeRegExp).join('|'), 'g');
    return this.pattern;
  }

  redact(text: string): Redacted {
    const hits: RedactionHit[] = [];
    let out = text;
    const values = this.compiled();
    if (values) out = out.replace(values, match => { const label = this.entries.get(match)!; hits.push({ label, kind: 'value' }); return placeholder(label); });
    for (const { name, pattern } of SECRET_FORMATS) {
      out = out.replace(pattern, () => { hits.push({ label: FORMAT_LABEL, kind: 'format', name }); return placeholder(FORMAT_LABEL); });
    }
    return { text: out, hits };
  }

  /**
   * Every string inside a JSON-like value (tool output, events), object keys included: a header map or a parsed
   * query string can carry a value as a key. Two keys that become the same placeholder get a counter.
   */
  redactDeep<T>(value: T, hits: RedactionHit[] = []): { value: T; hits: RedactionHit[] } {
    const text = (item: string) => { const result = this.redact(item); hits.push(...result.hits); return result.text; };
    const walk = (item: unknown): unknown => {
      if (typeof item === 'string') return text(item);
      if (Array.isArray(item)) return item.map(walk);
      if (item && typeof item === 'object') {
        const out: Record<string, unknown> = {};
        for (const [key, inner] of Object.entries(item)) {
          const base = text(key);
          let name = base;
          for (let n = 2; Object.hasOwn(out, name); n += 1) name = `${base} (${n})`;
          out[name] = walk(inner);
        }
        return out;
      }
      return item;
    };
    return { value: walk(value) as T, hits };
  }
}

export const placeholder = (label: string) => `[已隐藏：${label.replace(/[[\]]/g, '')}]`;
