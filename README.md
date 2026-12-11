<p align="center">
  <img src="apps/desktop/public/pinhao-app-icon.png" width="136" height="136" alt="拼好汉化标志">
</p>

<h1 align="center">拼好汉化 · Pinhao</h1>

<p align="center"><strong>把喜欢的游戏，做成读得懂的故事。</strong></p>

<p align="center">Windows 游戏翻译工作台：提取文字、AI 翻译与校对、字体设置、独立成品。</p>

<p align="center">中文 · <a href="README.en.md">English</a></p>

<p align="center">
  <a href="https://blandalin.github.io/pinhao/"><strong>官网下载</strong></a> ·
  <a href="https://github.com/BlandaLin/pinhao/releases/tag/v0.7.1">下载中文版</a> ·
  <a href="https://github.com/BlandaLin/pinhao/releases/tag/v0.7.1">Download English</a> ·
  <a href="CHANGELOG.md">更新日志</a> ·
  <a href="https://github.com/BlandaLin/pinhao/discussions">讨论区</a> ·
  <a href="https://github.com/BlandaLin/pinhao/issues">反馈问题</a>
</p>

<p align="center">
  <a href="https://github.com/BlandaLin/pinhao/actions/workflows/check.yml"><img src="https://img.shields.io/github/actions/workflow/status/BlandaLin/pinhao/check.yml?branch=main&style=flat-square&label=CI&color=4c9a68" alt="Build and Check"></a>
  <a href="https://github.com/BlandaLin/pinhao/releases/latest"><img src="https://img.shields.io/github/v/release/BlandaLin/pinhao?style=flat-square&label=Release&color=c45a3d" alt="Latest Release"></a>
  <img src="https://img.shields.io/badge/Windows-10%20%2F%2011%20x64-3b6ea5?style=flat-square" alt="Windows 10 / 11 x64">
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-GPL--3.0%20%2F%20MIT-7a6c5d?style=flat-square" alt="License GPL-3.0 / MIT"></a>
</p>

<p align="center"><sub>软件免费开源，自备云端或本地模型 API · 随系统自动切换亮 / 暗色预览</sub></p>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/media/overview-dark.jpg">
  <source media="(prefers-color-scheme: light)" srcset=".github/media/overview.jpg">
  <img alt="拼好汉化 0.7.0 中文界面：灯塔来信示例工程的制作总览" src=".github/media/overview.jpg">
</picture>

<p align="center"><sub>自写示例工程，使用预先填写的译文；截图来自 0.7.0 界面（自动适配 GitHub 亮/暗主题）。</sub></p>

## 从一款游戏开始

我做游戏汉化时，遇到过现成工具提不出文字、后续工作也跟着停下来的情况。拼好把提取、技术调查、翻译校对和成品制作放到一起，让这些工作在同一个项目里继续。

- **制作独立汉化版。** 导入游戏，一键连接自己的云端或本地模型，完成翻译、校对与构建。成品是独立游戏目录，游玩时无需运行拼好。
- **调查漏提文字。** 原生解析器处理已知格式，技术助手检查剩余资源、运行工具并编写适配方案，通过检查的文字接入工作台。
- **保留、沿用并交换成果。** 译文、人物用语与进度保存在本地；游戏更新版本时可核验并沿用旧版译文，也可导出文字工作包交给其他 AI 工具或译者处理后再导回。

**导入游戏 → 提取文字 → 翻译与校对 → 生成成品 → 打开游戏检查**

<details>
<summary>20 秒流程速览：总览 → 20 家模型一键连接 → 文字工作台 → 独立成品</summary>

![拼好汉化 0.7.0 完整流程演示](.github/media/demo-tour.webp)

</details>

## 开始使用

| 界面版本 | Windows 下载 | 新配置的默认翻译目标 |
| --- | --- | --- |
| 中文 | [pinhao-0.7.1-Windows-x64.zip](https://github.com/BlandaLin/pinhao/releases/download/v0.7.1/pinhao-0.7.1-Windows-x64.zip) | 简体中文 |
| English | [pinhao-0.7.1-en-Windows-x64.zip](https://github.com/BlandaLin/pinhao/releases/download/v0.7.1/pinhao-0.7.1-en-Windows-x64.zip) | 英语 |

1. **完整解压，运行 `PinhaoWorkbench.exe`。** 软件可以放在任意可写目录，不要只取出 EXE。
2. **在“设置”连接模型。** 内置国内、国际与本地共 **20 家服务商预设**（支持 OpenAI 兼容与 **Anthropic Claude 原生协议**），填入密钥即可一键**获取模型**；本地服务（Ollama / LM Studio / vLLM）支持免密钥直连。按需选择**省钱尝鲜 / 均衡推荐 / 全量精翻**与可选**译文风格偏好**，保存后测试连接。文字任务与技术任务可分别指定模型。
3. **拖入游戏目录或启动程序。** 查看提取的文字，点击“开始翻译与校对”。支持设置请求/费用上限与查看本地参考估算花费，建议先用小项目确认效果。
4. **在“成品与导出”生成汉化版。** 打开成品检查对白、选项、字体和存读档，确认后导出分享 ZIP。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/media/settings-dark.jpg">
  <source media="(prefers-color-scheme: light)" srcset=".github/media/settings.jpg">
  <img alt="拼好汉化 0.7.0 中文设置页：20 家服务商预设与一键获取模型" src=".github/media/settings.jpg">
</picture>

设置和项目索引保存在程序旁的 `data` 文件夹；工程与成品默认放在原游戏旁边。更新程序时保留 `data` 和工程目录。[文件存储说明](docs/product/PROJECT_STORAGE.md)

**官方软件免费，请勿付费购买官方包。模型 API 费用按服务商定价计算，界面提供 DeepSeek、Anthropic、OpenAI、Gemini、阿里百炼等主流模型的本地参考估算（最终账单以服务商控制台为准）。** 也可连接兼容 API 的[本地模型](docs/product/LOCAL_MODELS.md)。

## 引擎与格式

以下引擎已接入提取、回写和成品处理工具。自定义插件、特殊资源和加密方式会影响具体游戏的处理结果。

| 引擎 | 处理内容 |
| --- | --- |
| RPG Maker MV / MZ | JSON 数据、已绑定的脚本显示文字、增量构建缓存、字体与独立成品 |
| RPG Maker XP / VX / VX Ace | Ruby Marshal 数据、RGSS 脚本、`RGSS3A` 原厂归档无损重打包与 CP932 安全回写 |
| RPG Maker 2000 / 2003 | LCF 数据识别与回写；中文成品使用 EasyRPG |
| WOLF RPG Editor | 归档、老版混淆 `Game.dat` 重封、编码诊断、WolfTL 回写与字体配置 |
| TyranoScript / KiriKiri KAG | 场景脚本、显示名、按钮及支持的 ASAR / XP3 归档 |
| Ren'Py | RPY、RPYC 静态恢复、坏脚本隔离、RPA2 / RPA3 |
| Godot / Unity | Godot 3/4 场景、`.tres`、`.mo` 与单趟游玩辅助；Unity TMP 动态中文回退、外部章节包、增量重导与噪声过滤 |
| Pixel Game Maker MV / SMILE GAME BUILDER / RPG Developer Bakin | 已接入的项目格式、资源容器、字体槽与显示事件文字 |

具体格式与边界见[原生引擎说明](docs/product/NATIVE_ENGINES.md)。识别、提取、回写和实机游玩是不同的验收结果。

## 翻译、校对与文字工作台

翻译按完整语义单元组织，按文字用途（菜单按钮、道具技能、剧情对白、系统说明）区分长度与自然度准则，并支持可选的**译文风格偏好**。正文请求与回包使用短标记纯文字分段，工程定位留在本机；Anthropic 原生协议自动启用双断点提示词缓存以节省长上下文费用。初翻后进行场景校对，最后处理实际存在的译名分歧；相同 UI 按钮跨文件自动去重复用。

软件会自动沉淀带原句证据的**人物用语卡**（可在工作台确认、锁定、撤销或重新关联），帮助跨章节保持角色称呼与口吻一致。游戏发布新版本时，可在工程中核验并**沿用旧版译文**，不必从头重翻。

文字工作台可搜索原文和译文、按状态筛选、输入页码跳转并查看上下文。所有请求记录在本地 SQLite 账本中，支持分页去重、任务限额与断流续跑；暂停或中断时保留已通过检查的完整成果，继续时只补剩余部分。面对不支持彻底关闭推理的强制思考模型，软件会自动平滑降档至最低推理，避免请求卡死。

连续三次格式尝试无进展后，有有效成果的局部任务保留合格部分，余项列为待明确重试，默认其他任务继续；整批无有效交稿、全局阻塞或启用严格暂停时仍会暂停，已发送请求继续保存。

自己制作、接手续修或分工校对都使用同一工程；已有译文以当前版本为基线，不因重试整批覆盖。默认在独立副本施工，保留原游戏和私人存档。汉化与修改玩法或存档是两项不同授权。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/media/text-workbench-dark.jpg">
  <source media="(prefers-color-scheme: light)" srcset=".github/media/text-workbench.jpg">
  <img alt="拼好汉化 0.7.0 中文文字工作台：原文、译文与上下文" src=".github/media/text-workbench.jpg">
</picture>

导出的 ZIP 文字工作包包含原文、译文和场景参考，可交给外部 AI 或人工处理。回导时核对版本并提示修改冲突。[工作包说明](docs/product/TEXT_PACKAGE.md) · [开放读写库](packages/exchange/README.md)

## 字体与游玩辅助

- 内置思源宋体、思源黑体和霞鹜文楷，也可使用游戏原字体或自己的 TTF / OTF；Unity 成品支持单字体 TMP 动态中文回退，避免缺字方块与体积膨胀。
- 游玩辅助按引擎提供角色、物品、金钱、移动、开关和变量编辑；回想解锁需要找到对应游戏的解锁条件。
- RPG Maker MV / MZ 成品可导出 JoiPlay `.rga` 手机游玩包，导出报告列出资源兼容检查结果；仍须在设备上检查实际游玩。
- 可选图片文字处理支持平整背景 PNG 区域的像素坐标识别与竖排文字合并。

<details>
<summary>查看字体设置与首次使用指南</summary>

![拼好汉化 0.7.0 中文首次使用指南](.github/media/welcome.jpg)

![拼好汉化中文字体设置](.github/media/font-choices.jpg)

</details>

[游玩辅助说明](docs/product/PLAY_ASSIST.md) · [手机游玩说明](docs/product/GAME_TYPES_AND_MOBILE.md)

## 技术助手与执行权限

技术任务使用 [DeepSeek Harness](docs/product/DSH_RUNTIME.md)，模型由你选择。技术助手读取资源、调用工具、编写适配器，并根据检查结果修正；已通过检查的适配结果保存在项目中供后续复用。

启用技术脚本需要按项目授权。**脚本以当前 Windows 用户权限访问文件和网络。** API 密钥由主程序保管，不传给脚本；授权可在暂停后撤销。[技术适配说明](docs/product/AUTONOMOUS_ADAPTATION.md)

## 公测与反馈

当前版本仍在公测。复杂插件、加密资源、动态文字和字体布局是重点改进范围。请保留原游戏与存档，并在成品中检查实际显示。

遇到问题，请在 [Issues](https://github.com/BlandaLin/pinhao/issues) 提供版本、操作步骤、错误提示和相关截图。漏字时指出具体对白或菜单；译名问题附几句上下文即可。**遮盖密钥和个人信息，不要公开上传整款游戏、私人工程或存档。**

[0.7.1 更新说明](docs/release-notes/v0.7.1.md) · [0.7.0 已知问题](docs/release-notes/v0.7.0.md#known-issues) · [更新日志](CHANGELOG.md) · [安全说明](SECURITY.md) · [反馈与贡献](docs/CONTRIBUTING.md)

## 开发

桌面端使用 Electron、TypeScript / React 和 SQLite；原生编解码器由 Python 进程调用。

<details>
<summary>从源码运行与打包</summary>

Windows 上准备 Node.js 24.5+、npm 和 Git：

```powershell
npm ci
npm run prepare:tools
npm run prepare:dsh -- --build
npm run build
npm run desktop
```

英文构建在同一 PowerShell 会话中先设置 `$env:PINHAO_UI_LANGUAGE = "en"`，再执行 `npm run build` 和 `npm run package`；中文构建清除该环境变量。两者分别为新配置提供英语、简体中文的翻译目标，保留已有语言选择。

```powershell
npm run check:public
npm test
npm run test:engines
npm run test:ui
npm run package
```

首次准备会下载固定版本的工具与字体。编译托管桥需要 Windows .NET Framework 3.5；便携包已包含编译结果。完整环境说明见[桌面开发文档](apps/desktop/README.md)，自动检查结果见 [GitHub Actions](https://github.com/BlandaLin/pinhao/actions/workflows/check.yml)。

</details>

[交付验收](docs/product/ACCEPTANCE.md) · [文字交稿协议](docs/product/TEXT_EXECUTION.md) · [贡献指南](docs/CONTRIBUTING.md)

## 许可与分享

主程序采用 [GPL-3.0-or-later](LICENSE)，独立文字工作包库采用 [MIT](packages/exchange/LICENSE)。内置字体和第三方组件保留各自许可证。游戏、译文和素材的使用与分发遵循各自授权。

欢迎分享[官方仓库](https://github.com/BlandaLin/pinhao)和下载地址。官方软件免费提供。
