/**
 * Compact, lossless rendering of a persisted contract body.
 *
 * The role prompt must carry the authoritative policy and plan without
 * becoming a second, drifting copy of them:
 *
 * - A pretty-printed JSON dump is complete but unreadable and long. The
 *   model has to diff two JSON blobs to find one field.
 * - A summary drops execution facts (argv, cwd, sourceRefs, digests). For a
 *   role without a contract read path that makes the facts unreadable,
 *   which the runtime forbids.
 *
 * This renderer keeps every field and prints one field group per line, so
 * the prompt stays scannable and the round trip stays exact:
 * `parseContractBody(renderContractBody(body))` equals `body`.
 *
 * The format is deliberately small:
 *
 *   {
 *     key: value
 *     record: {k=v; k2=v2}
 *     scalars: [a, b, c]
 *     records: [
 *       id=x; flag=true
 *       id=y; flag=false
 *     ]
 *   }
 *
 * A string value is printed raw when it cannot be confused with the
 * separators, and JSON-quoted otherwise, so the parser stays exact.
 */
const RESERVED_CHARACTERS = new Set([
    ';', '=', ',', '[', ']', '{', '}', '"', '\\', '\n', '\r', '\t',
]);
function isRecord(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function needsQuotes(value) {
    if (value.length === 0)
        return true;
    if (value !== value.trim())
        return true;
    if ([...value].some(character => RESERVED_CHARACTERS.has(character)))
        return true;
    // Keep a string distinguishable from the JSON scalars it would otherwise parse as.
    return value === 'null' || value === 'true' || value === 'false'
        || /^-?\d+(?:\.\d+)?$/.test(value);
}
function formatString(value) {
    return needsQuotes(value) ? JSON.stringify(value) : value;
}
function formatScalar(value) {
    if (value === null)
        return 'null';
    if (typeof value === 'string')
        return formatString(value);
    if (typeof value === 'number' || typeof value === 'boolean')
        return String(value);
    return JSON.stringify(value) ?? 'null';
}
/** Render one field value: scalar, inline record, inline array or block array. */
function renderField(field) {
    if (Array.isArray(field)) {
        if (field.length === 0)
            return '[]';
        if (field.every(item => !isRecord(item))) {
            return '[' + field.map(item => formatScalar(item)).join(', ') + ']';
        }
        return '[\n' + field.map(item => '    ' + renderItem(item)).join('\n') + '\n  ]';
    }
    if (isRecord(field))
        return renderRecord(field);
    return formatScalar(field);
}
function renderRecord(record) {
    return '{' + Object.entries(record)
        .map(([key, field]) => key + '=' + renderField(field))
        .join('; ') + '}';
}
function renderItem(item) {
    if (isRecord(item)) {
        return Object.entries(item)
            .map(([key, field]) => key + '=' + renderField(field))
            .join('; ');
    }
    return formatScalar(item);
}
/** Render a contract body as one field group per line, keeping every field. */
export function renderContractBody(value) {
    if (!isRecord(value))
        return formatScalar(value);
    const lines = Object.entries(value).map(([key, field]) => '  ' + key + ': ' + renderField(field));
    return '{\n' + lines.join('\n') + '\n}';
}
/** Split on a separator that is not inside a quoted string or a bracket group. */
function splitTopLevel(text, separator) {
    const parts = [];
    let buffer = '';
    let inQuote = false;
    let isEscaped = false;
    let level = 0;
    for (let index = 0; index < text.length; index += 1) {
        const character = text[index];
        if (isEscaped) {
            buffer += character;
            isEscaped = false;
            continue;
        }
        if (inQuote) {
            buffer += character;
            if (character === '\\')
                isEscaped = true;
            else if (character === '"')
                inQuote = false;
            continue;
        }
        if (character === '"') {
            inQuote = true;
            buffer += character;
            continue;
        }
        if (character === '[' || character === '{')
            level += 1;
        if (character === ']' || character === '}')
            level -= 1;
        if (level === 0 && text.startsWith(separator, index)) {
            parts.push(buffer);
            buffer = '';
            index += separator.length - 1;
            continue;
        }
        buffer += character;
    }
    parts.push(buffer);
    return parts;
}
function parseScalar(text) {
    const trimmed = text.trim();
    if (trimmed.startsWith('"'))
        return JSON.parse(trimmed);
    if (trimmed === 'null')
        return null;
    if (trimmed === 'true')
        return true;
    if (trimmed === 'false')
        return false;
    if (/^-?\d+(?:\.\d+)?$/.test(trimmed))
        return Number(trimmed);
    return trimmed;
}
function parseInlineValue(text) {
    const trimmed = text.trim();
    if (trimmed.startsWith('{')) {
        if (!trimmed.endsWith('}'))
            throw new Error('unterminated contract record: ' + trimmed);
        return parseInlineRecord(trimmed.slice(1, -1));
    }
    if (trimmed.startsWith('[')) {
        if (!trimmed.endsWith(']'))
            throw new Error('unterminated contract array: ' + trimmed);
        const inner = trimmed.slice(1, -1).trim();
        if (inner.length === 0)
            return [];
        return splitTopLevel(inner, ', ').map(item => parseInlineValue(item));
    }
    return parseScalar(trimmed);
}
function parseInlineRecord(body) {
    const record = {};
    if (body.trim().length === 0)
        return record;
    for (const part of splitTopLevel(body, '; ')) {
        const separator = part.indexOf('=');
        if (separator < 0)
            throw new Error('invalid contract field: ' + part);
        record[part.slice(0, separator)] = parseInlineValue(part.slice(separator + 1));
    }
    return record;
}
/** Parse a rendered contract body back into the original value. */
export function parseContractBody(text) {
    const lines = text.split('\n');
    if (lines[0] !== '{' || lines[lines.length - 1] !== '}') {
        throw new Error('invalid contract body envelope');
    }
    const body = {};
    let index = 1;
    while (index < lines.length - 1) {
        const line = lines[index];
        const match = /^ {2}([^:]+): (.*)$/.exec(line);
        if (!match)
            throw new Error('invalid contract body line: ' + line);
        const key = match[1];
        const raw = match[2];
        if (raw === '[') {
            const items = [];
            index += 1;
            while (index < lines.length - 1 && lines[index] !== '  ]') {
                const item = lines[index];
                if (!item.startsWith('    '))
                    throw new Error('invalid contract array item: ' + item);
                const content = item.slice(4);
                items.push(content.includes('=') && !content.trimStart().startsWith('"')
                    ? parseInlineRecord(content)
                    : parseInlineValue(content));
                index += 1;
            }
            if (index >= lines.length - 1)
                throw new Error('unterminated contract array');
            index += 1;
            body[key] = items;
            continue;
        }
        body[key] = parseInlineValue(raw);
        index += 1;
    }
    return body;
}
