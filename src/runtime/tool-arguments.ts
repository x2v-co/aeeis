type Fields = Record<string, unknown>;
const record = (value: unknown): Fields | undefined => value && typeof value === 'object' && !Array.isArray(value) ? value as Fields : undefined;

/** Tools whose own "input" is an address or a search, never JSON: {"input": "{\"input\": \"https://…\"}"} is the slip there
 * (25 page fetches refused as "URL 无效" up to 2026-12-21). Other tools with an "input" may really take JSON text. */
const PLAIN_TEXT_INPUT_TOOL_IDS: ReadonlySet<string> = new Set(['web-fetch', 'web-search']);
/** AEEIS's own tools that need one text and nothing else, so plain text can only be that. Outside tools are not guessed at. */
const TEXT_FIELD: ReadonlyMap<string, string> = new Map([['shell', 'command'], ['python', 'code'], ['read', 'path']]);

/** True when the tool refuses a field of this name, in every form its arguments may take. */
function refuses(schema: unknown, field: string): boolean {
  const { properties, additionalProperties, oneOf, anyOf } = record(schema) ?? {};
  const forms = [oneOf, anyOf].find(Array.isArray);
  if (forms && !properties) return forms.length > 0 && forms.every(form => refuses(form, field));
  return additionalProperties === false && Boolean(record(properties)) && !Object.hasOwn(properties as Fields, field);
}
function withoutPurpose(input: unknown, schema: unknown): unknown {
  const fields = record(input);
  if (!fields || typeof fields.purpose !== 'string' || Object.keys(fields).length < 2 || !refuses(schema, 'purpose')) return input;
  const { purpose: _purpose, ...rest } = fields;
  return rest;
}
function jsonObject(text: string): Fields | undefined {
  try { return record(JSON.parse(text)); } catch { return undefined; }
}
function withoutWrapper(toolId: string, input: unknown, schema: unknown): unknown {
  // {"toolId": "shell", "argument": "ls"} arrives as the text alone; {"tool": "shell", "argument": "ls"} as {"input": "ls"}.
  const wrapped = typeof input === 'string' ? { input } : input, fields = record(wrapped);
  if (!fields || Object.keys(fields).join() !== 'input' || typeof fields.input !== 'string') return input;
  const text = fields.input, inner = jsonObject(text);
  if (PLAIN_TEXT_INPUT_TOOL_IDS.has(toolId)) return typeof inner?.input === 'string' ? inner : wrapped;
  if (!refuses(schema, 'input')) return input;
  if (inner) return inner;
  const field = TEXT_FIELD.get(toolId);
  // Text that starts like JSON is a damaged set of arguments, not a command.
  return field && !refuses(schema, field) && text.trim() && !/^\s*[{[]/.test(text) ? { [field]: text } : input;
}

/**
 * The arguments a call means when it put them in the wrong wrapping: as JSON text, as the plain text of the tool's only
 * needed field, or with the call's "purpose" among them. Ten such calls used up the failure allowance of the news video Run
 * of 2026-12-30. Only what the tool would refuse is changed, and the tool still checks the result like any other arguments.
 * Undefined when there is nothing to change.
 */
export function settledArguments(toolId: string, input: unknown, schema: unknown): unknown {
  const settled = withoutPurpose(withoutWrapper(toolId, withoutPurpose(input, schema), schema), schema);
  return JSON.stringify(settled) === JSON.stringify(input) ? undefined : settled;
}
