export type Role = 'technical' | 'translation' | 'proofreading';
export type ProjectStatus = 'preparing' | 'ready' | 'running' | 'paused' | 'completed' | 'failed';
export type RunMode = 'all' | 'translation' | 'proofreading' | 'repair' | 'review-issues';
export type LcfEngine = '2k' | '2k3';
export interface ProjectImport {
  gameDir: string; name?: string; outputDir?: string; workspaceParent?: string; lcfEngine?: LcfEngine;
  sourceLanguage?: string;
}
export interface VerifiedModelBilling {
  binding?: string;
  maxInputTokens?: number;
  outputLimitField?: 'max_tokens' | 'max_completion_tokens';
  currency?: string;
  inputPerMillion?: number;
  outputPerMillion?: number;
}
export type ReasoningMode = 'auto' | 'enabled' | 'disabled' | 'minimal';
export type ReasoningProtocol = 'auto' | 'thinking-object' | 'enable-thinking' | 'reasoning-effort' | 'openrouter' | 'chat-template-kwargs' | 'anthropic';
export type ModelConnectionProtocol = 'openai-compatible' | 'anthropic';
export interface ModelConnection {
  baseUrl: string; model: string; apiKey?: string; hasKey?: boolean;
  presetId?: string; protocol?: ModelConnectionProtocol; reasoning?: ReasoningMode; reasoningProtocol?: ReasoningProtocol;
  contextWindow?: number; maxOutputTokens?: number; verifiedBilling?: VerifiedModelBilling;
}
export interface ConnectionTestResult {
  ok: boolean; message: string; note?: string; code?: string; statusCode?: number; category?: string; retryAfterMs?: number;
}
export interface ModelListInput { baseUrl?: string; apiKey?: string; protocol?: ModelConnectionProtocol; role?: Role | 'shared'; }
export type ModelListResult = { ok: true; models: string[]; normalizedBaseUrl: string }
  | { ok: false; message: string; code?: string; statusCode?: number; category?: string };
export type TextBudgetCapField = 'maxActualSends' | 'maxEvidenceContinuations' | 'maxTokens' | 'maxCost';
export interface TextRequestBudget {
  maxActualSends?: number;
  maxEvidenceContinuations?: number;
  maxTokens?: number;
  maxCost?: number;
  currency?: string;
}
export interface TechnicalBlockedNeed {
  requirementRef: string; kind: string; missingEvidence?: Record<string, unknown>;
  nextActions?: string[]; satisfiedBy?: string | null;
}
export interface NativeDiagnostic {
  category: 'dependency' | 'format' | 'native'; phase: string; engine: string;
  dependencyId?: string; state?: 'ready' | 'missing' | 'invalid' | 'unsupported';
  expectedVersion?: string; detail?: string;
}
export interface AssistanceCapability {
  supported: boolean; modes: ('live' | 'save')[]; detail?: string;
  status?: 'installed' | 'disabled' | 'unsupported' | 'install_failed';
}
export interface Settings {
  connection: ModelConnection;
  roles: Record<Role, { useShared: boolean; connection: ModelConnection }>;
  concurrency: number;
  textRequestBudget?: TextRequestBudget;
  pauseOnLocalFailure: boolean;
  processImages: boolean;
  proofreading: boolean;
  lowRiskMenuReviewPercent?: number;
  translationStyle?: string;
  targetLanguage: string;
  fontPath: string;
}
export interface EngineCapability {
  id: string; name: string; extract: boolean; build: boolean; assist: boolean; detail: string;
  assistModes?: ('live' | 'save')[];
}
export type ReviewCoverageKind = 'reviewed' | 'representative' | 'exempt' | 'needs_evidence' | 'human';
export type ReviewCoverageSummary = Record<ReviewCoverageKind, number>;
export interface ReviewCoverage {
  kind: ReviewCoverageKind;
  roundId: string;
  policyVersion: string;
  groupKey: string | null;
  representativeId: string | null;
  sourceHash: string;
  revision: number;
  reason: string;
}
export interface ProjectSummary {
  id: string; name: string; gameDir: string; workspaceDir: string; engine: string;
  lcfEngine?: LcfEngine;
  rgssArchiveVersion?: 3;
  lcfEngineSource?: 'database' | 'explicit' | 'unconfirmed' | 'legacy-unconfirmed';
  lcfEngineEvidence?: string;
  status: ProjectStatus; stage: string; total: number; done: number; skipped: number;
  runMode?: RunMode; translated: number; proofread: number; pending: number; needsEvidence?: number;
  reviewCoverage?: ReviewCoverageSummary;
  createdAt: string; updatedAt: string; textVersion?: number; lastError?: string;
}
export interface TextUnit {
  id: string; legacyId: string; kind: string; source: string; translation: string;
  notes: string; tokens: string[]; context: Record<string, unknown>;
  revision: number; sourceHash: string;
  wolfExportDecision?: WolfExportDecision;
  status: 'pending' | 'translated' | 'proofread' | 'skipped';
  locked?: boolean;
  manualLock?: boolean;
  confirmation?: { source: 'human' | 'external'; stage?: 'translation' | 'proofreading' };
  reviewCoverage?: ReviewCoverage;
  review?: { reviewId: string; reviewedAt: string; status: 'proofread' | 'needs_evidence'; issues: { unitId: string; kind: string; message: string; resolved: boolean }[] };
}
export interface WolfExportDecision {
  action: 'use-source'; revision: number; sourceHash: string; sourceFingerprint: string; decidedAt: string;
}
export interface WolfEncodingDiagnostic {
  legacyId: string; file: string; targets: (string | number)[][];
  physicalFile: string; pointer: string; location: string; context: Record<string, unknown>;
  encoding: string; reason: string; resourceSha256: string; codecSha256: string;
  characters: { offset: number; editorOffset?: number; character: string; codePoint: string; roundtrip?: string }[];
}
export interface Issue {
  id: string; unitId?: string; category: string; message: string;
  severity: 'info' | 'warning' | 'error'; createdAt: string;
  resolvedAt?: string;
  revision?: number; sourceHash?: string; sourceFingerprint?: string; wolfEncoding?: WolfEncodingDiagnostic;
}
export interface IssueQuery {
  projectId: string; filter?: 'outstanding' | 'information' | 'resolved' | 'wolf-encoding';
  offset?: number; limit?: number; unitId?: string; revision?: number; sourceHash?: string; sourceFingerprint?: string;
}
export interface IssuePage { issues: Issue[]; total: number; }
export interface VersionCarryoverBinding {
  lineageId: string; sourceProjectId: string; targetProjectId: string; method: string; revision: number;
}
export interface VersionCarryoverItem {
  unitId: string; sourceUnitId?: string; sourceProjectId?: string; sourceFingerprint?: string; sourceName?: string; sourceRevision?: number;
  sourceTranslation?: string; status: 'pending' | 'adopted' | 'rejected' | 'invalid' | 'blocked'; reason?: string; token?: string;
}
export interface VersionCarryoverSummary {
  sourceProjectId: string; sourceFingerprint: string; sourceName: string;
  pending: number; adopted: number; rejected: number; invalid: number;
}
export interface VersionCarryoverPage {
  binding: VersionCarryoverBinding | null; summaries: VersionCarryoverSummary[];
  items: VersionCarryoverItem[]; offset: number; total: number;
}
export interface VersionCarryoverQuery {
  projectId: string; offset?: number; limit?: number; sourceProjectId?: string; sourceFingerprint?: string;
}
export interface VersionCarryoverDecision { projectId: string; unitId: string; token: string; }
export interface VersionCarryoverOutcome { status: 'adopted' | 'rejected' | 'blocked'; count: number; reason?: string; }
export interface Build {
  id: string; path: string; createdAt: string; changed: number;
  launchPath?: string; checks: { name: string; status: string; detail?: string }[];
  launchArgs?: string[];
  assistance?: AssistanceCapability;
  runtimeVerified?: boolean; outputModified?: boolean;
  completion?: CompletionReport;
  wolfExportDecisions?: (WolfExportDecision & { unitId: string; legacyId: string })[];
}
export interface CompletionReport {
  summary: { total: number; translated: number; untranslated: number; skipped: number; completeness: number;
    verdict: 'complete' | 'mostly-complete' | 'partial' | 'unfinished' };
  blockers: { kind: string; count: number; samples: { id: string; source: string; where: string }[] }[];
  sections: { kind: string; total: number; untranslated: number; names: string[] }[];
  glossaryUsage: { entries: number; missing: { source: string; translation: string; category: string }[] };
  reviewCoverage?: ReviewCoverageSummary;
  latestBuild: { id: string; createdAt: string; runtimeVerified: boolean; outputModified: boolean } | null;
}
export interface ReferenceEstimate {
  label: { zh: '按参考单价估算'; en: 'Estimated by reference rates' };
  coveredAttempts: number;
  unpricedAttempts: number;
  totals: { currency: string; amount: number }[];
  sources: { version: string; source: string; sourceUrl: string; effectiveDate: string; note?: { zh: string; en: string } }[];
}
export interface CompletionTextUsage {
  total: {
    requests: number; httpAttempts: number; unknownCostRequests: number; unknownUsageAttempts: number;
    unknownCostAttempts: number; uncertainDispatchAttempts: number; unresolvedRequests: number;
    evidenceRounds: number; evidenceQueries: number; localPages: number; pageHits: number;
    paidEvidenceContinuations: number; historicalUnassignedRequests: number; knownCost: number | null;
    promptTokens: number | null; completionTokens: number | null; reasoningTokens: number | null;
    cacheReadTokens: number | null; cacheWriteTokens: number | null;
  };
  delivery: { acceptedSourceCharacters: number; knownCostPerThousandSourceCharacters: number | null };
  warnings: { code: string; id?: string; file?: string }[];
  referenceEstimate?: ReferenceEstimate;
}
export interface TaskRecord {
  id: string; role: Role; kind?: string; status: string; unitIds: string[]; attempts: number; error?: string;
  progress?: { receivedCharacters: number; textCharacters?: number; reasoningCharacters?: number; checkpointed: number; requested: number };
}
export interface ProjectDetail extends ProjectSummary {
  sourceFingerprint?: string;
  textRequestBudget?: TextRequestBudget;
  awaitingTextRequests?: string[];
  lcfSelectionRequired?: boolean;
  lcfNeedsNewProject?: boolean;
  issueCount: number; issueVersion: number;
  issueSummary: { outstandingTotal: number; outstanding: number; information: number; resolved: number; wolfEncoding: number };
  builds: Build[]; tasks: TaskRecord[]; taskTotal?: number;
  publication?: { generation: number; status?: string; accepted?: number; integrated?: number; pendingIntegration?: number; stale?: number;
    materialReady?: boolean; lastError?: string };
  lanes?: { adaptation?: { status: string }; text?: { status: string }; build?: { status: string } };
  assistEnabled?: boolean;
  nativeDependencyFailure?: { code: string; message: string; diagnostic?: NativeDiagnostic; attemptId?: string };
  workspaceExecution?: { granted: boolean; mode: 'current-user'; grantedAt?: string };
  reviewRound?: { id: string; stage: string; status?: string; total?: number; reviewed?: number; candidates?: number; scopes?: number; completedScopes?: number; unresolved?: number;
    progress?: { total: number; reviewed: number; skipped: number };
    sceneProgress?: { total: number; reviewed: number; skipped: number }; committedAt?: string };
  adaptationPending?: boolean;
  adaptationAvailable?: boolean;
  adaptationDeferred?: boolean;
  canContinueAvailableText?: boolean;
  extractedTotal?: number;
  adaptation?: {
    status: string; attempts?: number; recipeId?: string; reused?: boolean; tool?: string; error?: string;
    phase?: string; resource?: string; workers?: number; completedJobs?: number; totalJobs?: number; elapsedMs?: number;
    processedJobs?: number; verifiedJobs?: number; pendingJobs?: number; resolvedJobs?: number;
    remainingCandidates?: number; addedUnits?: number; integratedUnits?: number;
    stopReason?: string; stopReasonCode?: string; reason?: string; retryable?: boolean; blocked?: boolean; continuationNeeded?: boolean; retryContextChanged?: boolean;
    candidateId?: string; validationId?: string; blockedNeeds?: TechnicalBlockedNeed[];
    jobs?: {
      id: string; files?: string[]; resource?: string; status: string; tool?: string; phase?: string;
      reason?: string; stopReason?: string; stopReasonCode?: string; unitCount?: number; reused?: boolean;
      candidateId?: string; validationId?: string; blockedNeeds?: TechnicalBlockedNeed[];
    }[];
  };
  glossaryProgress?: { total: number; completed: number; conflicts: number };
  coverage?: {
    unitCount: number;
    stale?: boolean; addedUnitsSinceScan?: number; truncated?: boolean;
    summary: Record<string, number> & {
      nativeReviewObjects?: number; nativeReviewResources?: number;
      nativeReviewGroups?: number; presentationItems?: number;
    };
    completeness: string; needsAdaptation: boolean; triggers: string[]; runtime?: { status: string };
  };
  assistance?: AssistanceCapability;
}
export interface TextPage {
  units: TextUnit[]; total: number;
  sceneReview?: { roundId?: string; state: 'saved' | 'changed' | 'none'; committed: boolean };
}
export interface FontPreset {
  id: 'kai' | 'song' | 'hei'; style: string; name: string;
  description: string; path: string; license: string;
  previewUrl: string; family: string;
}
export interface ServiceChange {
  scope: 'project' | 'slots' | 'settings' | 'catalog' | 'full';
  projectId?: string;
  revision: number;
}
export interface ChangeCursor { streamId: string; revision: number; }
export interface Snapshot { changeCursor?: ChangeCursor; projects: ProjectSummary[]; settings: Settings; engines: EngineCapability[]; fonts?: FontPreset[]; }
export interface ImportResult { accepted: number; unchanged: number; conflicts: { id: string; baseline: string; current: string; returned: string }[]; }
export type VoiceScope = 'record' | 'block' | 'project';
export type VoiceKind = 'role' | 'relationship' | 'voice';
export type VoiceFacet = 'self-reference' | 'perspective' | 'address' | 'relationship' | 'register' | 'verbal-tic' | 'tone' | 'wording';
export type VoiceCardState = 'candidate' | 'confirmed' | 'locked' | 'revoked' | 'stale';
export interface VoiceIdentity {
  namespace: string; key: string; label: string; scope: VoiceScope | 'resource'; scopeKey?: string;
}
export interface VoiceEvidenceInput {
  unitId: string; start: number; end: number; expectedUnitRevision?: number; translationStart?: number; translationEnd?: number;
}
export interface VoiceEvidence extends VoiceEvidenceInput {
  sourceHash: string; revision: number; source: string; sourceTextHash: string; identityProofHash: string;
  translation?: string; translationHash?: string;
  locator: {
    speaker: VoiceEvidenceLocator; addressee?: VoiceEvidenceLocator; blockKey: string; branchKey?: string | null;
  };
}
export interface VoiceEvidenceLocator {
  slot: 'speaker' | 'addressee'; basis: string;
  location: { engine: string; carrier: string; member?: string; objectKey: string };
  source: Record<string, unknown>; resourceHash: string; originProofHash: string; proofHash: string; roleMapId?: string;
}
export interface VoiceCard {
  id: string; kind: VoiceKind; subject: VoiceIdentity; object?: VoiceIdentity;
  facet: VoiceFacet; value: string; scope: { type: VoiceScope; unitId?: string; blockKey?: string; branchKey?: string };
  evidence: VoiceEvidence[]; state: VoiceCardState; revision: number; actor: string;
  staleFrom?: 'candidate' | 'confirmed' | 'locked'; revokedFrom?: 'candidate' | 'confirmed' | 'locked';
}
export type VoiceRecordRole = 'speaker' | 'addressee' | 'block' | 'branch';
export type VoiceRoleSelectors = Partial<Record<VoiceRecordRole, { column: string } | { pointer: string }>>;
export interface VoiceRecordRoleMapStatus {
  id: string; revision: number; state: 'confirmed' | 'stale'; roles: VoiceRoleSelectors;
}
interface VoiceRecordRoleMap {
  id: string; revision: number; actor: string; version: 1; projectId: string;
  carrier: string; carrierHash: string; member: string; shapeHash: string; anchorUnitId: string; roles: VoiceRoleSelectors;
  confirmation: { kind: 'human'; actor: string; source: string };
}
interface VoiceIdentityRoleMap {
  id: string; revision: number; actor: string; key: string;
  bindings: { unitId: string; slot: 'speaker' | 'addressee'; identityProofHash: string }[];
}
export interface VoiceMemory {
  version: 1; targetLanguage: string; revision: number; cards: VoiceCard[];
  history: { id: string; revision: number; action: string; actor: string; previous?: VoiceCard | VoiceRecordRoleMap | VoiceIdentityRoleMap;
    card?: VoiceCard; map?: VoiceRecordRoleMap | VoiceIdentityRoleMap }[];
  roleMaps: (VoiceRecordRoleMap | VoiceIdentityRoleMap)[];
}
export interface VoiceSource {
  unitId: string; revision: number; source: string; translation?: string; speaker?: VoiceIdentity; addressee?: VoiceIdentity;
  scopes: { speaker: VoiceScope[]; relationship: VoiceScope[] };
  record?: { carrier: string; member: string; fresh: boolean;
    fields: { kind: 'column' | 'pointer'; key: string; value: string | number }[]; roleMap?: VoiceRecordRoleMapStatus };
}
export type VoiceMemoryChange = { projectId: string; targetLanguage?: string; expectedRevision: number } & (
  | { action: 'create'; claim: { kind: VoiceKind; facet: VoiceFacet; value: string; scope?: { type: VoiceScope }; evidence: VoiceEvidenceInput[] } }
  | { action: 'confirm' | 'lock' | 'revoke'; cardId: string }
  | { action: 'restore' | 'rebind'; cardId: string; claim?: { evidence: VoiceEvidenceInput[] } }
  | { action: 'confirmRoleMap'; claim: { unitId: string; expectedUnitRevision?: number; roles: VoiceRoleSelectors } }
);
export type AssistAction = 'setGold' | 'setItem' | 'setSwitch' | 'setVariable' | 'heal' | 'setLevel' | 'setExp' | 'setHp' | 'setMp' |
  'setThrough' | 'setMoveSpeed' | 'setEncounter' | 'jump' | 'transfer' | 'restoreMovement' |
  'captureRecollection' | 'applyRecollection' | 'restoreRecollection' | 'setNamedVariable';
export interface AssistNamedVariable {
  scope: 'store' | 'persistent'; store?: string; name: string;
  type: 'boolean' | 'number' | 'string'; value: boolean | number | string;
  label?: string; min?: number; max?: number; integer?: boolean;
  persistence?: 'game-save' | 'persistent' | 'volatile' | 'unknown';
}
export type RecollectionOperation =
  { type: 'switch'; id: number; value: boolean } |
  { type: 'variable'; id: number; value: number; mode?: 'min' | 'max' | 'set' } |
  { type: 'selfSwitch'; mapId: number; eventId: number; key: 'A' | 'B' | 'C' | 'D'; value: boolean } |
  { type: 'recollectionMode'; plugin: 'RecollectionMode'; switchIds: number[] };
export interface RecollectionEvidence { file: string; location: string; sourceHash: string; detail: string; }
export interface RecollectionCandidate {
  id: string; kind: 'switch' | 'variable' | 'selfSwitch' | 'plugin-display'; label: string;
  confidence: 'confirmed' | 'review'; operation: RecollectionOperation; evidence: RecollectionEvidence[];
  mapId?: number; eventId?: number; recipeId?: string; selectable?: boolean;
}
export interface RecollectionRecipe {
  id: string; label: string; kind: 'event-conditions' | 'plugin-display'; confidence: 'confirmed' | 'review';
  candidateIds: string[]; fingerprint: string; mapId?: number; evidence: RecollectionEvidence[]; blocked?: boolean;
}
export interface AssistMap { id: number; name: string; width: number; height: number; }
export interface RecollectionScan {
  schemaVersion: 1; fingerprint: string; engine: string; scannedAt: string; maps: AssistMap[];
  analysisRulesVersion?: string;
  analysisNotice?: string;
  candidates: RecollectionCandidate[]; recipes: RecollectionRecipe[];
  issues: { code: string; message: string; file?: string }[];
  analysis?: { fingerprint: string; selectedCandidateIds: string[]; summary: string; promptVersion: string; analysisRulesVersion?: string; steps?: unknown[] };
}
export interface RecollectionCapture {
  recipeId: string; gameSessionId: string;
  entries: { operation: RecollectionOperation; original: boolean | number | boolean[]; applied: boolean | number | boolean[] }[];
}
export interface RecollectionBackup {
  id: string; recipeIds: string[]; labels: string[]; fingerprint: string; createdAt: string;
  status: 'captured' | 'applied' | 'restored' | 'failed'; capture: RecollectionCapture;
  error?: string; restoredAt?: string;
}
export interface AssistCommandParams {
  dx?: number; dy?: number; mapId?: number; x?: number; y?: number; direction?: number;
  recipeId?: string; operations?: RecollectionOperation[]; backup?: RecollectionCapture;
  gameSessionId?: string;
  scope?: 'store' | 'persistent'; store?: string; name?: string;
}
export interface AssistState {
  connected: boolean; ready?: boolean; gold?: number;
  engine?: string; mode?: 'live' | 'save'; actions?: AssistAction[];
  detail?: string;
  catalogComplete?: boolean; truncated?: boolean; limitReason?: string;
  changed?: boolean; backupCreated?: boolean;
  saveFile?: { path: string; sha256: string; backupPath?: string; backupDir?: string };
  limits?: { gold?: { min: number; max: number; integer: boolean } };
  editLimits?: { hp?: { min: number; max: number; integer: boolean }; mp?: { min: number; max: number; integer: boolean } };
  gameSessionId?: string;
  movement?: { through: boolean; moveSpeed: number; encounterEnabled: boolean; mapId: number; mapName: string; x: number; y: number; direction: number; canTransfer: boolean; modified?: boolean };
  recollectionBackup?: RecollectionCapture;
  recollectionResult?: { action?: string; recipeId?: string; restored?: number; skipped?: number; applied?: number };
  items?: { id: number; type: 'item' | 'weapon' | 'armor'; name: string; count: number; min?: number; max?: number; integer?: boolean }[];
  switches?: { id: number; name: string; value: boolean }[];
  variables?: { id: number; name: string; value: string | number | boolean; min?: number; max?: number; integer?: boolean }[];
  namedVariables?: AssistNamedVariable[];
  actors?: { id: number; name: string; hp: number; mp: number; level: number; exp?: number; maxHp?: number; maxMp?: number; maxLevel?: number }[];
}
export interface AssistSaveBackups {
  saveFile?: { path: string; sha256: string };
  backups: { id: string; filePath?: string; createdAt?: string; bytes?: number; sha256?: string;
    status: 'available' | 'unavailable'; error?: string; currentSha256?: string; targetAbsent?: boolean }[];
}
export interface DesktopApi {
  snapshot(): Promise<Snapshot>;
  createProject(input: ProjectImport): Promise<ProjectDetail>;
  beginProject(input: ProjectImport): Promise<ProjectDetail>;
  reconnectProject(input: { workspaceDir: string }): Promise<ProjectDetail>;
  getProject(input: { projectId: string; summaryOnly?: boolean }): Promise<ProjectDetail>;
  listProjectIssues(input: IssueQuery): Promise<IssuePage>;
  bindVersionCarryover(input: { projectId: string; sourceProjectId: string | null }): Promise<{ binding: VersionCarryoverBinding | null }>;
  previewVersionCarryover(input: VersionCarryoverQuery & { unitId?: string }): Promise<VersionCarryoverPage>;
  applyVersionCarryover(input: VersionCarryoverDecision): Promise<VersionCarryoverOutcome>;
  rejectVersionCarryover(input: VersionCarryoverDecision): Promise<VersionCarryoverOutcome>;
  versionCarryoverDetails(input: VersionCarryoverQuery): Promise<VersionCarryoverPage>;
  listText(input: { projectId: string; unitId?: string; offset?: number; limit?: number; search?: string; filter?: string; reviewRoundId?: string }): Promise<TextPage>;
  saveSettings(input: Settings): Promise<Settings>;
  testConnection(input: { role?: Role | 'shared' }): Promise<ConnectionTestResult>;
  listModels(input?: ModelListInput): Promise<ModelListResult>;
  startProject(input: { projectId: string; mode?: RunMode; allowTextBudgetIncrease?: TextBudgetCapField[]; allowTextBudgetClear?: TextBudgetCapField[]; acknowledgeAwaitingRequestIds?: string[] }): Promise<ProjectDetail>;
  continueAvailableText(input: { projectId: string; mode?: RunMode; allowTextBudgetIncrease?: TextBudgetCapField[]; allowTextBudgetClear?: TextBudgetCapField[]; acknowledgeAwaitingRequestIds?: string[] }): Promise<ProjectDetail>;
  retryAdaptation(input: { projectId: string; missingClues?: string | string[]; recheck?: boolean; lcfEngine?: LcfEngine }): Promise<ProjectDetail>;
  setWorkspaceExecution(input: { projectId: string; granted: boolean }): Promise<ProjectDetail>;
  pauseProject(input: { projectId: string }): Promise<ProjectDetail>;
  cancelProject(input: { projectId: string }): Promise<ProjectDetail>;
  deleteProject(input: { projectId: string; removeWorkspace?: boolean }): Promise<{ deleted: true; retainedPaths: string[] }>;
  saveText(input: { projectId: string; unitId: string; translation: string; notes?: string; expectedRevision: number; action?: 'save' | 'confirm'; checkWolfEncoding?: boolean }): Promise<TextUnit>;
  readVoiceMemory(input: { projectId: string; targetLanguage?: string }): Promise<VoiceMemory>;
  readVoiceSource(input: { projectId: string; targetLanguage?: string; unitId: string }): Promise<VoiceSource | undefined>;
  readVoiceEvidence(input: { projectId: string; targetLanguage?: string; cardId: string; evidenceIndex?: number }): Promise<{ evidence: VoiceEvidence; fresh: boolean } | undefined>;
  changeVoiceMemory(input: VoiceMemoryChange): Promise<VoiceMemory>;
  setWolfExportDecision(input: { projectId: string; unitId: string; expectedRevision: number; useSource: boolean }): Promise<TextUnit>;
  exportPackage(input: { projectId: string; filePath: string; profile?: 'json' | 'text'; taskStage?: 'translation' | 'proofreading' }): Promise<{ path: string }>;
  importPackage(input: { projectId: string; filePath: string }): Promise<ImportResult>;
  buildProject(input: { projectId: string; outputDir?: string; outputParent?: string; rgssArchiveMode?: 'original' | 'loose' }): Promise<Build>;
  completionReport(input: { projectId: string }): Promise<{ report: CompletionReport; text: string; textUsage?: CompletionTextUsage }>;
  exportRelease(input: { projectId: string; filePath: string; buildId?: string; target?: 'windows' | 'joiplay' }): Promise<{ path: string; warnings?: string[] }>;
  cleanupProject(input: { projectId: string }): Promise<{ removed: number; retained: number; freedBytes: number }>;
  chooseDirectory(input?: { title?: string }): Promise<string | null>;
  resolveDroppedGame?(file: File): Promise<{ gameDir: string }>;
  chooseFile(input?: { title?: string; kind?: 'package' | 'font' }): Promise<string | null>;
  chooseSaveFile(input?: { title?: string; defaultPath?: string; kind?: 'zip' | 'rga' }): Promise<string | null>;
  openPath(input: { path: string }): Promise<void>;
  setAppearance?(input: { theme: 'light' | 'dark' | 'system' }): Promise<void>;
  revealPath(input: { path: string }): Promise<void>;
  launchGame(input: { projectId: string; buildId?: string }): Promise<void>;
  assistSnapshot(input: { projectId: string; mode?: 'live' | 'save' }): Promise<AssistState>;
  openAssistSave(input: { projectId: string }): Promise<AssistState | null>;
  listAssistSaveBackups(input: { projectId: string }): Promise<AssistSaveBackups>;
  restoreAssistSave(input: { projectId: string; backupId: string; expectedSaveSha256?: string; expectedAbsent?: boolean }): Promise<AssistState>;
  configureAssist(input: { projectId: string; enabled: boolean }): Promise<ProjectDetail>;
  assistCommand(input: { projectId: string; mode?: 'live' | 'save'; expectedSaveSha256?: string; action: AssistAction; id?: number; type?: string; value?: number | string | boolean; params?: AssistCommandParams }): Promise<AssistState>;
  scanRecollection(input: { projectId: string; analyze?: boolean }): Promise<RecollectionScan>;
  getRecollection(input: { projectId: string }): Promise<{ scan: RecollectionScan | null; backups: RecollectionBackup[] }>;
  applyRecollection(input: { projectId: string; recipeIds: string[]; gameSessionId?: string }): Promise<{ state: AssistState; backup: RecollectionBackup }>;
  restoreRecollection(input: { projectId: string; backupId: string }): Promise<{ state: AssistState; backup: RecollectionBackup }>;
  onChanged?(callback: (change?: ServiceChange) => void): () => void;
}
