# 更新日志 / Changelog

本文记录拼好汉化（Pinhao）各公开版本的主要演进。完整双语发布说明见 [`docs/release-notes/`](docs/release-notes/)。

This changelog tracks notable public releases of Pinhao. Full bilingual release notes live in [`docs/release-notes/`](docs/release-notes/).

---

## [0.7.1] - 2026-12-11

完整说明 / Full notes: [`docs/release-notes/v0.7.1.md`](docs/release-notes/v0.7.1.md)

### 中文亮点
- **热修：彻底解决两处「点击继续制作仍然卡住」的死锁**：
  - 修复设置页调高或清空「单任务请求次数上限 / 查证续询上限 / Token 上限 / 费用上限」后，点击「继续制作」仍被旧上限锁死的问题。
  - 修复网络中断/超时触发「上一条请求未能确认是否扣费」后，核对账单再点「继续制作」无法解除挂起状态的问题（保留完整账单审计记录，无需手动删 SQLite）。
- **隐私与技术适配可靠性加固**：远端技术模型可见材料全面隔离宿主机绝对路径；修复 DSH 判定停滞后未真正停机、首轮中断对账及关闭失败时的作业所有权保护；技术通道新增非流式端点作业内缓存、32 MiB 上游响应体硬上限与结构化拒绝 `MODEL_REFUSAL` 终态保留。
- **原生文本契约前移与多工程调度升级**：Ren'Py、RPG Maker 控制码与 Unity `format-template` 校验前移至模型收稿与人工定稿（28 项 JS/Python 跨语言契约一致）；修复异步启动/暂停竞态与多工程调度饿死，实行就绪工程轮换公平调度；隔离全局引擎目录与单工程探测、复合工作台缺失回写器显式报错。
- **桌面性能与成品开源出处**：前端按需分包消除 500 kB 构建告警（最大分块 287 kB）；IPC 通知按工程范围精准刷新并缓存大工程进度估算；5 条成品装配路径统一在 `使用说明-拼好汉化.txt` 末尾附上免费开源出处链接。

### English Highlights
- **Hotfix: Unblock both "stuck on Resume" deadlocks**:
  - Fixed raising or clearing per-task send, evidence continuation, token, or cost limits in Settings and clicking **Resume** staying clamped to the project's prior saved cap.
  - Fixed **The previous request could not be confirmed for billing** staying permanently stuck on **Resume**; clicking **Resume** now acknowledges the displayed awaiting request IDs while preserving the full spend audit trail in SQLite.
- **Privacy & DSH runtime reliability**: Isolated host absolute paths from all remote technical model payloads; enforced terminal DSH pause on stall, first-turn prompt reconciliation, and child ownership isolation on close failure; added per-job non-streaming capability caching, a 32 MiB upstream response cap, and preserved `MODEL_REFUSAL` terminal state.
- **Upfront native text validation & fair multi-project scheduling**: Unified JS/Python validation for Ren'Py, RPG Maker control codes, and Unity `format-template` at model intake and manual confirmation; made async starts revocable on pause/cancel and added fair round-robin dispatch across ready projects; isolated global engine catalog from per-project probes and required explicit failure when a selected composite supplement is missing.
- **Desktop performance & release attribution**: Code-split heavy renderer panels (largest chunk 287 kB, zero Vite warnings); added project-scoped IPC refreshes and memoized progress estimation; unified free open-source attribution in `使用说明-拼好汉化.txt` across all 5 export paths.

---

## [0.7.0] - 2026-12-01

完整说明 / Full notes: [`docs/release-notes/v0.7.0.md`](docs/release-notes/v0.7.0.md)

### 中文亮点
- **模型接入升级**：内置国内、国际与本地共 20 家服务商预设，支持一键「获取模型」、本地免密钥直连、**Anthropic Claude 原生 `/v1/messages` 协议与双断点提示词缓存**，以及 5 套推理控制方言与强制思考模型自动降档。
- **提示词与品味升级**：重写翻译/校对/OCR 提示词；新增可选「译文风格偏好」、三档快捷预设（省钱尝鲜 / 均衡推荐 / 全量精翻）与带原句证据的「人物用语卡」。
- **省钱与跨版本沿用**：新增「沿用旧版译文」索引、SQLite 请求账本与任务限额、主流模型参考估算花费（DeepSeek / Anthropic / OpenAI / Gemini / 阿里百炼）以及相同 UI 按钮自动去重。
- **引擎突破与热重导**：RPG Maker VX Ace `RGSS3A` 无损重打包与 CP932 回写；WOLF 老版混淆 `Game.dat` 重封与逐字编码定位；Godot 3/4 与 Unity（单字体 TMP 动态中文回退、噪声过滤）全面补强；MV/MZ/Unity/Godot 载体级增量重导缓存。
- **桌面端质感打磨**：统一中英文平实术语、优化窄屏/暗色模式与微动效；修复 Windows 8.3 短路径 ZIP 绑定与官方 WolfTL 0.6.2 编码识别。

### English Highlights
- **Model ecosystem**: 20 built-in China/Global/Local provider presets, live **Fetch models** discovery, keyless local server support, native **Anthropic `/v1/messages`** with dual-breakpoint prompt caching, and automatic reasoning step-down for mandatory-thinking models.
- **Localization craft**: Rewritten translation, proofreading, and OCR prompts; optional **Translation style preference**, 3 production presets (**Fast & budget / Balanced / Full review**), and evidence-bound **Character voice cards**.
- **Carryover & spend control**: Cross-version **Carry over previous translations**, durable SQLite request ledger, task caps, expanded local reference cost estimates, and cross-file UI button deduplication.
- **Engine & build gains**: Lossless VX Ace `RGSS3A` repacking, WOLF legacy `Game.dat` resealing and encoding diagnostics, Godot 3/4 and Unity single-font TMP dynamic Chinese fallback, and carrier-level incremental rebuild caching.
- **Desktop & reliability**: Plain-language bilingual terminology, dark/narrow-window polish, Windows 8.3 short-path ZIP handling, and official WolfTL 0.6.2 BMP detection.

---

## [0.6.1] - 2026-11-03

完整说明 / Full notes: [`docs/release-notes/v0.6.1.md`](docs/release-notes/v0.6.1.md)

- 替换翻译分批与排队算法，减少大工程等待并保留完整语境与并发。
- 统一初翻、校对与补交提示词，修复块间空行误判；局部连续失败时保留已通过检查的译文，其余任务继续。

## [0.6.0] - 2026-11-02

- 扩展引擎适配、技术适配交付流程与工作台体验改进。

## [0.5.8] - 2026-10-28

- 首个公开双语测试版（中文版与 English 版），提供提取、翻译校对、字体配置、独立成品导出与开源文字工作包库。

[0.7.1]: https://github.com/BlandaLin/pinhao/releases/tag/v0.7.1
[0.7.0]: https://github.com/BlandaLin/pinhao/releases/tag/v0.7.0
[0.6.1]: https://github.com/BlandaLin/pinhao/releases/tag/v0.6.1
[0.6.0]: https://github.com/BlandaLin/pinhao/releases/tag/v0.6.0
[0.5.8]: https://github.com/BlandaLin/pinhao/releases/tag/v0.5.8
