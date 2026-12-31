# Gitee 桌面端更新

当前 1.2 版本已经接入 macOS 和 Windows 桌面端的 Gitee 更新检查。

## 首次配置

1. 在 Gitee 创建一个公开仓库。
2. 将 `update.json.example` 复制成仓库中的 `update.json`。
3. 将 `YOUR_OWNER` 和 `YOUR_REPOSITORY` 改成你的 Gitee 用户名和仓库名。
4. 每次发布时，在 Gitee Release 中上传 Windows 安装包和 macOS DMG。
5. 更新 `update.json` 中的版本号、Release 下载地址和 SHA-256。

客户端默认读取下面的地址：

```text
https://gitee.com/YOUR_OWNER/YOUR_REPOSITORY/raw/main/update.json
```

正式构建时可以通过环境变量覆盖 macOS 和 Windows 清单地址：

```bash
FEITIAN_UPDATE_MANIFEST_URL="https://gitee.com/你的用户名/你的仓库/raw/main/update.json" \
  ./scripts/build_app.sh
```

Windows 构建脚本会把同名环境变量编译进程序。

## 更新行为

- 软件启动后在后台检查清单，不阻塞主窗口。
- 发现更高版本时提示用户。
- macOS 下载 DMG 到“下载”目录并打开。
- Windows 下载 NSIS 安装包到应用数据目录的 `updates` 文件夹，校验 SHA-256 后打开安装程序。
- 用户选择稍后时不会安装更新。
- 没有配置真实 Gitee 地址时不会发起网络请求。

## 安全要求

上传安装包后先计算 SHA-256，再填写到清单中。Windows 安装包和 macOS 应用还应使用平台代码签名。SHA-256 用于校验下载内容，代码签名用于确认发布者身份。

发布新版本时，建议先上传安装包，再修改 `update.json`，最后在一台旧版本客户端上验证更新流程。
