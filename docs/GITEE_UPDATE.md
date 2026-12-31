# 补天云课堂桌面端更新

桌面端更新使用 GitHub Actions 构建，使用 GitHub 发布文件仓库保存安装包，再由 GitHub Actions 推送到 Gitee 发布文件仓库提供国内下载。

## 发布仓库

- GitHub 发布文件仓库是 `nielang5201314-ops/nuaa-butian-classroom-releases`
- Gitee 发布文件仓库是 `liucheng270/nuaa-butian-classroom-releases`
- 两个仓库都需要公开
- Gitee 发布仓库需要手动创建为公开空仓库，名称必须是 `nuaa-butian-classroom-releases`

发布文件仓库的结构如下：

```text
update.json
releases/
└── v1.2.1/
    ├── 补天云课堂-v1.2.1-Setup-win64.exe
    └── 补天云课堂-v1.2.1-Setup-macOS-arm64.dmg
```

客户端固定读取：

```text
https://gitee.com/liucheng270/nuaa-butian-classroom-releases/raw/main/update.json
```

## GitHub Actions 配置

源码仓库需要有两个 Actions Secret。

- `RELEASE_REPO_TOKEN` 使用 GitHub Fine-grained personal access token 创建，只授予 `nielang5201314-ops/nuaa-butian-classroom-releases` 仓库的 Contents read and write 权限。
- `GITEE_TOKEN` 使用 Gitee 个人令牌，授予仓库读写权限。它只在 GitHub Actions 中使用，不会放进客户端。

Gitee 的仓库级令牌不能创建新仓库，所以首次使用前要在 Gitee 手动创建一个公开空仓库。创建完成后，工作流会自动推送文件和 Tag。

工作流在源码仓库的 Tag 以 `v` 开头时触发，也可以手动运行。它会完成以下工作：

1. 编译 Windows 安装程序。
2. 编译 macOS DMG。
3. 计算两个安装包的 SHA-256。
4. 将安装包提交到发布文件仓库的 `releases/<版本>/`。
5. 生成并提交 `update.json`。
6. 在发布文件仓库创建同名 Tag。
7. 将同一批文件和 Tag 推送到 Gitee。
8. 检查 Gitee 是否出现最新清单。

工作流不再上传 Gitee Release 附件。安装包作为普通仓库文件提交，Gitee 端直接收到分支、文件和 Tag。

## 更新清单

`update.json` 使用固定格式：

```json
{
  "version": "1.2.1",
  "releaseNotes": "修复问题并提升稳定性。",
  "platforms": {
    "windows-x64": {
      "url": "https://gitee.com/liucheng270/nuaa-butian-classroom-releases/raw/main/releases/v1.2.1/补天云课堂-v1.2.1-Setup-win64.exe",
      "fileName": "补天云课堂-v1.2.1-Setup-win64.exe",
      "sha256": "..."
    },
    "macos-arm64": {
      "url": "https://gitee.com/liucheng270/nuaa-butian-classroom-releases/raw/main/releases/v1.2.1/补天云课堂-v1.2.1-Setup-macOS-arm64.dmg",
      "fileName": "补天云课堂-v1.2.1-Setup-macOS-arm64.dmg",
      "sha256": "..."
    }
  }
}
```

客户端不需要 Gitee Token。更新清单和安装包都是公开文件。SHA-256 用于发现下载损坏，不能代替 Windows Authenticode 或 macOS 代码签名。正式发布时仍应使用平台签名。

## 客户端行为

- 软件启动后后台检查更新
- 手动菜单可以再次检查
- Windows 下载 EXE，校验 SHA-256 后打开安装程序
- macOS 下载 DMG，校验 SHA-256 后打开磁盘映像
- 用户选择稍后时不下载
- 没有配置真实 Gitee 地址时不访问网络

macOS 当前采用打开 DMG 的安装方式，用户仍需要按 macOS 安装流程完成替换。后续如果需要静默替换，可以再增加独立更新辅助程序。

## 发布检查

建议使用旧版本客户端验证新版本：

1. 先确认 GitHub 发布文件仓库已经出现安装包和 `update.json`。
2. 再确认 Gitee 发布文件仓库已经出现相同文件。
3. 检查 Gitee `raw/main/update.json` 可以正常打开。
4. 从旧版本客户端执行检查更新。
5. 确认下载后 SHA-256 校验通过。

建议保留最近几个版本，避免使用强制推送清理仓库历史。单个安装包接近 Gitee 文件大小限制时，应改用对象存储或 CDN。
