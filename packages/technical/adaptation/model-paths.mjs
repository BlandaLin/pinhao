import path from 'node:path';
import { isUtf8 } from 'node:buffer';

// Match the spellings produced by the filesystem, JSON-in-JSON tool messages and file URLs.
// Only configured roots carry relative addresses. Other filesystem locations are opaque.
const separator = String.raw`(?:/|\\{1,8}|%(?:2f|5c))`;
function rootPattern(root) {
  return root.replaceAll('\\', '/').split('/').map(part => {
    const encoded = encodeURIComponent(part);
    const forms = [...new Set([part, encodeURI(part), encoded, encoded.replaceAll('%20', '+')])];
    return `(?:${forms.map(value => RegExp.escape(value)).join('|')})`;
  }).join(separator);
}

const filesystemPrefixes = [
  String.raw`file:/{2,}`,
  String.raw`[a-z](?::|%3a)(?:[\\/]|%5c|%2f)`,
  String.raw`(?:\\\\|//|%5c%5c)[^\\/ "'<>]+?(?:[\\/]|%5c)`,
  String.raw`(?:/|%2f)(?:home|users|tmp|private|var|opt|usr|mnt|volumes|etc|srv|media)(?:/|%2f)`,
];
const otherPath = new RegExp(String.raw`(?<![\w./:+%-])(?:${filesystemPrefixes.join('|')})[^"'<>\r\n,;)}\]]*`, 'gi');
const filesystemErrorPath = /(\b(?:open|stat|lstat|scandir|realpath|mkdir|unlink|rename|copyfile)\s+)(['"])(\/[^'"\r\n]*)\2/gi;

export function createModelPathProjection({ gameDir, workspaceDir, readDir, readRoots = [], project = {}, statePath } = {}) {
  const roots = new Map();
  const add = (directory, label) => {
    if (!directory) return;
    const fsPath = /^[a-z]:[\\/]|^\\\\/i.test(directory) ? path.win32 : directory.startsWith('/') ? path.posix : path;
    const absolute = fsPath.resolve(directory);
    if (absolute !== fsPath.parse(absolute).root && !roots.has(absolute)) roots.set(absolute, label);
  };
  add(gameDir, '<source>');
  add(workspaceDir, '<work>');
  add(readDir, '<read-source>');
  readRoots.forEach((root, index) => add(root, `<read-source-${index + 1}>`));
  add(project.sourceDir, '<project-source>');
  add(project.gameDir, '<game>');
  add(project.workspaceDir, '<project>');
  add(statePath, '<checkpoint>');

  const patterns = [...roots].sort(([a], [b]) => b.length - a.length).map(([root, label]) => ({
    pattern: new RegExp(String.raw`(?:file:\/{2,3}|(?:\\{2,8}|//)\?${separator})?${rootPattern(root)}(?![\p{L}\p{N}_.-])`, 'giu'), label,
  }));
  const redact = (value, key) => {
    // Decode nested JSON before replacing paths, so its delimiters and escape sequences survive.
    if (!/[\\/]|%2f|%5c/i.test(value)) return value;
    if (/^\s*(?:\[|\{)/.test(value)) {
      let parsed;
      try { parsed = JSON.parse(value); } catch { /* Ordinary prose or source code. */ }
      if (parsed) {
        const projected = visit(parsed);
        return JSON.stringify(projected) === JSON.stringify(parsed) ? value : JSON.stringify(projected);
      }
    }
    for (const { pattern, label } of patterns) value = value.replace(pattern, () => label);
    if (/^<(?:source|work|read-source(?:-\d+)?|game|project(?:-source)?)>[\\/]/.test(value) && !/["'\r\n]/.test(value)) {
      value = value.replaceAll('\\', '/');
    }
    if (/(?:Dir|Directory|Root|File|Path)$|^cwd$/i.test(key) && /^\/(?!\/)/.test(value)) return '<host>';
    if (key === 'pointer' && value.startsWith('/')) return value;
    return value.replace(filesystemErrorPath, '$1$2<host>$2').replace(otherPath, '<host>');
  };
  const visit = (value, key = '') => {
    if (typeof value === 'string') return redact(value, key);
    if (Array.isArray(value)) return value.map(item => visit(item));
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([field, item]) => {
      if (field === 'content' && value.encoding === 'base64' && typeof item === 'string') {
        // Binary resources retain their bytes. Text logs can also travel in a base64 page.
        const bytes = Buffer.from(item, 'base64');
        if (!isUtf8(bytes)) return [field, item];
        const text = bytes.toString('utf8'), visible = redact(text, field);
        return [field, visible === text ? item : Buffer.from(visible).toString('base64')];
      }
      const pointer = value.op && (field === 'path' || field === 'from');
      return [redact(field, ''), visit(item, pointer ? 'pointer' : field)];
    }));
    return value;
  };
  return visit;
}
