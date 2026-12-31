<div align="center">

<img src="docs/logo.png" width="120" height="120" alt="补天云课堂" />

<h1>补天云课堂</h1>

<p><b>漏掉的课，补天帮你补回来。</b></p>
<p>专为南京航空航天大学「飞天云课堂」打造的独立轻量原生桌面客户端</p>

<p>
  <a href="https://github.com/nielang5201314-ops/nuaa-butian-classroom/releases/latest">
    <img src="https://img.shields.io/github/v/release/nielang5201314-ops/nuaa-butian-classroom?style=flat-square&color=0284C7&label=Release" alt="Release" />
  </a>
  <a href="https://github.com/nielang5201314-ops/nuaa-butian-classroom/releases">
    <img src="https://img.shields.io/github/downloads/nielang5201314-ops/nuaa-butian-classroom/total?style=flat-square&color=10B981&label=Downloads" alt="Downloads" />
  </a>
  <img src="https://img.shields.io/badge/macOS-14%2B%20Apple%20Silicon-111827?style=flat-square&logo=apple&logoColor=white" alt="macOS 14+ Apple Silicon" />
  <img src="https://img.shields.io/badge/Windows-10%2F11%20x64-0078D4?style=flat-square&logo=windows&logoColor=white" alt="Windows 10/11 x64" />
  <img src="https://img.shields.io/badge/App%20Size-~2.6%20MB-F59E0B?style=flat-square" alt="App Size ~2.6 MB" />
  <a href="https://github.com/nielang5201314-ops/nuaa-butian-classroom/stargazers">
    <img src="https://img.shields.io/github/stars/nielang5201314-ops/nuaa-butian-classroom?style=flat-square&color=6366F1" alt="Stars" />
  </a>
</p>

<p>
  <a href="#-下载与安装">立即下载</a> ·
  <a href="#-界面预览">界面预览</a> ·
  <a href="#-为什么选择补天云课堂">为什么选补天</a> ·
  <a href="#-核心特性">核心特性</a> ·
  <a href="#-快捷键">快捷键</a> ·
  <a href="#-常见问题">常见问题</a> ·
  <a href="#-技术栈与从源码构建">从源码构建</a>
</p>

<br />

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/preview-home-dark.png" />
  <source media="(prefers-color-scheme: light)" srcset="docs/preview-home-light.png" />
  <img src="docs/preview-home-dark.png" width="100%" alt="补天云课堂界面预览" />
</picture>

</div>

---

## 📸 界面预览

<table>
  <tr>
    <td align="center" width="50%">
      <img src="docs/preview-home-dark.png" alt="深邃暗夜课程主页" />
      <br />
      <sub>深邃暗夜 · 课程主页与继续观看</sub>
    </td>
    <td align="center" width="50%">
      <img src="docs/preview-home-light.png" alt="极简浅色课程主页" />
      <br />
      <sub>极简浅色 · 自动跟随系统外观</sub>
    </td>
  </tr>
  <tr>
    <td align="center" colspan="2">
      <img src="docs/preview-player-dark.png" width="88%" alt="沉浸式多机位双屏播放器" />
      <br />
      <sub>沉浸式多机位双屏播放器 · 画中画、实时 AI 字幕与课堂笔记（演示模式截图）</sub>
    </td>
  </tr>
</table>

---

## ⚖️ 为什么选择补天云课堂？

| 体验维度 | 官方网页版 | 补天云课堂 |
| :--- | :--- | :--- |
| **客户端形态与体积** | 浏览器标签页，易误关、占用杂乱 | 原生 Swift 壳（**约 2.6 MB**，非 Electron），双击即开 |
| **多机位布局** | 切换繁琐，离开页面即中断 | **画中画 / 自由分屏 / 单屏**无缝切换，返回首页自动悬浮小窗播放 |
| **知识点检索** | 需逐节翻找或回忆课次 | **本地全文索引**（`⌘K` / `Ctrl+K`），直接搜公式名词秒跳时间点 |
| **板书与听感** | 远景板书模糊，课堂录音偏闷 | `Z` 自由框选缩放 + **WebGL2 超分/板书增强** + 柔和人声增强 |
| **课堂笔记** | 需外部工具反复截图粘贴 | `S` 一键截取高清原帧并关联时间点，导出 **Markdown / PDF** |
| **离线复习** | 依赖校园网在线观看 | **批量缓存视频**到本地，支持批量导出 `.srt` / `.txt` 字幕 |
| **外观与快捷键** | 单一浅色界面，键位有限 | 跟随系统 / 深邃暗夜 / 极简浅色 + 完整桌面端快捷键 |

---

## ✨ 核心特性

### 课程主页与知识点搜索
- 16:9 学术几何封面、无广告、按学期切换，支持星标收藏置顶与「继续观看」进度横幅。
- **本地知识点搜索索引**：一键在后台索引全部课程的字幕与总结，首页搜索框或播放页按 `⌘K` / `Ctrl+K` 秒速定位到具体课次和时间点。

### 多机位沉浸播放器
- **三种布局无缝切换**：可拖动画中画、自由拖动竖线的双屏分屏、专注单屏，切换过程不中断播放。
- **全机位与声道自由组合**：开放 PPT / 教师 / 教室机位与音频声道切换，默认优先老师麦克风声道。
- **返回首页不停播**：切回主页查课或整理笔记时，视频自动缩到右下角悬浮小窗继续播放。
- **高能回看进度条**：内置回看热度波形与多档倍速播放，自动记住你的习惯倍速。

### 画面超分与人声增强
- **自由框选缩放（`Z`）**：框选黑板角落或推导公式实时放大，按 `Esc` 或 `Z` 立即还原。
- **WebGL2 画面超分**：提供「清晰超分 / 板书增强」两档锐化增强，让投影文字与板书更清楚。
- **柔和人声增强**：基于音频处理链提升讲课人声清晰度，降低刺耳底噪，久听不累。

### AI 字幕、截图笔记与离线缓存
- **同步 AI 字幕**：画面底部实时显示字幕，右侧支持全文搜索关键词并点击秒跳。
- **一键截图记笔记（`S`）**：截取高清视频原帧并记录时间点，支持导出为 **Markdown（含 `images/` 目录）** 或 **PDF**。
- **AI 总结与课件**：课程有数据时直接查看或保存，无数据时诚实提示。
- **批量离线缓存与导出**：在课次目录中可多选批量下载视频断网观看，或批量导出 `.srt` / `.txt` 字幕。

---

## 📦 下载与安装

前往 [Releases 页面](https://github.com/nielang5201314-ops/nuaa-butian-classroom/releases/latest) 获取最新版本：

| 平台 | 架构 / 形态 | 安装包 | 状态 |
| :--- | :--- | :--- | :--- |
| **macOS 14+** | Apple Silicon (M 系列) | [`补天云课堂-v1.2-Setup-macOS-arm64.dmg`](https://github.com/nielang5201314-ops/nuaa-butian-classroom/releases/download/v1.2/%E8%A1%A5%E5%A4%A9%E4%BA%91%E8%AF%BE%E5%A0%82-v1.2-Setup-macOS-arm64.dmg) | ✅ 推荐（双击后拖入 `Applications`） |
| **Windows 10/11** | x64 安装版 | [`补天云课堂-v1.2-Setup-win64.exe`](https://github.com/nielang5201314-ops/nuaa-butian-classroom/releases/download/v1.2/%E8%A1%A5%E5%A4%A9%E4%BA%91%E8%AF%BE%E5%A0%82-v1.2-Setup-win64.exe) | ✅ 推荐（无需管理员权限） |
| **Windows 10/11** | x64 便携版 | [`补天云课堂-v1.2-Portable-win64.zip`](https://github.com/nielang5201314-ops/nuaa-butian-classroom/releases/download/v1.2/%E8%A1%A5%E5%A4%A9%E4%BA%91%E8%AF%BE%E5%A0%82-v1.2-Portable-win64.zip) | 免安装，解压即用 |
| **Android** | 手机端 | — | 🚧 开发中 |

> [!TIP]
> GitHub 访问不便的同学也可加入 **交流反馈 QQ 群：`1129661057`**，在群文件直接下载安装包并反馈问题。

### macOS 快速上手
1. 下载 `补天云课堂-v1.2-Setup-macOS-arm64.dmg` 并双击打开。
2. 将窗口中的 **`补天云课堂.app`** 拖入旁边的 **`Applications`**（应用程序）文件夹，即可在启动台打开。
3. 点击 **「南航统一身份认证登录」** 完成登录；在校外或想先体验界面，可直接点击 **「先进入演示模式体验界面」**。

> [!TIP]
> 首次打开若 macOS 提示**“无法验证开发者”**，在「访达」中按住 `Control` 键点击 `补天云课堂.app` → 选择「打开」→ 再点「打开」即可。若仍被系统拦截，可在终端执行：
> ```bash
> xattr -cr /Applications/补天云课堂.app
> ```

### Windows 快速上手
1. 下载并运行 **`补天云课堂-v1.2-Setup-win64.exe`**（默认安装到当前用户目录，无需管理员权限）；免安装可解压 **`补天云课堂-v1.2-Portable-win64.zip`** 后直接运行 `补天云课堂.exe`。
2. 首次运行若出现 SmartScreen 提示（因个人开源软件未购买商业签名证书），点击 **「更多信息 → 仍要运行」** 即可。
3. 应用依赖系统自带的 **Microsoft Edge WebView2** 运行时（Win10/Win11 默认已安装）；若极少数精简系统缺失，安装器和软件会自动弹出微软官方下载引导。

---

## ⌨️ 快捷键

| 快捷键 | 功能 |
| :--- | :--- |
| `Space` | 播放 / 暂停 |
| `← / →` | 快退 / 快进 5 秒 |
| `[ / ]` | 降低 / 提高倍速 |
| `S` | 截图保存为带图笔记 |
| `Z` | 自由缩放 / 还原画面 |
| `Esc` | 退出缩放或关闭弹窗 |
| `Tab` | 多机位主副屏互换 |
| `F` | 切换全屏模式 |
| `⌘K` / `Ctrl+K` | 搜索整门课知识点 |
| `⌘,` / `Ctrl+,` | 打开设置 |

---

## 🔒 隐私与数据安全

- **官方统一身份认证**：登录界面直接加载南航官方统一身份认证页面，账号密码仅提交给学校官方认证服务。
- **不存密码、仅留会话**：本应用**不读取、不上传、不保存**你的账号密码，仅在本地保留学校签发的会话 Cookie 用于下次免登。
- **数据完全本地化**：所有偏好设置、知识点索引、笔记截图和离线视频仅保存在你的电脑上：
  - **macOS**：`~/Library/Application Support/FeitianClassroom/`
  - **Windows**：`%APPDATA%\FeitianClassroom\`

---

## ❓ 常见问题

<details>
<summary><b>打开提示「无法验证开发者」或「已损坏」？</b></summary>
<br />
因为这是个人开源编译的应用，未购买苹果开发者付费签名证书。按住 <code>Control</code> 键点击 <code>补天云课堂.app</code> → 选择「打开」即可；如提示已损坏，在终端执行 <code>xattr -cr /Applications/补天云课堂.app</code> 移除隔离属性后重新打开。
</details>

<details>
<summary><b>校外没有连接校园网能看吗？</b></summary>
<br />
需要能够访问南航统一身份认证和飞天云课堂的网络环境（校园网或学校 VPN）。在无校园网环境下，可以使用「演示模式」体验全部界面与交互，或观看提前缓存到本地的离线课程。
</details>

<details>
<summary><b>支持 Intel 芯片 Mac 或 Windows 吗？</b></summary>
<br />
当前 Release v1.2 已同时提供 **Apple Silicon（macOS 14+）`.dmg` 安装包** 与 **Windows 10/11 x64 安装版 `.exe` / 便携版 `.zip`**；Intel Mac 可参照下方构建说明在本地调整编译目标后自行构建。
</details>

<details>
<summary><b>升级或重新安装会丢失笔记与缓存吗？</b></summary>
<br />
不会。替换 <code>补天云课堂.app</code> 不会触碰本地数据目录 <code>FeitianClassroom/</code>，你的登录会话、学习进度、笔记截图和离线视频都会完整保留。
</details>

---

## 🛠️ 技术栈与从源码构建

- **macOS 原生壳**：Swift 5 · Cocoa · WKWebView · AVFoundation
- **前端界面**：TypeScript · Vite · Tailwind CSS · HLS.js · WebGL2
- **Windows 原生壳**：C++17 · Win32 · WebView2 · Media Foundation

<details>
<summary><b>展开查看目录结构与构建命令</b></summary>

```text
.
├── macos/          # macOS 原生 Swift 壳、本地代理服务与离线下载管理
├── windows/        # Windows 原生 C++17 / WebView2 壳与 NSIS 安装脚本
├── web/            # 跨平台共享前端（课程主页、播放器、超分/音频增强、测试）
├── scripts/        # macOS / Windows 构建与图标生成脚本
└── docs/           # README 图标与界面预览图
```

```bash
# 1. 运行前端类型检查与单元测试
cd web && npm install && npm run typecheck && npm test

# 2. 构建 macOS 原生应用（生成 补天云课堂.app）
chmod +x scripts/build_app.sh
./scripts/build_app.sh

# 3. （可选）交叉编译 Windows 安装包与便携版（需 mingw-w64 与 makensis）
chmod +x scripts/build_windows.sh
./scripts/build_windows.sh
```

</details>

---

## 📄 免责声明

本项目为个人开发的**非官方第三方客户端**，与南京航空航天大学及飞天云课堂官方无隶属关系。所有课程视频、字幕及课件版权归学校及授课教师所有，**仅供本人学习复习使用，请勿二次传播或用于商业用途**。

## 📈 Star History

[![Star History Chart](https://api.star-history.com/svg?repos=nielang5201314-ops/nuaa-butian-classroom&type=Date)](https://star-history.com/#nielang5201314-ops/nuaa-butian-classroom&Date)

---

<div align="center">

如果这个小工具帮到了你，欢迎点个 **Star** ⭐、在 [Issues](https://github.com/nielang5201314-ops/nuaa-butian-classroom/issues) 反馈建议与问题，或加入 **交流反馈 QQ 群：`1129661057`**。

</div>
