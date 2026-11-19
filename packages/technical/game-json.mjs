// Game data can carry a UTF-16 byte-order mark. Project metadata is always UTF-8.
const decoders = Object.fromEntries(['utf-8', 'utf-16le', 'utf-16be'].map(encoding =>
  [encoding, new TextDecoder(encoding, { fatal: true, ignoreBOM: true })]));

export function gameJsonEncoding(bytes) {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return 'utf-16le';
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return 'utf-16be';
  return 'utf-8';
}

export function decodeGameJsonText(bytes) {
  const encoding = gameJsonEncoding(bytes);
  const decoded = decoders[encoding].decode(bytes);
  const bom = decoded.startsWith('\uFEFF');
  return { text: bom ? decoded.slice(1) : decoded, encoding, bom };
}

export function decodeGameJson(bytes) {
  const { text, encoding, bom } = decodeGameJsonText(bytes);
  return { value: JSON.parse(text), encoding, bom };
}

export function encodeGameJsonText(text, { encoding, bom }) {
  const content = bom ? '\uFEFF' + text : text;
  if (encoding === 'utf-8') return Buffer.from(content, 'utf8');
  if (encoding !== 'utf-16le' && encoding !== 'utf-16be') throw new Error('不支持的 JSON 编码');
  const bytes = Buffer.from(content, 'utf16le');
  return encoding === 'utf-16be' ? bytes.swap16() : bytes;
}
