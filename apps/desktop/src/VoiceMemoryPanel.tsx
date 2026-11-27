import { useEffect, useRef, useState, type Ref } from "react";
import type {
  VoiceCard, VoiceEvidence, VoiceEvidenceInput, VoiceFacet, VoiceKind, VoiceMemory,
  VoiceMemoryChange, VoiceRecordRole, VoiceRoleSelectors, VoiceScope, VoiceSource,
} from "../../../packages/contracts/index";
import { tr } from "../shared/ui-language.js";
import { api, errorMessage } from "./api";
import { Button, Modal } from "./components";

const stateNames: Record<VoiceCard["state"], string> = {
  candidate: tr("待确认"), confirmed: tr("已确认"), locked: tr("已锁定"), revoked: tr("已撤销"), stale: tr("依据失效"),
};
const kindNames: Record<VoiceKind, string> = {
  voice: tr("语气"), role: tr("角色用语"), relationship: tr("关系称谓"),
};
const facetNames: Record<VoiceFacet, string> = {
  "self-reference": tr("自称"), perspective: tr("人称视角"), address: tr("受话称谓"), relationship: tr("人物关系"),
  register: tr("语域"), "verbal-tic": tr("口癖"), tone: tr("基调"), wording: tr("固定用法"),
};
const facetsByKind: Record<VoiceKind, VoiceFacet[]> = {
  voice: ["tone", "register", "verbal-tic", "wording"], role: ["self-reference", "perspective"],
  relationship: ["address", "relationship"],
};
const scopeNames: Record<VoiceScope, string> = {
  record: tr("仅此原句"), block: tr("当前剧情段与支路"), project: tr("跨章适用"),
};
const roleNames: Record<VoiceRecordRole, string> = {
  speaker: tr("说话人"), addressee: tr("受话人"), block: tr("剧情段"), branch: tr("分支"),
};
const recordRoles: VoiceRecordRole[] = ["speaker", "addressee", "block", "branch"];
const translatedFacets = new Set<VoiceFacet>(["self-reference", "address", "verbal-tic", "wording"]);

type View = { type: "list" } | { type: "create"; unitId: string } | { type: "columns"; unitId: string }
  | { type: "evidence"; cardId: string; index: number }
  | { type: "restore" | "rebind"; cardId: string; unitId: string };
type ChangeDraft<T = VoiceMemoryChange> = T extends VoiceMemoryChange
  ? Omit<T, "projectId" | "targetLanguage" | "expectedRevision"> : never;
type Loaded<T> = { data: T | undefined; error?: string };
type Span = { start: number; end: number };

function pickSpan(text: string, selection: HTMLTextAreaElement): Span {
  const { selectionStart, selectionEnd } = selection;
  // Textarea selection uses normalized line breaks. Receipts index the original source string.
  const originalOffset = (offset: number) => [...text.matchAll(/\r\n/g)]
    .reduce((cursor, match) => cursor + Number(match.index < cursor), offset);
  return selectionStart === selectionEnd ? { start: 0, end: text.length }
    : { start: originalOffset(selectionStart), end: originalOffset(selectionEnd) };
}

function SpanField({ label, text, editor, onSelection }: {
  label: string; text: string; editor: Ref<HTMLTextAreaElement>; onSelection: (span: Span) => void;
}) {
  return <label className="field">
    <span>{label}</span>
    <textarea ref={editor} readOnly rows={3} value={text} onSelect={event => onSelection(pickSpan(text, event.currentTarget))} />
  </label>;
}

function CardForm({ source, card, busy, onSubmit }: {
  source: VoiceSource; card?: VoiceCard; busy: boolean;
  onSubmit: (value: { kind: VoiceKind; facet: VoiceFacet; value: string; scope: { type: VoiceScope }; evidence: VoiceEvidenceInput[] }) => void;
}) {
  const [kind, setKind] = useState<VoiceKind>(card?.kind ?? "voice");
  const [facet, setFacet] = useState<VoiceFacet>(card?.facet ?? "tone");
  const [value, setValue] = useState(card?.value ?? "");
  const [scope, setScope] = useState<VoiceScope>();
  const [sourceSpan, setSourceSpan] = useState<Span>();
  const [translationSpan, setTranslationSpan] = useState<Span>();
  const sourceEditor = useRef<HTMLTextAreaElement>(null);
  const translationEditor = useRef<HTMLTextAreaElement>(null);
  const scopes = source.scopes[kind === "relationship" ? "relationship" : "speaker"];
  const scopeType = card?.scope.type ?? (scope && scopes.includes(scope) ? scope : scopes[0]);
  const needsTranslation = translatedFacets.has(facet);
  const original = sourceSpan ?? { start: 0, end: source.source.length };
  const accepted = translationSpan ?? { start: 0, end: source.translation?.length ?? 0 };
  const claim = value.trim();
  const valid = Boolean(scopeType && scopes.includes(scopeType) && claim && source.source.slice(original.start, original.end).trim()
    && (!needsTranslation || source.translation?.slice(accepted.start, accepted.end).includes(claim)));
  const kinds = (Object.keys(kindNames) as VoiceKind[]).filter(option => option !== "relationship" || source.scopes.relationship.length);
  return <form onSubmit={event => {
    event.preventDefault();
    if (busy || !valid || !scopeType) return;
    const sourceSelection = sourceEditor.current ? pickSpan(source.source, sourceEditor.current) : original;
    const translationSelection = source.translation && translationEditor.current
      ? pickSpan(source.translation, translationEditor.current) : accepted;
    if (!source.source.slice(sourceSelection.start, sourceSelection.end).trim()
      || needsTranslation && !source.translation?.slice(translationSelection.start, translationSelection.end).includes(claim)) {
      setSourceSpan(sourceSelection);
      setTranslationSpan(translationSelection);
      return;
    }
    onSubmit({ kind, facet, value: claim, scope: { type: scopeType }, evidence: [{
      unitId: source.unitId, expectedUnitRevision: source.revision, ...sourceSelection,
      ...(needsTranslation ? { translationStart: translationSelection.start, translationEnd: translationSelection.end } : {}),
    }] });
  }}>
    <p className="muted">{tr`所选原句版本 ${source.revision}`} · {source.unitId}</p>
    <p className="dialog-intro">{tr("选中要引用的文字片段。未选片段时使用整句。")}</p>
    <SpanField label={tr("原句片段")} text={source.source} editor={sourceEditor} onSelection={setSourceSpan} />
    {source.speaker && <p className="muted">{tr("说话人")} · {source.speaker.label}
      {kind === "relationship" && source.addressee && <>　{tr("受话人")} · {source.addressee.label}</>}
    </p>}
    {!card && <>
      <label className="field"><span>{tr("卡片类别")}</span>
        <select value={kind} onChange={event => {
          const next = event.target.value as VoiceKind;
          setKind(next); setFacet(facetsByKind[next][0]); setScope(undefined);
        }}>
          {kinds.map(option => <option key={option} value={option}>{kindNames[option]}</option>)}
        </select>
      </label>
      <label className="field"><span>{tr("用语属性")}</span>
        <select value={facet} onChange={event => setFacet(event.target.value as VoiceFacet)}>
          {facetsByKind[kind].map(option => <option key={option} value={option}>{facetNames[option]}</option>)}
        </select>
      </label>
      <label className="field"><span>{tr("适用范围")}</span>
        <select value={scopeType ?? ""} onChange={event => setScope(event.target.value as VoiceScope)}>
          {scopes.map(option => <option key={option} value={option}>{scopeNames[option]}</option>)}
        </select>
      </label>
    </>}
    {card && !scopes.includes(card.scope.type) && <p role="status">{tr("所选原句不支持这张卡的适用范围。")}</p>}
    {needsTranslation && (source.translation
      ? <SpanField label={tr("已接纳译文片段")} text={source.translation} editor={translationEditor} onSelection={setTranslationSpan} />
      : <p role="status">{tr("此类主张需要已接纳的译文片段。")}</p>)}
    {needsTranslation && source.translation && claim && !source.translation.slice(accepted.start, accepted.end).includes(claim)
      && <p role="status">{tr("选中含有该用法的已接纳译文片段。")}</p>}
    <label className="field"><span>{tr("用语主张")}</span>
      <input value={value} readOnly={Boolean(card)} onChange={event => setValue(event.target.value)} required />
    </label>
    <div className="dialog-actions">
      <Button type="submit" variant="primary" busy={busy} disabled={!valid}>
        {card ? tr("保存重新绑定") : tr("新建候选卡")}
      </Button>
    </div>
  </form>;
}

function RoleColumns({ record, busy, onSubmit }: {
  record: NonNullable<VoiceSource["record"]>; busy: boolean; onSubmit: (roles: VoiceRoleSelectors) => void;
}) {
  const [roles, setRoles] = useState<VoiceRoleSelectors>(record.roleMap?.roles ?? {});
  const selectorKey = (selector: VoiceRoleSelectors[VoiceRecordRole]) => selector && ("column" in selector ? selector.column : selector.pointer);
  const valid = Boolean(record.fresh && roles.speaker && Object.values(roles).every(selector =>
    record.fields.some(field => field.key === selectorKey(selector))));
  return <form onSubmit={event => { event.preventDefault(); if (valid && !busy) onSubmit(roles); }}>
    <p className="unit-id">{record.carrier === record.member ? record.member : `${record.carrier} · ${record.member}`}</p>
    {record.roleMap && <p role="status">
      {record.roleMap.state === "stale" ? tr("角色列映射已失效，请重新选择并确认。") : tr("角色列已确认。")}
      {" "}{tr`映射版本 ${record.roleMap.revision}`}
    </p>}
    {!record.fresh && <p role="status">{tr("当前原件已变化。请从已验证的原句重新绑定。")}</p>}
    {record.fresh && <>
      <p className="dialog-intro">{tr("核对当前记录的值后，选择每个角色或剧情字段。")}</p>
      {recordRoles.map(role => <label key={role} className="field">
        <span>{roleNames[role]}</span>
        <select value={selectorKey(roles[role]) ?? ""} onChange={event => {
          const field = record.fields.find(entry => entry.key === event.target.value);
          setRoles(previous => {
            const next = { ...previous };
            if (!field) delete next[role];
            else next[role] = field.kind === "column" ? { column: field.key } : { pointer: field.key };
            return next;
          });
        }}>
          <option value="">{tr("未选择")}</option>
          {record.fields.map(field => <option key={field.key} value={field.key}>{field.key} · {String(field.value)}</option>)}
        </select>
      </label>)}
      <div className="dialog-actions">
        <Button type="submit" variant="primary" busy={busy} disabled={!valid}>{tr("确认角色列")}</Button>
      </div>
    </>}
  </form>;
}

function EvidenceView({ projectId, targetLanguage, card, index, onLocate }: {
  projectId: string; targetLanguage: string; card: VoiceCard; index: number; onLocate: (unitId: string) => void;
}) {
  const [result, setResult] = useState<Loaded<{ evidence: VoiceEvidence; fresh: boolean }>>();
  useEffect(() => {
    let active = true;
    void api.readVoiceEvidence({ projectId, targetLanguage, cardId: card.id, evidenceIndex: index }).then(data => {
      if (active) setResult({ data });
    }, error => {
      if (active) setResult({ data: undefined, error: errorMessage(error) });
    });
    return () => { active = false; };
  }, [projectId, targetLanguage, card.id, card.revision, index]);
  const evidence = result?.data?.evidence ?? card.evidence[index];
  if (!evidence) return <p role="status">{tr("找不到这条原句依据。")}</p>;
  const { carrier, member } = evidence.locator.speaker.location;
  return <>
    <div className="source-block">
      <h3>{tr("原句片段")}</h3>
      <p>{evidence.source}</p>
      {evidence.translation && <><h3>{tr("已接纳译文片段")}</h3><p>{evidence.translation}</p></>}
    </div>
    <p className="unit-id">{carrier}{member && member !== carrier && ` · ${member}`} · {evidence.unitId}</p>
    <p>{tr`引用原句版本 ${evidence.revision}`}</p>
    {result?.error ? <p role="alert">{result.error}</p> : <p role="status">{!result
      ? tr("正在核对原句依据…") : result.data?.fresh ? tr("原句依据有效。") : tr("原句依据已失效，当前显示的是保存的片段。")}</p>}
    <div className="dialog-actions"><Button onClick={() => onLocate(evidence.unitId)}>{tr("跳转到原句")}</Button></div>
  </>;
}

export default function VoiceMemoryPanel({ projectId, projectVersion, selectedUnitId, createOnOpen, onClose, onLocate }: {
  projectId: string; projectVersion: string; selectedUnitId?: string; createOnOpen?: boolean;
  onClose: () => void; onLocate: (unitId: string) => boolean;
}) {
  const [view, setView] = useState<View>(createOnOpen && selectedUnitId ? { type: "create", unitId: selectedUnitId } : { type: "list" });
  const [memory, setMemory] = useState<VoiceMemory>();
  const [reload, setReload] = useState(0);
  const [sourceResult, setSourceResult] = useState<(Loaded<VoiceSource> & { key: string })>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const active = useRef(false);
  const changing = useRef(false);
  const targetLanguage = memory?.targetLanguage;
  const unitId = "unitId" in view ? view.unitId : view.type === "list" ? selectedUnitId : undefined;
  const sourceKey = JSON.stringify([targetLanguage, unitId]);
  const currentSource = sourceResult?.key === sourceKey ? sourceResult : undefined;
  const source = currentSource?.data;
  const card = "cardId" in view ? memory?.cards.find(item => item.id === view.cardId) : undefined;

  useEffect(() => {
    active.current = true;
    return () => { active.current = false; };
  }, []);
  useEffect(() => {
    let current = true;
    void api.readVoiceMemory({ projectId }).then(data => {
      if (current) setMemory(previous => !previous || data.revision >= previous.revision ? data : previous);
    }, failure => {
      if (current) setError(errorMessage(failure));
    });
    return () => { current = false; };
  }, [projectId, projectVersion, reload]);
  useEffect(() => {
    if (!targetLanguage || !unitId) return;
    let current = true;
    void api.readVoiceSource({ projectId, targetLanguage, unitId }).then(data => {
      if (current) setSourceResult({ key: sourceKey, data });
    }, failure => {
      if (current) setSourceResult({ key: sourceKey, data: undefined, error: errorMessage(failure) });
    });
    return () => { current = false; };
  }, [projectId, targetLanguage, unitId, sourceKey, projectVersion, memory?.revision, reload]);

  function show(next: View) {
    setError(undefined);
    setView(next);
  }
  async function change(draft: ChangeDraft, next?: View) {
    if (!memory || changing.current) return;
    changing.current = true;
    setBusy(true);
    setError(undefined);
    try {
      const changed = await api.changeVoiceMemory({ projectId, targetLanguage, expectedRevision: memory.revision, ...draft });
      if (!active.current) return;
      setMemory(previous => !previous || previous.targetLanguage === changed.targetLanguage && changed.revision >= previous.revision
        ? changed : previous);
      if (next) show(next);
    } catch (failure) {
      if (!active.current) return;
      setError(errorMessage(failure));
      setReload(value => value + 1);
    } finally {
      changing.current = false;
      if (active.current) setBusy(false);
    }
  }

  const list: View = { type: "list" };
  const title = view.type === "create" ? tr("从原句建卡") : view.type === "columns" ? tr("选择角色列")
    : view.type === "evidence" ? tr("查看原句依据") : view.type === "rebind" || view.type === "restore" ? tr("重新绑定依据") : tr("人物用语卡");
  return <Modal title={title} busy={busy} error={error ?? currentSource?.error} onClose={onClose}>
    {view.type !== "list" && <Button variant="ghost" disabled={busy} onClick={() => show(list)}>{tr("返回人物用语卡")}</Button>}
    {!memory && (error ? <Button onClick={() => { setError(undefined); setReload(value => value + 1); }}>{tr("重试读取人物用语卡")}</Button>
      : <p className="muted" role="status">{tr("正在读取人物用语卡…")}</p>)}
    {memory && view.type === "list" && <>
      <p className="muted" role="status">{tr`人物用语版本 ${memory.revision} · ${memory.targetLanguage}`}</p>
      {source && <div className="button-row">
        {source.scopes.speaker.length > 0 && <Button onClick={() => show({ type: "create", unitId: source.unitId })}>{tr("从原句建卡")}</Button>}
        {source.record && <Button onClick={() => show({ type: "columns", unitId: source.unitId })}>{tr("选择角色列")}</Button>}
        {source.record?.roleMap?.state === "stale" && <p role="status">{tr("角色列映射已失效，请重新选择并确认。")}</p>}
      </div>}
      {memory.roleMaps.filter(map => "anchorUnitId" in map).length > 0 && <details className="context-block">
        <summary>{tr("已保存的角色列映射")}</summary>
        {memory.roleMaps.map(map => "anchorUnitId" in map && <div key={map.id} className="button-row">
          <span>{map.carrier === map.member ? map.member : `${map.carrier} · ${map.member}`}</span>
          <Button variant="ghost" onClick={() => show({ type: "columns", unitId: map.anchorUnitId })}>{tr("查看角色列")}</Button>
        </div>)}
      </details>}
      {!memory.cards.length && <p className="muted" role="status">{tr("此工程还没有人物用语卡。")}</p>}
      {[...memory.cards].sort((left, right) => left.id.localeCompare(right.id)).map(item => <article key={item.id} className="source-block">
        <h3>{item.subject.label}{item.object && ` → ${item.object.label}`}</h3>
        <p>{facetNames[item.facet]} · {item.value}</p>
        <p className="muted">{scopeNames[item.scope.type]} · {stateNames[item.state]} · {tr`卡片版本 ${item.revision}`}
          {(item.staleFrom === "locked" || item.revokedFrom === "locked") && <> · {tr("原状态为锁定")}</>}
        </p>
        {item.state === "stale" && <p role="status">{tr("依据已失效，请重新绑定当前原句。")}</p>}
        <ul>
          {item.evidence.map((entry, index) => <li key={`${entry.unitId}:${entry.start}:${entry.end}:${index}`}>
            <p>{entry.source}</p>
            <Button variant="ghost" disabled={busy} onClick={() => show({ type: "evidence", cardId: item.id, index })}>{tr("查看原句依据")}</Button>
          </li>)}
        </ul>
        <div className="button-row">
          {item.state === "candidate" && <Button disabled={busy} onClick={() => void change({ action: "confirm", cardId: item.id })}>{tr("确认人物卡")}</Button>}
          {(item.state === "candidate" || item.state === "confirmed") && <Button disabled={busy} onClick={() => void change({ action: "lock", cardId: item.id })}>{tr("锁定人物卡")}</Button>}
          {item.state !== "revoked" && <Button disabled={busy} onClick={() => void change({ action: "revoke", cardId: item.id })}>{tr("撤销人物卡")}</Button>}
          {item.state === "revoked" && <Button disabled={busy} onClick={() => void change({ action: "restore", cardId: item.id })}>{tr("恢复人物卡")}</Button>}
          {(item.state === "stale" || item.state === "revoked") && item.evidence[0] && <Button disabled={busy} onClick={() => show({
            type: item.state === "stale" ? "rebind" : "restore", cardId: item.id, unitId: item.evidence[0].unitId,
          })}>{tr("重新绑定依据")}</Button>}
        </div>
      </article>)}
    </>}
    {memory && view.type === "evidence" && card && <EvidenceView
      key={`${targetLanguage}:${card.id}:${card.revision}:${view.index}`}
      projectId={projectId} targetLanguage={memory.targetLanguage} card={card} index={view.index} onLocate={id => {
        if (onLocate(id)) onClose();
        else setError(tr("修改未保存。请先保存或读取已保存版本。"));
      }} />}
    {memory && view.type !== "list" && view.type !== "evidence" && !currentSource && <p className="muted" role="status">{tr("正在读取所选原句…")}</p>}
    {memory && currentSource && view.type === "columns" && (source?.record
      ? <RoleColumns key={`${source.unitId}:${source.revision}:${source.record.roleMap?.revision}`} record={source.record} busy={busy}
        onSubmit={roles => void change({ action: "confirmRoleMap", claim: { unitId: source.unitId, expectedUnitRevision: source.revision, roles } })} />
      : <p role="status">{tr("所选原句没有可核对的角色列。")}</p>)}
    {memory && currentSource && (view.type === "create" || view.type === "rebind" || view.type === "restore") && <>
      {view.type !== "create" && selectedUnitId && selectedUnitId !== unitId && <Button variant="ghost" disabled={busy}
        onClick={() => show({ ...view, unitId: selectedUnitId })}>{tr("改用工作台所选原句")}</Button>}
      {source && source.scopes.speaker.length > 0 ? <CardForm key={`${source.unitId}:${source.revision}:${card?.revision}`}
        source={source} card={card} busy={busy} onSubmit={claim => {
          if (view.type === "create") void change({ action: "create", claim }, list);
          else void change({ action: view.type, cardId: view.cardId, claim: { evidence: claim.evidence } }, list);
        }} /> : <p role="status">{tr("所选原句缺少已核实的角色依据。")}</p>}
      {view.type === "create" && source?.record && <Button onClick={() => show({ type: "columns", unitId: source.unitId })}>{tr("选择角色列")}</Button>}
    </>}
  </Modal>;
}
