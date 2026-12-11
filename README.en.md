<p align="center">
  <img src="apps/desktop/public/pinhao-app-icon.png" width="136" height="136" alt="Pinhao logo">
</p>

<h1 align="center">Pinhao · 拼好汉化</h1>

<p align="center"><strong>Turn a game you love into a story you can read.</strong></p>

<p align="center">A Windows workbench for text extraction, AI translation and proofreading, fonts, and standalone localized games.</p>

<p align="center"><a href="README.md">中文</a> · English</p>

<p align="center">
  <a href="https://blandalin.github.io/pinhao/"><strong>Website</strong></a> ·
  <a href="https://github.com/BlandaLin/pinhao/releases/tag/v0.7.1">Download English</a> ·
  <a href="https://github.com/BlandaLin/pinhao/releases/tag/v0.7.1">中文版</a> ·
  <a href="CHANGELOG.md">Changelog</a> ·
  <a href="https://github.com/BlandaLin/pinhao/discussions">Discussions</a> ·
  <a href="https://github.com/BlandaLin/pinhao/issues">Report an issue</a>
</p>

<p align="center">
  <a href="https://github.com/BlandaLin/pinhao/actions/workflows/check.yml"><img src="https://img.shields.io/github/actions/workflow/status/BlandaLin/pinhao/check.yml?branch=main&style=flat-square&label=CI&color=4c9a68" alt="Build and Check"></a>
  <a href="https://github.com/BlandaLin/pinhao/releases/latest"><img src="https://img.shields.io/github/v/release/BlandaLin/pinhao?style=flat-square&label=Release&color=c45a3d" alt="Latest Release"></a>
  <img src="https://img.shields.io/badge/Windows-10%20%2F%2011%20x64-3b6ea5?style=flat-square" alt="Windows 10 / 11 x64">
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-GPL--3.0%20%2F%20MIT-7a6c5d?style=flat-square" alt="License GPL-3.0 / MIT"></a>
</p>

<p align="center"><sub>Free &amp; open-source software; bring your own cloud or local model API · Screenshots adapt to light / dark mode</sub></p>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/media/overview-en-dark.jpg">
  <source media="(prefers-color-scheme: light)" srcset=".github/media/overview-en.jpg">
  <img alt="Pinhao 0.7.0 English interface: project overview for The Lighthouse Letter" src=".github/media/overview-en.jpg">
</picture>

<p align="center"><sub>Original sample project with prefilled translations, shown in the 0.7.0 interface (adapts to GitHub light/dark theme).</sub></p>

## From One Game to a Workbench

While localizing games, I ran into text that existing tools could not extract. The rest of the work stopped with it. Pinhao brings extraction, technical investigation, translation, proofreading, and assembly into the same project.

- **Build a standalone localized copy.** Import a game, connect your cloud or local model in one click, translate, proofread, and build. The finished copy runs without Pinhao.
- **Investigate missing text.** Native parsers handle known formats. The technical assistant examines remaining resources, runs tools, and writes adapters. Text enters the workbench after its adapter passes the checks.
- **Keep, carry over, and exchange your work.** Translations, character voice notes, and progress stay on your computer. Carry verified translations across game updates, or export a text package for another AI tool or a human translator and import the results.

**Import → Extract → Translate and proofread → Build → Check in the game**

<details>
<summary>20-second workflow preview: Overview → 20 Provider Presets → Workbench → Standalone Build</summary>

![Pinhao 0.7.0 workflow tour](.github/media/demo-tour-en.webp)

</details>

## Get Started

| Interface | Windows download | Default target for new settings |
| --- | --- | --- |
| English | [pinhao-0.7.1-en-Windows-x64.zip](https://github.com/BlandaLin/pinhao/releases/download/v0.7.1/pinhao-0.7.1-en-Windows-x64.zip) | English |
| 中文 | [pinhao-0.7.1-Windows-x64.zip](https://github.com/BlandaLin/pinhao/releases/download/v0.7.1/pinhao-0.7.1-Windows-x64.zip) | Simplified Chinese |

1. **Extract the whole archive and run `PinhaoWorkbench.exe`.** Use any writable folder. Keep the other files beside the executable.
2. **Connect a model in Settings.** Pick from **20 built-in provider presets** across China, Global, and Local endpoints (supporting both OpenAI-compatible APIs and native **Anthropic Claude `/v1/messages`**), enter your key, and click **Fetch models**; local servers (Ollama / LM Studio / vLLM) connect without an API key. Optionally choose a production preset (**Fast & budget / Balanced / Full review**) and **Translation style preference**, then save and test the connection. Text and technical tasks can use different models.
3. **Drag in a game folder or executable.** Check the extracted text, then choose **Start translation & review**. Set optional request/cost caps and review local reference cost estimates; try a small project first to verify quality.
4. **Generate a localized copy in Builds & Export.** Open it and check dialogue, choices, fonts, and save/load. Export a sharing ZIP when it is ready.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/media/settings-en-dark.jpg">
  <source media="(prefers-color-scheme: light)" srcset=".github/media/settings-en.jpg">
  <img alt="Pinhao 0.7.0 English Settings: 20 provider presets and live model discovery" src=".github/media/settings-en.jpg">
</picture>

Settings and the project index live in `data` beside the app. Projects and localized copies default to folders beside the original game. Keep `data` and your project folders when updating. [Project storage](docs/product/PROJECT_STORAGE.md)

**Official builds are free. Do not pay to buy the official package. API costs follow your provider's pricing; the app shows local reference estimates for DeepSeek, Anthropic, OpenAI, Gemini, and DashScope (always check your provider invoice).** You can also connect a compatible [local model server](docs/product/LOCAL_MODELS.md).

## Engines and Formats

The following engines have integrated extraction, writeback, and build tools. Custom plugins, resource formats, and encryption affect compatibility with individual games.

| Engine | Resources handled |
| --- | --- |
| RPG Maker MV / MZ | JSON data, bound script display text, incremental rebuild cache, fonts, and standalone assembly |
| RPG Maker XP / VX / VX Ace | Ruby Marshal data, RGSS scripts, lossless `RGSS3A` repacking, and explicit CP932 writeback |
| RPG Maker 2000 / 2003 | LCF data detection and writeback; Chinese builds use EasyRPG |
| WOLF RPG Editor | Archives, legacy `Game.dat` resealing, encoding diagnostics, native WolfTL writeback, and font configuration |
| TyranoScript / KiriKiri KAG | Scenario scripts, display names, buttons, and supported ASAR / XP3 archives |
| Ren'Py | RPY, static RPYC recovery, corrupt script isolation, RPA2 / RPA3 |
| Godot / Unity | Godot 3/4 scenes, `.tres`, `.mo`, and single-pass play assistance; Unity TMP dynamic Chinese fallback, external chapter bundles, incremental rebuilds, and noise filtering |
| Pixel Game Maker MV / SMILE GAME BUILDER / RPG Developer Bakin | Integrated project formats, resource containers, font slots, and display-event text |

For supported resources and limits, see [native engine routes](docs/product/NATIVE_ENGINES.md). Identification, extraction, writeback, and in-game verification are different results.

## Translation, Proofreading, and the Text Workbench

Translation requests carry complete text units with kind-aware localization craft (compact UI buttons, punchy item/skill names, natural dialogue, clear system text) plus your optional **Translation style preference**. Requests and replies use short-marked plain-text blocks while engineering locations stay on your computer; native Anthropic connections attach dual-breakpoint prompt caching automatically. Scene proofreading follows the first translation pass, the final terminology check resolves actual disagreements, and identical UI buttons are reused automatically across files.

Evidence-bound **Character voice cards** capture recurring character tone and pronouns and can be confirmed, locked, revoked, or rebound in the workbench. When a game releases an update, **Carry over previous translations** reuses verified translations instead of translating everything again.

Search source text and translations, filter by status, jump to a page, and inspect context. Every model call is recorded in a local SQLite request ledger with page deduplication, optional budget caps, and resume protection; validated results survive interruptions and pauses, and resumed work requests only what remains. When a mandatory-thinking model rejects disabling reasoning, Pinhao automatically steps down to minimal reasoning instead of failing.

After three consecutive format attempts without progress, partially successful tasks retain valid work and park remaining items for explicit retry; other tasks continue by default. Entirely ineffective delivery, global blockers, or strict-pause settings still pause work while sent requests drain and save.

Players, translators, and coordinators work on the same project. When taking over an existing translation, use the current translations as the baseline for edits. Work on a separate copy; do not overwrite the original game or personal saves. Play assistance that changes gameplay or saves is separate from translation.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/media/text-workbench-en-dark.jpg">
  <source media="(prefers-color-scheme: light)" srcset=".github/media/text-workbench-en.jpg">
  <img alt="Pinhao 0.7.0 English Text Workbench: source text, translation, and context" src=".github/media/text-workbench-en.jpg">
</picture>

ZIP text packages carry source text, translations, and scene references for external AI tools and human translators. On import, Pinhao checks revisions and flags conflicting edits. [Text packages](docs/product/TEXT_PACKAGE.md) · [Open read/write library](packages/exchange/README.md)

## Fonts and Play Assistance

- Use Source Han Serif, Source Han Sans, LXGW WenKai, the game's font, or your own TTF / OTF; Unity builds support single-font TMP dynamic Chinese fallback to prevent missing-glyph boxes and bundle bloat.
- Engine-specific play assistance includes characters, inventory, money, movement, switches, and variables. Gallery unlocks need the game's actual unlock conditions.
- RPG Maker MV / MZ builds can export JoiPlay `.rga` packages with resource compatibility reports. Check actual play on the target device.
- Optional image-text processing supports flat-background PNG regions with pixel-accurate coordinates and vertical-text grouping.

<details>
<summary>First-launch guide and font settings</summary>

![Pinhao 0.7.0 English Getting Started guide](.github/media/welcome-en.jpg)

![Pinhao English font settings](.github/media/font-choices-en.jpg)

</details>

[Play assistance](docs/product/PLAY_ASSIST.md) · [Mobile play](docs/product/GAME_TYPES_AND_MOBILE.md)

## Technical Assistant and Script Permissions

Technical tasks use [DeepSeek Harness](docs/product/DSH_RUNTIME.md) with the model you choose. The technical assistant reads resources, calls tools, writes adapters, and corrects them using validation results. Validated adapters stay with the project for reuse.

Script execution requires permission for each project. **Scripts run with your Windows user's file and network access.** The host keeps API keys and does not pass them to scripts. Pause a project before revoking permission. [Technical adaptation](docs/product/AUTONOMOUS_ADAPTATION.md)

## Beta Feedback

This version is in public beta. Complex plugins, encrypted resources, dynamic text, and font layout remain active areas of development. Keep the original game and saves, and check the result in the game.

Report issues in [GitHub Issues](https://github.com/BlandaLin/pinhao/issues) with the version, steps, error message, and relevant screenshots. For missing text, identify the dialogue or menu; for terminology, include a few lines of context. **Redact keys and personal information. Keep complete games, private projects, and saves out of public reports.**

[0.7.1 release notes](docs/release-notes/v0.7.1.md) · [0.7.0 known issues](docs/release-notes/v0.7.0.md#known-issues) · [Changelog](CHANGELOG.md) · [Security](SECURITY.md) · [Contributing](docs/CONTRIBUTING.md)

## Development

The desktop uses Electron, TypeScript / React, and SQLite. Native codecs run in a separate Python process.

<details>
<summary>Run and package from source</summary>

On Windows, prepare Node.js 24.5+, npm, and Git:

```powershell
npm ci
npm run prepare:tools
npm run prepare:dsh -- --build
$env:PINHAO_UI_LANGUAGE = "en"
npm run build
npm run desktop
```

Keep the language variable set in the same PowerShell session when packaging. Clear it for the default Chinese build. New settings default to English or Simplified Chinese respectively; saved language choices are preserved.

```powershell
npm run check:public
npm test
npm run test:engines
npm run test:ui
npm run package
```

First setup downloads pinned tools and fonts. Compiling the managed bridge requires Windows .NET Framework 3.5; portable builds include compiled binaries. See the [desktop development guide](apps/desktop/README.md) for prerequisites and [GitHub Actions](https://github.com/BlandaLin/pinhao/actions/workflows/check.yml) for automated checks.

</details>

[Acceptance criteria](docs/product/ACCEPTANCE.md) · [Text delivery protocol](docs/product/TEXT_EXECUTION.md) · [Contributing](docs/CONTRIBUTING.md)

## License and Sharing

The desktop uses [GPL-3.0-or-later](LICENSE); the standalone text-package library uses [MIT](packages/exchange/LICENSE). Fonts and third-party components retain their own licenses. Game resources, translations, and assets follow their respective permissions.

Share the [official repository](https://github.com/BlandaLin/pinhao) and download links. Official builds are free.
