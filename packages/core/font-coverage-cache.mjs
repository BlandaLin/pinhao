import { sha256 } from '../exchange/index.mjs';

const faceIndex = 0;
const coverageRules = 'python-unicode-whitespace-cmap-v1';

// Match Python str.isspace() and the C0 filter used by Font.coverage.
function requiredCodePoints(text) {
  const points = new Set();
  for (const char of text) {
    const code = char.codePointAt(0);
    if (code <= 0x20 || code === 0x85 || code === 0xA0 || code === 0x1680
        || (code >= 0x2000 && code <= 0x200A) || code === 0x2028 || code === 0x2029
        || code === 0x202F || code === 0x205F || code === 0x3000) continue;
    points.add(code);
  }
  return points;
}

function replaceUnit({ perUnit, references }, id, points) {
  const previous = perUnit.get(id);
  for (const code of previous ?? []) {
    if (points?.has(code)) continue;
    const count = references.get(code) - 1;
    if (count) references.set(code, count);
    else references.delete(code);
  }
  for (const code of points ?? []) {
    if (!previous?.has(code)) references.set(code, (references.get(code) ?? 0) + 1);
  }
  if (points?.size) perUnit.set(id, points);
  else perUnit.delete(id);
}

const glyphLabel = code => `U+${code.toString(16).toUpperCase().padStart(4, '0')}`;

function rememberGlyphs(font, queried, reply, fontHash) {
  const labels = new Set(queried.map(glyphLabel));
  const missing = new Set(reply?.missing);
  if (reply?.sha256 !== fontHash || typeof reply.family !== 'string' || !Array.isArray(reply.missing)
      || reply.required !== queried.length || reply.covered !== queried.length - missing.size
      || reply.missing.length !== missing.size || [...missing].some(label => !labels.has(label))
      || reply.status !== (missing.size ? 'missing_glyphs' : 'passed')) {
    throw new Error('字体字形检查回执无法与当前字体和字符集匹配');
  }
  font.family = reply.family;
  for (const code of queried) font.glyphs.set(code, !missing.has(glyphLabel(code)));
}

export function createFontCoverageCache({ store, workerCall }) {
  const projects = new Map();

  function projectSnapshot(projectId, units, version) {
    const cached = projects.get(projectId);
    if (cached && version !== undefined && store.unitVersion(projectId) === version) {
      if (cached.version === version) return cached;
      const changes = store.unitChangesSince(projectId, cached.version);
      if (changes) {
        const rows = changes.map(id => [id, store.unit(projectId, id)]);
        if (store.unitVersion(projectId) === version) {
          for (const [id, unit] of rows) replaceUnit(cached, id, unit && requiredCodePoints(unit.translation));
          cached.version = version;
          return cached;
        }
      }
    }
    const snapshot = { version, perUnit: new Map(), references: new Map() };
    const byText = new Map();
    for (const { id, translation } of units) {
      let points = byText.get(translation);
      if (!points) byText.set(translation, points = requiredCodePoints(translation));
      replaceUnit(snapshot, id, points);
    }
    if (version === undefined) projects.delete(projectId);
    else projects.set(projectId, snapshot);
    return snapshot;
  }

  return {
    async inspect({ projectId, units, version, fontPath, fontHash, signal }) {
      signal?.throwIfAborted();
      const request = { projectId, fontPath, expectedSha256: fontHash, faceIndex };
      if (process.env.PINHAO_DISABLE_INCREMENTAL_FONT_COVERAGE === '1') {
        projects.delete(projectId);
        return workerCall('fontCoverage', { ...request, texts: units.map(unit => unit.translation) }, signal);
      }
      const snapshot = projectSnapshot(projectId, units, version);
      const fontKey = `${fontHash}:${faceIndex}:${coverageRules}`;
      if (snapshot.font?.key !== fontKey) snapshot.font = { key: fontKey, glyphs: new Map() };
      const font = snapshot.font;
      const points = [...snapshot.references.keys()].sort((left, right) => left - right);
      const characterHash = sha256(points);
      if (font.characterHash === characterHash) return font.report;
      const query = points.filter(code => !font.glyphs.has(code));
      if (query.length || font.family === undefined) {
        const reply = await workerCall('fontCoverage', { ...request, codePoints: query }, signal);
        signal?.throwIfAborted();
        rememberGlyphs(font, query, reply, fontHash);
      }
      const missing = points.filter(code => font.glyphs.get(code) === false);
      const report = { family: font.family, sha256: fontHash, status: missing.length ? 'missing_glyphs' : 'passed',
        required: points.length, covered: points.length - missing.length, missing: missing.map(glyphLabel),
        missingPreview: String.fromCodePoint(...missing.slice(0, 80)),
        scope: 'selected_font_unicode_cmap', runtimeFallbackVerified: false };
      font.characterHash = characterHash;
      font.report = report;
      return report;
    },
    delete: id => projects.delete(id),
    clear: () => projects.clear(),
  };
}
