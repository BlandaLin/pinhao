import { jsonSchema } from 'ai';

export const schema = (properties, required = Object.keys(properties)) => jsonSchema({ type: 'object', properties, required, additionalProperties: false });
export const string = { type: 'string' };

export const object = { type: 'object', additionalProperties: true };
const evidenceRefs = { type: 'array', items: { anyOf: [string, object] } };
export const findingFields = { file: string, sourceIndex: { type: 'integer', minimum: 0 }, locator: object,
  selection: { anyOf: [string, object] }, claim: string, sourceEvidenceRefs: evidenceRefs,
  consumerEvidenceRefs: evidenceRefs, blockers: { type: 'array' }, proposedNextAction: string };
export const consumerHintsSchema = { type: 'array', maxItems: 64, items: { type: 'object', additionalProperties: false, properties: {
  receiptRef: { anyOf: [string, { type: 'object', additionalProperties: false, required: ['receiptId'], properties: { receiptId: string, namespaceId: string } }] },
  resourceRef: object, slice: { type: 'object', additionalProperties: false, required: ['byteStart', 'byteEnd'], properties: { byteStart: { type: 'integer', minimum: 0 }, byteEnd: { type: 'integer', minimum: 0 } } },
  relation: { type: 'string', enum: ['loads', 'selects', 'renders', 'investigated'] }, note: { type: 'string', maxLength: 800 },
} } };
export const pythonManifest = { type: 'object', additionalProperties: false, required: ['id', 'version', 'engine', 'scope', 'license'], properties: {
  id: { type: 'string', pattern: '^[a-z][a-z0-9-]{1,79}$' }, version: { type: 'string', pattern: '^\\d+\\.\\d+\\.\\d+(?:-[a-zA-Z0-9.-]+)?$' }, engine: string, license: string,
  schemaVersion: { type: 'integer', enum: [1, 2] }, verification: object,
  scope: { type: 'object', additionalProperties: false, required: ['files'], properties: { files: { type: 'array', minItems: 1, uniqueItems: true, items: string }, description: string } },
  launchFile: string,
  sources: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['url', 'license'], properties: { url: { type: 'string', pattern: '^https://' }, license: string } } },
  container: { type: 'object', additionalProperties: false, required: ['file', 'format'], properties: { file: string, format: string } },
} };

export const rootSchema = { type: 'string', enum: ['source', 'work'] };
