import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import {
  AlertCircle,
  Check,
  CheckCircle2,
  KeyRound,
  PlugZap,
  RefreshCw,
  Save,
  Search,
  Settings2,
  Sparkles,
  X,
} from "lucide-react";
import type {
  DesktopApi,
  FontPreset,
  ModelConnection,
  ModelConnectionProtocol,
  ReasoningProtocol,
  Role,
  Settings,
  TextRequestBudget,
  VerifiedModelBilling,
} from "../../../packages/contracts/index";
import {
  MODEL_PROVIDER_PRESETS,
  inferPresetByBaseUrl,
  isLocalBaseUrl,
  resolveConnectionProtocol,
  type ModelProviderPreset,
} from "../../../packages/core/model-presets.mjs";
import { Button, Heading, PathField } from "./components";
import { api, errorMessage } from "./api";
import { tr, trc, uiMessage } from "../shared/ui-language.js";

type ConnectionTestResult = Awaited<ReturnType<DesktopApi["testConnection"]>>;
type ProviderTab = "featured" | "china" | "global" | "local" | "custom";

const featuredPresetIds = [
  "deepseek",
  "dashscope-cn",
  "volcengine-ark",
  "anthropic",
  "openrouter",
  "gemini",
  "ollama",
];

const roles: { id: Role; name: string; description: string }[] = [
  {
    id: "technical",
    name: tr("技术模型"),
    description: tr("分析游戏文件，处理文字提取与构建问题。"),
  },
  {
    id: "translation",
    name: tr("文字模型（翻译与校对）"),
    description: tr("按场景翻译文字，校对译文、人物称呼和用词。"),
  },
];

const productionProfiles: {
  id: "fast" | "balanced" | "thorough";
  title: string;
  badge?: string;
  description: string;
  proofreading: boolean;
  lowRiskMenuReviewPercent: number;
}[] = [
  {
    id: "fast",
    title: tr("省钱尝鲜"),
    description: tr("仅做初翻，速度最快、花费最低，适合先快速看剧情。"),
    proofreading: false,
    lowRiskMenuReviewPercent: 0,
  },
  {
    id: "balanced",
    title: tr("均衡推荐"),
    badge: tr("推荐"),
    description: tr("初翻后自动校对，普通菜单抽审 25%，兼顾译文质量与成本。"),
    proofreading: true,
    lowRiskMenuReviewPercent: 25,
  },
  {
    id: "thorough",
    title: tr("全量精翻"),
    description: tr("初翻后逐句全量校对，剧情、选项与菜单按钮无遗漏。"),
    proofreading: true,
    lowRiskMenuReviewPercent: 0,
  },
];

const translationStylePresets: { id: string; label: string; value: string }[] = [
  { id: "default", label: tr("自然流畅（默认）"), value: "" },
  {
    id: "acg",
    label: tr("二次元 / 轻小说"),
    value: tr("贴合二次元与轻小说语感，对白生动有角色个性，适度保留日系称呼感，避免生硬直译。"),
  },
  {
    id: "classical",
    label: tr("典雅古风 / 奇幻"),
    value: tr("偏向古风或史诗奇幻语感，用词典雅凝练，招式、道具与地名富有韵味，对白不过度现代口语化。"),
  },
  {
    id: "literal",
    label: tr("简洁贴近原文"),
    value: tr("忠实贴近原文语义与句式，尽量少做自由发挥，界面与系统提示保持简洁明确。"),
  },
];

const reasoningProtocolChoices: { value: ReasoningProtocol; label: string }[] = [
  { value: "auto", label: tr("自动识别（已知官方域名）") },
  { value: "thinking-object", label: tr("DeepSeek / 火山方舟 / 智谱 / Kimi (thinking)") },
  { value: "enable-thinking", label: tr("阿里百炼 / 硅基流动 (enable_thinking)") },
  { value: "reasoning-effort", label: tr("OpenAI / Gemini / Grok / Ollama (reasoning_effort)") },
  { value: "openrouter", label: tr("OpenRouter (reasoning)") },
  { value: "chat-template-kwargs", label: tr("vLLM / LM Studio (chat_template_kwargs)") },
  { value: "anthropic", label: tr("Anthropic 原生 (thinking / effort)") },
];

function clearKeys(settings: Settings): Settings {
  return {
    ...settings,
    connection: { ...settings.connection, apiKey: "" },
    roles: Object.fromEntries(
      Object.entries(settings.roles).map(([id, role]) => [
        id,
        {
          ...role,
          connection: { ...role.connection, apiKey: "" },
        },
      ]),
    ) as Settings["roles"],
  };
}

function findMatchedPreset(connection: ModelConnection): ModelProviderPreset | undefined {
  if (connection.presetId) {
    const byId = MODEL_PROVIDER_PRESETS.find((preset) => preset.id === connection.presetId);
    if (byId && inferPresetByBaseUrl(connection.baseUrl)?.id === byId.id) return byId;
  }
  return inferPresetByBaseUrl(connection.baseUrl);
}

function applyPresetToConnection(
  current: ModelConnection,
  preset: ModelProviderPreset,
): ModelConnection {
  return {
    ...current,
    presetId: preset.id,
    baseUrl: preset.baseUrl,
    protocol: preset.protocol,
    reasoningProtocol: undefined,
    verifiedBilling: undefined,
  };
}

function activeProductionProfile(draft: Settings): "fast" | "balanced" | "thorough" | "custom" {
  const sample = draft.lowRiskMenuReviewPercent ?? 0;
  if (!draft.proofreading) return "fast";
  if (sample === 25) return "balanced";
  if (sample === 0) return "thorough";
  return "custom";
}

export default function SettingsPage({
  settings,
  fonts,
  busy,
  onSave,
  onTest,
  onError,
}: {
  settings: Settings;
  fonts: FontPreset[];
  busy: string;
  onSave: (settings: Settings) => Promise<Settings | undefined>;
  onTest: (role?: Role) => Promise<ConnectionTestResult | undefined>;
  onError: (error: unknown) => void;
}) {
  const [draft, setDraft] = useState<Settings>(() => clearKeys(settings));
  const [dirty, setDirty] = useState(false);
  const editRevision = useRef(0);
  const [customFont, setCustomFont] = useState(
    () => Boolean(settings.fontPath) && !fonts.some((font) => font.path === settings.fontPath),
  );
  const [test, setTest] = useState<(ConnectionTestResult & { role: string; stamp: number }) | null>(null);

  function update(next: Settings) {
    editRevision.current++;
    setDraft(next);
    setDirty(true);
  }
  function updateConnection(connection: ModelConnection) {
    update({ ...draft, connection });
  }
  function updateRole(id: Role, connection: ModelConnection) {
    update({
      ...draft,
      roles: { ...draft.roles, [id]: { ...draft.roles[id], connection } },
    });
  }
  function updateTextBudget(patch: Partial<TextRequestBudget>) {
    update({ ...draft, textRequestBudget: { ...draft.textRequestBudget, ...patch } });
  }
  async function chooseCustomFont() {
    try {
      const fontPath = await api.chooseFile({ kind: "font", title: tr("选择游戏字体") });
      if (fontPath) {
        setCustomFont(true);
        update({ ...draft, fontPath });
      }
    } catch (error) {
      onError(error);
    }
  }
  async function submit(event: FormEvent) {
    event.preventDefault();
    const submittedRevision = editRevision.current;
    const saved = await onSave(draft);
    if (saved && editRevision.current === submittedRevision) {
      setDraft(clearKeys(saved));
      setDirty(false);
    }
  }
  async function testRole(role?: Role) {
    const result = await onTest(role);
    if (result) setTest({ role: role || "shared", stamp: Date.now(), ...result });
  }

  const currentProfile = activeProductionProfile(draft);

  return (
    <div className="settings-page">
      <Heading
        title={tr("设置")}
        description={tr("配置模型连接、制作选项和游戏字体。")}
      >
        <Button
          type="submit"
          form="settings-form"
          variant="primary"
          busy={busy === "settings"}
          disabled={!dirty || Boolean(busy)}
        >
          <Save size={16} />
          {tr("保存设置")}
        </Button>
      </Heading>
      <form id="settings-form" onSubmit={(event) => void submit(event)}>
        <section className="panel">
          <div className="panel-heading">
            <div>
              <h2>{tr("API 连接")}</h2>
              <p>{tr("一键选择主流平台或填写中转站，支持 OpenAI 兼容、Anthropic 原生与本地模型。")}</p>
            </div>
            <PlugZap size={21} />
          </div>
          <ConnectionFields
            value={draft.connection}
            onChange={updateConnection}
            label={tr("共享连接")}
            role="shared"
            textBilling
          />
          <div className="settings-test">
            <Button
              busy={busy === "test-shared"}
              disabled={Boolean(busy) || dirty}
              onClick={() => void testRole()}
            >
              <PlugZap size={16} />
              {tr("测试已保存连接")}
            </Button>
            {dirty && <small className="test-hint-dirty">{tr("先点击“保存设置”，再测试连接。")}</small>}
            <small>{tr("连接测试会发送一条简短的模型请求，费用按服务商规则计算。")}</small>
            {test?.role === "shared" && (
              <div className="test-feedback" key={test.stamp}>
                <span className={test.ok ? "test-success" : "test-error"}>
                  {test.ok ? <CheckCircle2 size={14} /> : <AlertCircle size={14} />}
                  <span>{test.ok ? uiMessage(test.message) : errorMessage(test)}</span>
                </span>
                {test.ok && test.note && (
                  <span className="test-note">{uiMessage(test.note)}</span>
                )}
              </div>
            )}
          </div>
          <details className="advanced">
            <summary>
              <Settings2 size={16} />
              {tr("高级设置")}
            </summary>
            <div className="settings-grid">
              <label className="field">
                <span>{tr("同时处理任务数")}</span>
                <select
                  value={draft.concurrency}
                  onChange={(event) =>
                    update({
                      ...draft,
                      concurrency: Number(event.target.value),
                    })
                  }
                >
                  {Array.from({ length: 32 }, (_, index) => (
                    <option key={index + 1} value={index + 1}>
                      {index + 1}
                      {index === 2 ? tr("（默认）") : ""}
                    </option>
                  ))}
                </select>
                <small>{tr("所有项目共用此上限，包括技术处理、翻译、校对和图片文字识别。")}</small>
              </label>
              <label className="field">
                <span>{tr("目标语言")}</span>
                <input
                  value={draft.targetLanguage}
                  onChange={(event) =>
                    update({ ...draft, targetLanguage: event.target.value })
                  }
                />
                <small>{tr("例如：zh-Hans（简体中文）、en（英语）。")}</small>
              </label>
            </div>
          </details>
        </section>

        <section className="panel">
          <div className="panel-heading">
            <div>
              <h2>{tr("任务模型")}</h2>
              <p>{tr("默认共用上方连接，也可分别设置。翻译与校对共用文字模型。")}</p>
            </div>
          </div>
          <div className="role-grid">
            {roles.map((role) => (
              <section className="role-card" key={role.id}>
                <h3>{role.name}</h3>
                <p>{role.description}</p>
                <label className="toggle-line">
                  <span>{tr("使用共享连接")}</span>
                  <input
                    type="checkbox"
                    role="switch"
                    checked={draft.roles[role.id].useShared}
                    onChange={(event) =>
                      update({
                        ...draft,
                        roles: {
                          ...draft.roles,
                          [role.id]: {
                            ...draft.roles[role.id],
                            useShared: event.target.checked,
                          },
                        },
                      })
                    }
                  />
                </label>
                {draft.roles[role.id].useShared ? (
                  <div className="shared-model">
                    <Check size={16} />
                    <span>{draft.connection.model || tr("使用上方填写的模型")}</span>
                  </div>
                ) : (
                  <>
                    <ConnectionFields
                      compact
                      value={draft.roles[role.id].connection}
                      onChange={(connection) => updateRole(role.id, connection)}
                      label={role.name}
                      role={role.id}
                      textBilling={role.id === "translation"}
                    />
                    <Button
                      busy={busy === `test-${role.id}`}
                      disabled={Boolean(busy) || dirty}
                      onClick={() => void testRole(role.id)}
                    >
                      {tr("测试已保存连接")}
                    </Button>
                  </>
                )}
                {test?.role === role.id && (
                  <div className="test-feedback" key={test.stamp}>
                    <p className={test.ok ? "test-success" : "test-error"}>
                      {test.ok ? <CheckCircle2 size={14} /> : <AlertCircle size={14} />}
                      <span>{test.ok ? uiMessage(test.message) : errorMessage(test)}</span>
                    </p>
                    {test.ok && test.note && (
                      <p className="test-note">{uiMessage(test.note)}</p>
                    )}
                  </div>
                )}
              </section>
            ))}
          </div>
          <details className="advanced">
            <summary>
              <span className="budget-summary-row">
                <span>{tr("翻译与校对预算")}</span>
                <span className="tag">
                  {(() => {
                    const b = draft.textRequestBudget;
                    const tags = [
                      b?.maxCost !== undefined ? tr`费用上限 ${b.currency || ""} ${b.maxCost}`.trim() : "",
                      b?.maxTokens !== undefined ? tr`Token 上限 ${b.maxTokens.toLocaleString()}` : "",
                      b?.maxActualSends !== undefined ? tr`请求上限 ${b.maxActualSends}` : "",
                    ].filter(Boolean);
                    return tags.length ? tags.join(" · ") : tr("自动控流 · 未设费用上限");
                  })()}
                </span>
              </span>
            </summary>
            <p className="muted">{tr("按每个文字任务累计。留空时由程序按进度自动控制；填写数字则达到上限后自动暂停并保留进度，调高上限后可继续。")}</p>
            <div className="settings-grid">
              <label className="field">
                <span>{tr("单任务请求次数上限")}</span>
                <input
                  type="number"
                  min="0"
                  step="1"
                  max={Number.MAX_SAFE_INTEGER}
                  placeholder={tr("自动（按进度控制）")}
                  value={draft.textRequestBudget?.maxActualSends ?? ""}
                  onChange={(event) =>
                    updateTextBudget({ maxActualSends: optionalNumber(event.target.value) })
                  }
                />
              </label>
              <label className="field">
                <span>{tr("上下文查证次数上限")}</span>
                <input
                  type="number"
                  min="0"
                  step="1"
                  max={Number.MAX_SAFE_INTEGER}
                  placeholder={tr("不限制（可选）")}
                  value={draft.textRequestBudget?.maxEvidenceContinuations ?? ""}
                  onChange={(event) =>
                    updateTextBudget({
                      maxEvidenceContinuations: optionalNumber(event.target.value),
                    })
                  }
                />
              </label>
              <label className="field">
                <span>{tr("Token 上限（可选）")}</span>
                <input
                  type="number"
                  min="0"
                  step="1"
                  max={Number.MAX_SAFE_INTEGER}
                  value={draft.textRequestBudget?.maxTokens ?? ""}
                  onChange={(event) =>
                    updateTextBudget({ maxTokens: optionalNumber(event.target.value) })
                  }
                />
              </label>
              <label className="field">
                <span>{tr("单任务费用上限（可选）")}</span>
                <input
                  type="number"
                  min="0"
                  step="any"
                  value={draft.textRequestBudget?.maxCost ?? ""}
                  onChange={(event) =>
                    updateTextBudget({ maxCost: optionalNumber(event.target.value) })
                  }
                />
              </label>
              <label className="field">
                <span>{tr("预算币种")}</span>
                <input
                  maxLength={3}
                  pattern="[A-Za-z]{3}"
                  required={draft.textRequestBudget?.maxCost !== undefined}
                  placeholder="USD"
                  value={draft.textRequestBudget?.currency ?? ""}
                  onChange={(event) =>
                    updateTextBudget({ currency: event.target.value.toUpperCase() })
                  }
                />
              </label>
            </div>
            <p className="muted">{tr("设置 token 或金额上限时，请在文字模型连接中核实计费资料。")}</p>
          </details>
        </section>

        <section className="panel">
          <div className="panel-heading">
            <div>
              <h2>{tr("制作偏好")}</h2>
              <p>{tr("可直接选一套预设档位，也可按需微调下方开关。")}</p>
            </div>
            <Sparkles size={20} />
          </div>
          <div className="mode-presets" role="group" aria-label={tr("汉化预设档位")}>
            {productionProfiles.map((profile) => {
              const active = currentProfile === profile.id;
              return (
                <button
                  type="button"
                  key={profile.id}
                  aria-pressed={active}
                  className={`mode-preset-card ${active ? "active" : ""}`}
                  onClick={() =>
                    update({
                      ...draft,
                      proofreading: profile.proofreading,
                      lowRiskMenuReviewPercent: profile.lowRiskMenuReviewPercent,
                    })
                  }
                >
                  <div className="mode-preset-top">
                    <strong>{profile.title}</strong>
                    {profile.badge && <span className="mode-preset-badge">{profile.badge}</span>}
                    {active && (
                      <span className="mode-preset-check" aria-hidden="true">
                        <Check size={12} />
                      </span>
                    )}
                  </div>
                  <small>{profile.description}</small>
                </button>
              );
            })}
          </div>
          <div className="style-preference">
            <div className="style-preference-head">
              <div>
                <strong>{tr("译文风格偏好（可选）")}</strong>
                <small>{tr("点选风格标签或手写一句要求（如保留敬称、偏古风、不玩现代梗），发给模型时自动生效。")}</small>
              </div>
              {Boolean(draft.translationStyle?.trim()) && (
                <span className="style-count">{(draft.translationStyle ?? "").length} / 300</span>
              )}
            </div>
            <div className="style-chips" role="group" aria-label={tr("译文风格预设")}>
              {translationStylePresets.map((preset) => {
                const active = (draft.translationStyle ?? "").trim() === preset.value.trim();
                return (
                  <button
                    type="button"
                    key={preset.id}
                    aria-pressed={active}
                    className={`style-chip ${active ? "active" : ""}`}
                    onClick={() => update({ ...draft, translationStyle: preset.value })}
                  >
                    <span>{preset.label}</span>
                    {active && <Check size={12} />}
                  </button>
                );
              })}
            </div>
            <input
              aria-label={tr("译文风格偏好")}
              maxLength={300}
              value={draft.translationStyle ?? ""}
              placeholder={tr("留空则按游戏类型自然本地化，例如：保留“前辈/大人”称呼，对白口语自然，禁止现代网络梗")}
              onChange={(event) => update({ ...draft, translationStyle: event.target.value })}
            />
          </div>
          <div className="preferences">
            <label className="toggle-line">
              <div>
                <strong>{tr("翻译后进行校对")}</strong>
                <small>{tr("初翻完成后，使用文字模型校对译文、人物称呼和译名。")}</small>
              </div>
              <input
                type="checkbox"
                role="switch"
                checked={draft.proofreading}
                onChange={(event) =>
                  update({ ...draft, proofreading: event.target.checked })
                }
              />
            </label>
            <label className="field">
              <span>{tr("低风险菜单抽审比例（%）")}</span>
              <input
                type="number"
                min="1"
                max="100"
                step="1"
                aria-label={tr("低风险菜单抽审比例（%）")}
                value={draft.lowRiskMenuReviewPercent || ""}
                placeholder={tr("已关闭")}
                onChange={(event) =>
                  update({
                    ...draft,
                    lowRiskMenuReviewPercent: optionalNumber(event.target.value) ?? 0,
                  })
                }
              />
              <small>{tr("只用于翻译后的自动校对。留空时全部逐句校对；填写 1–100 时，对重复出现的普通菜单按钮按比例抽查，剧情对话和关键选项仍逐句校对。")}</small>
            </label>
            <label className="toggle-line">
              <div>
                <strong>{tr("个别任务失败时暂停")}</strong>
                <small>{tr("个别任务重试后仍失败时暂停；关闭后保留当前文字或原图，继续其他任务。")}</small>
              </div>
              <input
                type="checkbox"
                role="switch"
                checked={draft.pauseOnLocalFailure}
                onChange={(event) =>
                  update({
                    ...draft,
                    pauseOnLocalFailure: event.target.checked,
                  })
                }
              />
            </label>
            <label className="toggle-line">
              <div>
                <strong>{tr("处理图片文字")}</strong>
                <small>{tr("支持平整背景 PNG 的局部文字翻译和回写；其他图片保持原样。")}</small>
              </div>
              <input
                type="checkbox"
                role="switch"
                checked={draft.processImages}
                onChange={(event) =>
                  update({ ...draft, processImages: event.target.checked })
                }
              />
            </label>
          </div>
        </section>

        <section className="panel font-panel">
          <div className="panel-heading">
            <div>
              <h2>{tr("游戏字体")}</h2>
              <p>{tr("成品将使用所选字体，也可选择自己的 TTF/OTF 文件。")}</p>
            </div>
          </div>
          <style>
            {fonts
              .map(
                (font) =>
                  `@font-face {font-family: "PinhaoPreview-${font.id}"; src: url(${JSON.stringify(font.previewUrl)}); font-weight: 400; font-style: normal; font-display: swap;}`,
              )
              .join("\n")}
          </style>
          <fieldset className="font-choices">
            <legend className="sr-only">{tr("选择游戏字体")}</legend>
            {fonts.map((font) => (
              <label
                className={`font-choice ${!customFont && draft.fontPath === font.path ? "selected" : ""}`}
                key={font.id}
              >
                <div className="font-choice-title">
                  <span>
                    <strong>{uiMessage(font.name)}</strong>
                    <small>{uiMessage(font.style)}</small>
                  </span>
                  <input
                    type="radio"
                    name="game-font"
                    checked={!customFont && draft.fontPath === font.path}
                    onChange={() => {
                      setCustomFont(false);
                      update({ ...draft, fontPath: font.path });
                    }}
                  />
                </div>
                <div
                  className="font-preview"
                  aria-label={tr("中文字形预览")}
                  style={{ fontFamily: `"PinhaoPreview-${font.id}"` }}
                >
                  山河入梦
                  <br />
                  故事新生
                </div>
                {font.id === "kai" && <span className="font-default">{tr("默认字体")}</span>}
              </label>
            ))}
          </fieldset>
          <div className="font-other-options">
            <label>
              <input
                type="radio"
                name="game-font"
                checked={!customFont && !draft.fontPath}
                onChange={() => {
                  setCustomFont(false);
                  update({ ...draft, fontPath: "" });
                }}
              />
              {tr("沿用游戏原字体")}
            </label>
            <label>
              <input
                type="radio"
                name="game-font"
                checked={customFont}
                onChange={() => void chooseCustomFont()}
              />
              {tr("选择自己的字体")}
            </label>
          </div>
          {customFont && (
            <PathField
              label={tr("自选字体文件")}
              kind="font"
              value={draft.fontPath}
              onChange={(fontPath) => update({ ...draft, fontPath })}
              placeholder={tr("选择 TTF 或 OTF 字体")}
              onError={onError}
            />
          )}
          <p className="font-license-note">{tr("内置字体采用 SIL Open Font License，许可证随成品提供。")}</p>
        </section>

        <div className={`settings-bottom ${dirty ? "is-dirty" : ""}`}>
          <span className="settings-bottom-status">
            {dirty && <span className="dirty-dot" aria-hidden="true" />}
            {dirty ? tr("设置修改尚未保存") : tr("当前设置已保存")}
          </span>
          <Button
            type="submit"
            variant="primary"
            busy={busy === "settings"}
            disabled={!dirty || Boolean(busy)}
          >
            <Save size={16} />
            {tr("保存设置")}
          </Button>
        </div>
      </form>
    </div>
  );
}

const optionalNumber = (value: string) => (value === "" ? undefined : Number(value));

function ConnectionFields({
  value,
  onChange,
  label,
  role,
  compact = false,
  textBilling = false,
}: {
  value: ModelConnection;
  onChange: (connection: ModelConnection) => void;
  label: string;
  role: Role | "shared";
  compact?: boolean;
  textBilling?: boolean;
}) {
  const matchedPreset = useMemo(() => findMatchedPreset(value), [value.baseUrl, value.presetId]);
  const effectiveProtocol = useMemo(() => resolveConnectionProtocol(value), [value.baseUrl, value.protocol]);
  const localEndpoint = isLocalBaseUrl(value.baseUrl) || matchedPreset?.requiresKey === false;

  const [tab, setTab] = useState<ProviderTab>(() => {
    if (!matchedPreset) return "featured";
    if (featuredPresetIds.includes(matchedPreset.id)) return "featured";
    return matchedPreset.group;
  });

  const [loadingModels, setLoadingModels] = useState(false);
  const [modelPickerOpen, setModelPickerOpen] = useState(false);
  const [models, setModels] = useState<string[]>([]);
  const [modelQuery, setModelQuery] = useState("");
  const [modelError, setModelError] = useState<string | null>(null);
  const [compatOpen, setCompatOpen] = useState(false);

  const needsCustomDialectHint =
    !matchedPreset &&
    effectiveProtocol !== "anthropic" &&
    Boolean(value.reasoning && value.reasoning !== "auto") &&
    (!value.reasoningProtocol || value.reasoningProtocol === "auto");

  useEffect(() => {
    if (needsCustomDialectHint) setCompatOpen(true);
  }, [needsCustomDialectHint]);

  const visiblePresets = useMemo(() => {
    if (tab === "featured") {
      return featuredPresetIds
        .map((id) => MODEL_PROVIDER_PRESETS.find((preset) => preset.id === id))
        .filter((preset): preset is ModelProviderPreset => Boolean(preset));
    }
    if (tab === "custom") return [];
    return MODEL_PROVIDER_PRESETS.filter((preset) => preset.group === tab);
  }, [tab]);

  const filteredModels = useMemo(() => {
    const q = modelQuery.trim().toLowerCase();
    if (!q) return models;
    return models.filter((id) => id.toLowerCase().includes(q));
  }, [models, modelQuery]);

  const updateBilling = (patch: Partial<VerifiedModelBilling>) =>
    onChange({ ...value, verifiedBilling: { ...value.verifiedBilling, ...patch } });

  function selectPreset(preset: ModelProviderPreset) {
    setModelError(null);
    setModelPickerOpen(false);
    setModels([]);
    onChange(applyPresetToConnection(value, preset));
  }

  function selectCustomMode() {
    setTab("custom");
    setCompatOpen(true);
    if (value.presetId) {
      onChange({ ...value, presetId: undefined });
    }
  }

  async function fetchModels() {
    if (!value.baseUrl.trim()) {
      setModelError(tr("请先选择服务商或填写接口地址。"));
      return;
    }
    if (typeof api.listModels !== "function") {
      setModelError(tr("当前环境暂不支持在线拉取模型列表，请手动填写模型名称。"));
      return;
    }
    setLoadingModels(true);
    setModelError(null);
    try {
      const result = await api.listModels({
        baseUrl: value.baseUrl.trim(),
        apiKey: value.apiKey?.trim() || undefined,
        protocol: value.protocol,
        role,
      });
      if (!result.ok) {
        setModelPickerOpen(false);
        setModelError(uiMessage(result.message));
        return;
      }
      setModels(result.models);
      setModelQuery("");
      setModelPickerOpen(true);
      if (result.models.length === 0) {
        setModelError(tr("该接口返回了空列表，你可以继续手动填写模型名称。"));
      }
    } catch (error) {
      setModelPickerOpen(false);
      setModelError(errorMessage(error));
    } finally {
      setLoadingModels(false);
    }
  }

  const providerTabs: { id: ProviderTab; label: string }[] = [
    { id: "featured", label: tr("常用") },
    { id: "china", label: tr("国内平台") },
    { id: "global", label: tr("国际官方") },
    { id: "local", label: tr("本地模型") },
    { id: "custom", label: tr("自定义 / 中转") },
  ];

  return (
    <div className={compact ? "connection compact" : "connection"}>
      {compact ? (
        <label className="field" style={{ gridColumn: "1 / -1" }}>
          <span>{tr("服务商预设")}</span>
          <select
            aria-label={tr`${label}服务商预设`}
            value={matchedPreset?.id ?? "custom"}
            onChange={(event) => {
              const id = event.target.value;
              if (id === "custom") {
                setCompatOpen(true);
                onChange({ ...value, presetId: undefined });
                return;
              }
              const preset = MODEL_PROVIDER_PRESETS.find((item) => item.id === id);
              if (preset) selectPreset(preset);
            }}
          >
            <option value="custom">{tr("自定义接口 / 中转站")}</option>
            <optgroup label={tr("国内平台")}>
              {MODEL_PROVIDER_PRESETS.filter((item) => item.group === "china").map((preset) => (
                <option key={preset.id} value={preset.id}>
                  {uiMessage(preset.name)}
                </option>
              ))}
            </optgroup>
            <optgroup label={tr("国际官方")}>
              {MODEL_PROVIDER_PRESETS.filter((item) => item.group === "global").map((preset) => (
                <option key={preset.id} value={preset.id}>
                  {uiMessage(preset.name)}
                </option>
              ))}
            </optgroup>
            <optgroup label={tr("本地模型")}>
              {MODEL_PROVIDER_PRESETS.filter((item) => item.group === "local").map((preset) => (
                <option key={preset.id} value={preset.id}>
                  {uiMessage(preset.name)}
                </option>
              ))}
            </optgroup>
          </select>
        </label>
      ) : (
        <div className="provider-picker" style={{ gridColumn: "1 / -1" }}>
          <div className="provider-picker-head">
            <span className="provider-picker-label">{tr("快速选择服务商")}</span>
            <div className="provider-tabs" role="tablist" aria-label={tr("服务商分组")}>
              {providerTabs.map((item) => (
                <button
                  type="button"
                  role="tab"
                  key={item.id}
                  aria-selected={tab === item.id}
                  className={`provider-tab ${tab === item.id ? "active" : ""}`}
                  onClick={() =>
                    item.id === "custom" ? selectCustomMode() : setTab(item.id)
                  }
                >
                  {item.label}
                </button>
              ))}
            </div>
          </div>
          {tab === "custom" ? (
            <div className="provider-custom-banner">
              <strong>{tr("自定义中转站或私有接口")}</strong>
              <small>
                {tr("填写下方接口地址与密钥即可使用；如需在中转站控制模型推理，可在下方“接口协议与推理格式”指定兼容格式。")}
              </small>
            </div>
          ) : (
            <div className="provider-chips" key={tab}>
              {visiblePresets.map((preset) => {
                const active = matchedPreset?.id === preset.id;
                const badge =
                  preset.protocol === "anthropic"
                    ? tr("原生缓存")
                    : !preset.requiresKey
                      ? tr("免密钥")
                      : undefined;
                return (
                  <button
                    type="button"
                    key={preset.id}
                    aria-pressed={active}
                    className={`provider-chip ${active ? "active" : ""}`}
                    onClick={() => selectPreset(preset)}
                  >
                    <span className="provider-chip-name">{uiMessage(preset.name)}</span>
                    {badge && <span className="provider-chip-badge">{badge}</span>}
                    {active && (
                      <span className="provider-chip-check" aria-hidden="true">
                        <Check size={11} />
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          )}
        </div>
      )}

      <label className="field">
        <span>{tr("接口地址")}</span>
        <input
          aria-label={tr`${label}接口地址`}
          autoComplete="off"
          value={value.baseUrl}
          onChange={(event) => {
            const nextUrl = event.target.value;
            const inferred = inferPresetByBaseUrl(nextUrl);
            onChange({
              ...value,
              baseUrl: nextUrl,
              presetId: inferred?.id,
              protocol: inferred ? inferred.protocol : value.protocol,
              verifiedBilling: undefined,
            });
          }}
          placeholder={matchedPreset?.baseUrl || "https://api.example.com/v1"}
        />
        <small>
          {matchedPreset
            ? effectiveProtocol === "anthropic"
              ? tr("已匹配 Anthropic 原生接口，自动启用提示词缓存折扣。")
              : !matchedPreset.requiresKey
                ? tr("本地服务地址，默认无需 API 密钥。")
                : tr("已自动填入官方接口地址，也可改为自建中转地址。")
            : tr("使用服务商提供的 API 基础地址。")}
        </small>
      </label>

      <div className="field model-field">
        <label htmlFor={`model-input-${role}`}>
          <span>{tr("模型名称")}</span>
        </label>
        <div className="model-input-row">
          <input
            id={`model-input-${role}`}
            aria-label={tr`${label}模型名称`}
            autoComplete="off"
            value={value.model}
            onChange={(event) =>
              onChange({ ...value, model: event.target.value, verifiedBilling: undefined })
            }
            placeholder={
              matchedPreset?.placeholderModel
                ? tr`例如：${matchedPreset.placeholderModel}`
                : tr("填写服务商列出的完整模型名称")
            }
          />
          <Button
            type="button"
            variant="ghost"
            className="model-fetch-button"
            disabled={loadingModels}
            aria-label={tr`获取${label}模型列表`}
            onClick={() => void fetchModels()}
          >
            <RefreshCw size={14} className={loadingModels ? "spin" : undefined} />
            {loadingModels ? tr("获取中") : tr("获取模型")}
          </Button>
        </div>
        {modelError && <small className="model-list-error">{modelError}</small>}
        {modelPickerOpen && models.length > 0 && (
          <div className="model-picker" role="region" aria-label={tr`${label}可用模型列表`}>
            <div className="model-picker-bar">
              <Search size={13} />
              <input
                type="search"
                aria-label={tr`筛选${label}模型`}
                placeholder={tr("输入关键词筛选模型…")}
                value={modelQuery}
                onChange={(event) => setModelQuery(event.target.value)}
              />
              <span className="model-picker-count">{tr`共 ${filteredModels.length} 个`}</span>
              <button
                type="button"
                className="model-picker-close"
                aria-label={tr("关闭模型列表")}
                onClick={() => setModelPickerOpen(false)}
              >
                <X size={13} />
              </button>
            </div>
            <div className="model-picker-list" role="listbox">
              {filteredModels.length ? (
                filteredModels.map((id) => {
                  const selected = value.model.trim() === id;
                  return (
                    <button
                      type="button"
                      role="option"
                      aria-selected={selected}
                      key={id}
                      className={`model-picker-item ${selected ? "selected" : ""}`}
                      onClick={() => {
                        onChange({ ...value, model: id, verifiedBilling: undefined });
                        setModelPickerOpen(false);
                        setModelError(null);
                      }}
                    >
                      <span>{id}</span>
                      {selected && <Check size={13} />}
                    </button>
                  );
                })
              ) : (
                <div className="model-picker-empty">{tr("没有匹配的模型，可直接在上方手动输入。")}</div>
              )}
            </div>
          </div>
        )}
      </div>

      <label className="field key-field">
        <span>
          {tr("API 密钥")}{" "}
          <small>
            <KeyRound size={12} />
            {value.hasKey ? tr("已保存") : localEndpoint ? tr("本地免填") : tr("待填写")}
          </small>
        </span>
        <input
          aria-label={tr`${label}API密钥`}
          type="password"
          autoComplete="new-password"
          value={value.apiKey || ""}
          onChange={(event) =>
            onChange({ ...value, apiKey: event.target.value, verifiedBilling: undefined })
          }
          placeholder={
            value.hasKey
              ? tr("留空保留已保存密钥，输入新密钥可替换")
              : localEndpoint
                ? tr("本地模型默认无需密钥，如已设访问令牌可在此填写")
                : tr("填写模型服务商提供的 API 密钥")
          }
        />
      </label>

      <label className="field" style={{ gridColumn: "1 / -1" }}>
        <span>{tr("模型推理")}</span>
        <select
          aria-label={tr`${label}模型推理`}
          value={value.reasoning ?? "auto"}
          onChange={(event) =>
            onChange({ ...value, reasoning: event.target.value as ModelConnection["reasoning"] })
          }
        >
          <option value="auto">{tr("跟随模型默认（推荐）")}</option>
          <option value="disabled">{tr("关闭（不支持时自动降为最低）")}</option>
          <option value="minimal">{tr("最低推理（省流提速）")}</option>
          <option value="enabled">{trc("reasoning", "开启")}</option>
        </select>
      </label>

      <details
        className="connection-compat"
        style={{ gridColumn: "1 / -1" }}
        open={compatOpen}
        onToggle={(event) => setCompatOpen(event.currentTarget.open)}
      >
        <summary>
          <span className="budget-summary-row">
            <span>{tr("接口协议与推理格式")}</span>
            <span className="tag">
              {effectiveProtocol === "anthropic"
                ? tr("Anthropic 原生")
                : matchedPreset
                  ? tr`自动匹配 · ${uiMessage(matchedPreset.name)}`
                  : value.reasoningProtocol && value.reasoningProtocol !== "auto"
                    ? value.reasoningProtocol
                    : tr("OpenAI 兼容 · 自动")}
            </span>
          </span>
        </summary>
        {needsCustomDialectHint && (
          <p className="compat-hint">
            {tr("当前为自定义地址且已指定推理开关：请在下方选择该中转站对应的推理接口格式，或将上方“模型推理”改回“跟随模型默认”。")}
          </p>
        )}
        <div className="settings-grid">
          <label className="field">
            <span>{tr("接口协议")}</span>
            <select
              aria-label={tr`${label}接口协议`}
              value={effectiveProtocol}
              onChange={(event) => {
                const protocol = event.target.value as ModelConnectionProtocol;
                onChange({
                  ...value,
                  protocol,
                  reasoningProtocol:
                    protocol === "anthropic"
                      ? "anthropic"
                      : value.reasoningProtocol === "anthropic"
                        ? undefined
                        : value.reasoningProtocol,
                  verifiedBilling: undefined,
                });
              }}
            >
              <option value="openai-compatible">{tr("OpenAI 兼容（绝大多数平台与中转站）")}</option>
              <option value="anthropic">{tr("Anthropic 原生（支持 Claude 缓存折扣）")}</option>
            </select>
            <small>{tr("官方服务商会自动选择正确协议，自定义中转站可按接口类型切换。")}</small>
          </label>
          {effectiveProtocol !== "anthropic" && (
            <label className="field">
              <span>{tr("推理接口格式")}</span>
              <select
                aria-label={tr`${label}推理接口格式`}
                value={value.reasoningProtocol ?? "auto"}
                onChange={(event) => {
                  const nextProtocol = event.target.value as ReasoningProtocol;
                  onChange({
                    ...value,
                    reasoningProtocol: nextProtocol === "auto" ? undefined : nextProtocol,
                  });
                }}
              >
                {reasoningProtocolChoices
                  .filter((choice) => choice.value !== "anthropic")
                  .map((choice) => (
                    <option key={choice.value} value={choice.value}>
                      {choice.label}
                    </option>
                  ))}
              </select>
              <small>{tr("仅在使用中转站并手动开关推理时需要指定；已知官方域名会自动识别。")}</small>
            </label>
          )}
        </div>
      </details>

      <details className="advanced" style={{ gridColumn: "1 / -1" }}>
        <summary>{tr("模型容量")}</summary>
        <p className="muted">{tr("留空默认：上下文 32,768 tokens，单次回复 4,096 tokens。修改时填写服务商给出的容量。")}</p>
        <div className="settings-grid">
          <label className="field">
            <span>{tr("上下文容量（tokens）")}</span>
            <input
              type="number"
              min="1"
              step="1"
              max={Number.MAX_SAFE_INTEGER}
              aria-label={tr`${label}上下文容量`}
              placeholder={tr("程序默认")}
              value={value.contextWindow ?? ""}
              onChange={(event) =>
                onChange({
                  ...value,
                  contextWindow: event.target.value === "" ? undefined : Number(event.target.value),
                })
              }
            />
            <small>{tr("每次请求中，输入、历史和回复的合计上限。")}</small>
          </label>
          <label className="field">
            <span>{tr("最大回复长度（tokens）")}</span>
            <input
              type="number"
              min="1"
              step="1"
              max={Number.MAX_SAFE_INTEGER}
              aria-label={tr`${label}最大回复长度`}
              placeholder={tr("程序默认")}
              value={value.maxOutputTokens ?? ""}
              onChange={(event) =>
                onChange({
                  ...value,
                  maxOutputTokens:
                    event.target.value === "" ? undefined : Number(event.target.value),
                })
              }
            />
            <small>{tr("单次回复的上限，按模型支持的输出容量填写。")}</small>
          </label>
        </div>
      </details>

      {textBilling && (
        <details className="advanced" style={{ gridColumn: "1 / -1" }}>
          <summary>{tr("文字模型计费资料")}</summary>
          <p className="muted">{tr("仅在设置了 Token 或费用上限时需要填写，用于发请求前估算最高可能花费。")}</p>
          <label className="toggle-line">
            <span>{tr("我已核实当前连接的服务商计费资料")}</span>
            <input
              type="checkbox"
              checked={Boolean(value.verifiedBilling)}
              onChange={(event) =>
                onChange({ ...value, verifiedBilling: event.target.checked ? {} : undefined })
              }
            />
          </label>
          {value.verifiedBilling && (
            <>
              <p className="muted">{tr("输入上限须覆盖完整计费输入。输出字段须限制正文与推理。输入单价须覆盖缓存写入等较高费率。")}</p>
              <div className="settings-grid">
                <label className="field">
                  <span>{tr("经核实的单次输入上限（tokens）")}</span>
                  <input
                    type="number"
                    min="1"
                    step="1"
                    max={Number.MAX_SAFE_INTEGER}
                    value={value.verifiedBilling.maxInputTokens ?? ""}
                    onChange={(event) =>
                      updateBilling({ maxInputTokens: optionalNumber(event.target.value) })
                    }
                  />
                </label>
                <label className="field">
                  <span>{tr("服务商执行的输出上限字段")}</span>
                  <select
                    value={value.verifiedBilling.outputLimitField ?? ""}
                    onChange={(event) =>
                      updateBilling({
                        outputLimitField: (event.target.value || undefined) as VerifiedModelBilling["outputLimitField"],
                      })
                    }
                  >
                    <option value="">{tr("选择字段")}</option>
                    <option value="max_tokens">max_tokens</option>
                    <option value="max_completion_tokens">max_completion_tokens</option>
                  </select>
                </label>
                <label className="field">
                  <span>{tr("计费币种")}</span>
                  <input
                    maxLength={3}
                    pattern="[A-Za-z]{3}"
                    placeholder="USD"
                    value={value.verifiedBilling.currency ?? ""}
                    onChange={(event) =>
                      updateBilling({ currency: event.target.value.toUpperCase() })
                    }
                  />
                </label>
                <label className="field">
                  <span>{tr("每百万输入 token 最高单价")}</span>
                  <input
                    type="number"
                    min="0"
                    step="any"
                    value={value.verifiedBilling.inputPerMillion ?? ""}
                    onChange={(event) =>
                      updateBilling({ inputPerMillion: optionalNumber(event.target.value) })
                    }
                  />
                </label>
                <label className="field">
                  <span>{tr("每百万输出 token 最高单价")}</span>
                  <input
                    type="number"
                    min="0"
                    step="any"
                    value={value.verifiedBilling.outputPerMillion ?? ""}
                    onChange={(event) =>
                      updateBilling({ outputPerMillion: optionalNumber(event.target.value) })
                    }
                  />
                </label>
              </div>
            </>
          )}
        </details>
      )}
    </div>
  );
}
