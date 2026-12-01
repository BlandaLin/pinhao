# 安全政策 / Security Policy

[中文](#中文) · [English](#english)

## 中文

### 支持的版本

我们仅为当前最新公开版本提供安全修复：

| 版本 | 安全支持 |
| --- | --- |
| `0.7.x`（最新） | 支持 |
| `< 0.7.0` | 请升级至最新版本 |

### 安全边界说明

- **API 密钥只留本机**：模型 API 密钥通过 Windows 系统凭据加密保存在本机 `data` 目录中，仅用于向你配置的模型服务商发起请求，不上传至任何第三方服务器，也不会传递给项目技术脚本。
- **独立副本施工**：所有回写与成品生成均在独立目录中进行，默认不覆盖原游戏目录与个人存档。
- **技术脚本权限**：按项目显式授权后，技术适配脚本以当前 Windows 用户权限运行；请仅对可信的本地工程启用，并可在暂停后随时撤销授权。详见[技术适配说明](docs/product/AUTONOMOUS_ADAPTATION.md)。
- **官方下载验证**：请仅从 [GitHub Releases](https://github.com/BlandaLin/pinhao/releases) 下载官方包并核对 `SHA256SUMS.txt`。官方软件免费。

### 报告安全漏洞

如果你发现了安全漏洞（如密钥泄露、路径穿越、归档解包逃逸、沙箱绕过等），**请勿在公开 Issue 中披露细节**，建议通过以下私密渠道联系：

- 优先使用 [GitHub Private Security Advisory](https://github.com/BlandaLin/pinhao/security/advisories/new) 私下提交；
- 提交时请附带受影响版本、复现步骤与最小合成样例（切勿附带真实密钥、私人存档或完整商业游戏）。

收到报告后我们会在合理时间内确认并跟进修复。

---

## English

### Supported Versions

Security updates are provided for the latest public release series:

| Version | Supported |
| --- | --- |
| `0.7.x` (Latest) | Yes |
| `< 0.7.0` | Please update to the latest release |

### Security Model

- **Local-only API keys**: Provider API keys are encrypted locally using Windows credential protection inside the local `data` folder. They are sent only to the model endpoint you configure and are never passed to technical scripts.
- **Isolated builds**: Extraction, writeback, and assembly work on separate copies without overwriting original game folders or personal saves.
- **Technical script permissions**: Project-scoped script execution requires explicit authorization and runs with your Windows user permissions. Pause a project to revoke permission at any time. See [Technical adaptation](docs/product/AUTONOMOUS_ADAPTATION.md).
- **Official downloads**: Download releases only from [GitHub Releases](https://github.com/BlandaLin/pinhao/releases) and verify `SHA256SUMS.txt`. Official builds are free.

### Reporting a Vulnerability

Please **do not open a public issue** for security vulnerabilities (such as credential leaks, path traversal, archive extraction escape, or sandbox bypasses).

- Submit privately via [GitHub Private Security Advisory](https://github.com/BlandaLin/pinhao/security/advisories/new).
- Include the affected version, reproduction steps, and a minimal synthetic fixture (never real API keys, private saves, or commercial games).
