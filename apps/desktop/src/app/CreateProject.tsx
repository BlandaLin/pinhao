import { tr } from "../../shared/ui-language.js";
import { useEffect, useState, type FormEvent } from "react";
import { Upload } from "lucide-react";
import type { LcfEngine, ProjectImport } from "../../../../packages/contracts/index";
import { nativeDesktop } from "../api";
import { Button, Modal, PathField } from "../components";
import { LcfVersionField } from "./LcfVersion";

export default function CreateProject({
  initialGameDir,
  dropRevision,
  dragging,
  busy,
  onClose,
  onCreate,
  onError,
  error,
}: {
  initialGameDir: string;
  dropRevision: number;
  dragging: boolean;
  busy: boolean;
  error: string;
  onClose: () => void;
  onCreate: (input: ProjectImport) => Promise<void>;
  onError: (failure: unknown) => void;
}) {
  const [gameDir, setGameDir] = useState(initialGameDir);
  const [lcfEngine, setLcfEngine] = useState<LcfEngine | "">("");
  const [name, setName] = useState("");
  const [sourceLanguage, setSourceLanguage] = useState("");
  const [outputDir, setOutputDir] = useState("");
  function changeGameDir(value: string) {
    setGameDir(value);
    setLcfEngine("");
  }
  useEffect(() => { if (initialGameDir) changeGameDir(initialGameDir); }, [initialGameDir, dropRevision]);
  function submit(event: FormEvent) {
    event.preventDefault();
    let language: string | undefined;
    try {
      const entered = sourceLanguage.trim();
      if (entered) [language] = Intl.getCanonicalLocales(entered.replaceAll("_", "-"));
    } catch {
      onError(new Error(tr("请输入原文语言代码，例如 en 或 ja。")));
      return;
    }
    if (gameDir.trim())
      void onCreate({
        gameDir: gameDir.trim(),
        name: name.trim() || undefined,
        outputDir: outputDir.trim() || undefined,
        ...(language ? { sourceLanguage: language } : {}),
        ...(lcfEngine ? { lcfEngine } : {}),
      });
  }
  return (
    <Modal title={tr("导入游戏")} onClose={onClose} busy={busy} error={error}>
      <form onSubmit={submit}>
        <p className="dialog-intro">
          {tr("选择游戏目录。工程建在游戏旁，不修改原版。")}
        </p>
        {nativeDesktop && (
          <div className={`game-drop-target ${dragging ? "active" : ""}`}>
            <Upload size={25} />
            <strong>{dragging ? tr("松开以填入游戏目录") : tr("把游戏拖到这里")}</strong>
            <span>{tr("支持游戏文件夹、启动程序和快捷方式")}</span>
          </div>
        )}
        <PathField
          label={tr("游戏目录")}
          value={gameDir}
          onChange={changeGameDir}
          placeholder={tr("例如 D:\\Games\\游戏名称")}
          onError={onError}
        />
        <label className="field">
          <span>
            {tr("项目名称")} <small>{tr("可选")}</small>
          </span>
          <input
            value={name}
            onChange={(event) => setName(event.target.value)}
            placeholder={tr("使用游戏目录名")}
          />
        </label>
        <label className="field">
          <span>{tr("原文语言")} <small>{tr("可选")}</small></span>
          <input value={sourceLanguage} onChange={event => setSourceLanguage(event.target.value)}
            placeholder={tr("例如 en 或 ja")} autoComplete="off" spellCheck={false} />
        </label>
        <PathField
          label={tr("成品保存文件夹（可选）")}
          value={outputDir}
          onChange={setOutputDir}
          placeholder={tr("默认保存在游戏旁的“游戏名-汉化版”")}
          onError={onError}
        />
        <details className="technical-jobs">
          <summary>{tr("RPG Maker 2000/2003 版本设置")}</summary>
          <LcfVersionField value={lcfEngine} onChange={setLcfEngine} allowAuto />
        </details>
        <div className="dialog-actions">
          <Button onClick={onClose} disabled={busy}>
            {tr("取消")}
          </Button>
          <Button
            type="submit"
            variant="primary"
            busy={busy}
            disabled={!gameDir.trim()}
          >
            {tr("导入并提取文字")}
          </Button>
        </div>
      </form>
    </Modal>
  );
}
