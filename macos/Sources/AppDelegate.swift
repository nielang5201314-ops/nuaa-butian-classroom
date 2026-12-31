import Cocoa
import WebKit
import UniformTypeIdentifiers

private final class WindowDragRegionView: NSView {
    override func mouseDown(with event: NSEvent) {
        window?.performDrag(with: event)
    }
}

final class AppDelegate: NSObject, NSApplicationDelegate, NSWindowDelegate, WKScriptMessageHandler, WKNavigationDelegate, WKUIDelegate {
    private var mainWindow: NSWindow!
    private var webView: WKWebView!
    private var localServer: LocalServer?
    private var loginWC: LoginWindowController?
    private var serverPort: UInt16 = 0
    private var updateCheckInFlight = false

    func applicationDidFinishLaunching(_ notification: Notification) {
        setupMenus()
        startServerAndLaunchWindow()
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
        return true
    }

    func applicationWillTerminate(_ notification: Notification) {
        localServer?.stop()
    }

    private func startServerAndLaunchWindow() {
        let webRoot: URL
        if let bundled = Bundle.main.resourceURL?.appendingPathComponent("web", isDirectory: true),
           FileManager.default.fileExists(atPath: bundled.appendingPathComponent("index.html").path) {
            webRoot = bundled
        } else {
            webRoot = URL(fileURLWithPath: FileManager.default.currentDirectoryPath)
                .appendingPathComponent("web/dist", isDirectory: true)
        }

        let server = LocalServer(webRoot: webRoot)
        do {
            serverPort = try server.start()
            localServer = server
        } catch {
            let alert = NSAlert()
            alert.messageText = "启动本地服务失败"
            alert.informativeText = error.localizedDescription
            alert.runModal()
            NSApp.terminate(nil)
            return
        }

        // Apply saved theme appearance before window displays
        applySavedAppearance()

        let contentController = WKUserContentController()
        contentController.add(self, name: "native")
        // Inject per-process bearer token only into the main app WebView (never LoginWindow).
        let tokenScriptSource = "Object.defineProperty(window, '__feitianLocalToken', { value: '\(server.authToken)', writable: false, configurable: false });"
        let tokenScript = WKUserScript(source: tokenScriptSource, injectionTime: .atDocumentStart, forMainFrameOnly: true)
        contentController.addUserScript(tokenScript)

        let config = WKWebViewConfiguration()
        config.userContentController = contentController
        config.allowsAirPlayForMediaPlayback = true
        config.mediaTypesRequiringUserActionForPlayback = []

        webView = WKWebView(frame: .zero, configuration: config)
        webView.navigationDelegate = self
        // WKWebView does not present an NSOpenPanel for <input type="file">
        // unless its UI delegate handles the open-panel request.  Subtitle
        // import uses that input, so wire the delegate before loading content.
        webView.uiDelegate = self

        let window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 1440, height: 900),
            styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView],
            backing: .buffered,
            defer: false
        )
        window.title = "补天云课堂"
        window.titleVisibility = .hidden
        window.titlebarAppearsTransparent = true
        window.isMovableByWindowBackground = false
        window.minSize = NSSize(width: 1024, height: 680)
        window.delegate = self
        window.contentView = webView

        // WKWebView does not honor Chromium's -webkit-app-region reliably.
        // Use a native strip for the 26px drag area above the web content.
        let dragRegion = WindowDragRegionView()
        dragRegion.translatesAutoresizingMaskIntoConstraints = false
        webView.addSubview(dragRegion, positioned: .above, relativeTo: nil)
        NSLayoutConstraint.activate([
            dragRegion.leadingAnchor.constraint(equalTo: webView.leadingAnchor),
            dragRegion.trailingAnchor.constraint(equalTo: webView.trailingAnchor),
            dragRegion.topAnchor.constraint(equalTo: webView.topAnchor),
            dragRegion.heightAnchor.constraint(equalToConstant: 26)
        ])

        window.center()
        mainWindow = window
        applyWindowBackground(for: savedThemeMode())
        window.makeKeyAndOrderFront(nil)

        let query = ProcessInfo.processInfo.environment["FEITIAN_START_QUERY"] ?? ""
        let urlStr = query.isEmpty
            ? "http://127.0.0.1:\(serverPort)/"
            : "http://127.0.0.1:\(serverPort)/?\(query)"
        if let url = URL(string: urlStr) {
            webView.load(URLRequest(url: url))
        }

        // Check silently on launch. The app menu also exposes a manual check.
        checkForUpdates(manual: false)
    }

    private func savedThemeMode() -> String {
        let data = StorageManager.shared.readPrefs(sharedOnly: true)
        guard let obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
              let mode = obj["theme"] as? String else {
            return "system"
        }
        return mode
    }

    private func applySavedAppearance() {
        setAppearance(savedThemeMode())
    }

    private func applyWindowBackground(for mode: String) {
        let bg: NSColor
        switch mode {
        case "dark":
            bg = NSColor(srgbRed: 13.0 / 255.0, green: 14.0 / 255.0, blue: 18.0 / 255.0, alpha: 1.0)
        case "light":
            bg = NSColor(srgbRed: 251.0 / 255.0, green: 248.0 / 255.0, blue: 254.0 / 255.0, alpha: 1.0)
        default:
            bg = NSColor.windowBackgroundColor
        }
        mainWindow?.backgroundColor = bg
        webView?.underPageBackgroundColor = bg
    }

    private func setAppearance(_ mode: String) {
        DispatchQueue.main.async {
            switch mode {
            case "dark":
                NSApp.appearance = NSAppearance(named: .darkAqua)
            case "light":
                NSApp.appearance = NSAppearance(named: .aqua)
            default:
                NSApp.appearance = nil
            }
            self.applyWindowBackground(for: mode)
        }
    }

    // MARK: - WKScriptMessageHandler
    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.name == "native",
              let dict = message.body as? [String: Any],
              let type = dict["type"] as? String else {
            return
        }

        switch type {
        case "openLogin":
            openLoginWindow()
        case "logout":
            CookieStore.shared.clearAll()
            let types = WKWebsiteDataStore.allWebsiteDataTypes()
            WKWebsiteDataStore.default().removeData(ofTypes: types, modifiedSince: .distantPast) {}
        case "setAppearance":
            if let mode = dict["mode"] as? String {
                setAppearance(mode)
            }
        case "copyText":
            if let text = dict["text"] as? String {
                let pb = NSPasteboard.general
                pb.clearContents()
                pb.setString(text, forType: .string)
            }
        case "toggleFullscreen":
            mainWindow?.toggleFullScreen(nil)
        case "openExternal":
            if let urlStr = dict["url"] as? String,
               let url = URL(string: urlStr),
               url.scheme?.lowercased() == "https" {
                NSWorkspace.shared.open(url)
            }
        default:
            break
        }
    }

    // MARK: - WKUIDelegate (file input)
    func webView(
        _ webView: WKWebView,
        runOpenPanelWith parameters: WKOpenPanelParameters,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping ([URL]?) -> Void
    ) {
        let panel = NSOpenPanel()
        panel.title = "选择字幕文件"
        panel.message = "请选择带时间戳的 SRT、VTT 或 TXT 字幕文件"
        panel.canChooseFiles = true
        panel.canChooseDirectories = false
        panel.allowsMultipleSelection = parameters.allowsMultipleSelection
        panel.allowedContentTypes = ["srt", "vtt", "txt"].compactMap { UTType(filenameExtension: $0) }

        let finish: (NSApplication.ModalResponse) -> Void = { response in
            completionHandler(response == .OK ? panel.urls : nil)
        }
        if let window = mainWindow {
            panel.beginSheetModal(for: window, completionHandler: finish)
        } else {
            finish(panel.runModal())
        }
    }

    private func openLoginWindow() {
        if let existing = loginWC {
            existing.showWindow(nil)
            existing.window?.makeKeyAndOrderFront(nil)
            return
        }
        let wc = LoginWindowController(
            onSuccess: { [weak self] in
                self?.loginWC = nil
                self?.webView.evaluateJavaScript("window.__feitianAuthUpdated && window.__feitianAuthUpdated();", completionHandler: nil)
            },
            onClose: { [weak self] in
                self?.loginWC = nil
            }
        )
        loginWC = wc
        wc.showWindow(nil)
        wc.window?.makeKeyAndOrderFront(nil)
    }

    // MARK: - Native Menu Bar (so Cmd+C / Cmd+V / Cmd+A work seamlessly)
    private func setupMenus() {
        let mainMenu = NSMenu()

        // App Menu
        let appItem = NSMenuItem()
        let appMenu = NSMenu()
        appMenu.addItem(withTitle: "关于补天云课堂", action: #selector(NSApplication.orderFrontStandardAboutPanel(_:)), keyEquivalent: "")
        appMenu.addItem(withTitle: "检查更新...", action: #selector(menuCheckForUpdates), keyEquivalent: "")
        appMenu.addItem(.separator())
        appMenu.addItem(withTitle: "设置...", action: #selector(menuOpenSettings), keyEquivalent: ",")
        appMenu.addItem(.separator())
        appMenu.addItem(withTitle: "登录统一身份认证...", action: #selector(menuOpenLogin), keyEquivalent: "l")
        appMenu.addItem(.separator())
        appMenu.addItem(withTitle: "隐藏补天云课堂", action: #selector(NSApplication.hide(_:)), keyEquivalent: "h")
        appMenu.addItem(withTitle: "退出补天云课堂", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        appItem.submenu = appMenu
        mainMenu.addItem(appItem)

        // Edit Menu
        let editItem = NSMenuItem()
        let editMenu = NSMenu(title: "编辑")
        editMenu.addItem(withTitle: "撤销", action: Selector(("undo:")), keyEquivalent: "z")
        editMenu.addItem(withTitle: "重做", action: Selector(("redo:")), keyEquivalent: "Z")
        editMenu.addItem(.separator())
        editMenu.addItem(withTitle: "剪切", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        editMenu.addItem(withTitle: "拷贝", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        editMenu.addItem(withTitle: "粘贴", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        editMenu.addItem(withTitle: "全选", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
        editItem.submenu = editMenu
        mainMenu.addItem(editItem)

        // View Menu
        let viewItem = NSMenuItem()
        let viewMenu = NSMenu(title: "显示")
        viewMenu.addItem(withTitle: "重新加载", action: #selector(menuReload), keyEquivalent: "r")
        viewMenu.addItem(.separator())
        viewMenu.addItem(withTitle: "外观：跟随系统", action: #selector(menuThemeSystem), keyEquivalent: "")
        viewMenu.addItem(withTitle: "外观：深邃暗夜", action: #selector(menuThemeDark), keyEquivalent: "")
        viewMenu.addItem(withTitle: "外观：极简浅色", action: #selector(menuThemeLight), keyEquivalent: "")
        viewMenu.addItem(.separator())
        viewMenu.addItem(withTitle: "切换全屏", action: #selector(menuToggleFullscreen), keyEquivalent: "f")
        viewItem.submenu = viewMenu
        mainMenu.addItem(viewItem)

        // Window Menu
        let winItem = NSMenuItem()
        let winMenu = NSMenu(title: "窗口")
        winMenu.addItem(withTitle: "最小化", action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m")
        winMenu.addItem(withTitle: "缩放", action: #selector(NSWindow.performZoom(_:)), keyEquivalent: "")
        winItem.submenu = winMenu
        mainMenu.addItem(winItem)

        NSApp.mainMenu = mainMenu
        NSApp.windowsMenu = winMenu
    }

    @objc private func menuOpenSettings() {
        webView.evaluateJavaScript("window.__feitianNativeEvent && window.__feitianNativeEvent({type:'openSettings'});", completionHandler: nil)
    }
    @objc private func menuCheckForUpdates() { checkForUpdates(manual: true) }
    @objc private func menuOpenLogin() { openLoginWindow() }
    @objc private func menuReload() {
        webView.evaluateJavaScript("window.__feitianNativeEvent && window.__feitianNativeEvent({type:'reload'});", completionHandler: nil)
    }
    @objc private func menuThemeSystem() { sendThemeEvent("system") }
    @objc private func menuThemeDark() { sendThemeEvent("dark") }
    @objc private func menuThemeLight() { sendThemeEvent("light") }
    @objc private func menuToggleFullscreen() { mainWindow?.toggleFullScreen(nil) }

    private func sendThemeEvent(_ mode: String) {
        setAppearance(mode)
        webView.evaluateJavaScript("window.__feitianNativeEvent && window.__feitianNativeEvent({type:'setTheme',payload:'\(mode)'});", completionHandler: nil)
    }

    private func checkForUpdates(manual: Bool) {
        guard !updateCheckInFlight else { return }
        updateCheckInFlight = true
        let currentVersion = (Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String) ?? "1.3.0"
        FeitianUpdateManager.shared.check(currentVersion: currentVersion) { [weak self] result in
            DispatchQueue.main.async {
                guard let self else { return }
                self.updateCheckInFlight = false
                switch result {
                case .success(let info):
                    guard let info else {
                        if manual {
                            self.showUpdateAlert(title: "已是最新版本", message: "当前版本 \(currentVersion) 已经是最新版本。", buttons: ["确定"])
                        }
                        return
                    }
                    self.offerUpdate(info)
                case .failure(let error):
                    if manual {
                        self.showUpdateAlert(title: "检查更新失败", message: error.localizedDescription, buttons: ["确定"])
                    }
                }
            }
        }
    }

    private func offerUpdate(_ info: FeitianUpdateInfo) {
        let alert = NSAlert()
        alert.messageText = "发现新版本 \(info.version)"
        alert.informativeText = info.releaseNotes.isEmpty ? "现在下载更新包并打开安装程序。" : info.releaseNotes + "\n\n现在下载更新包并打开安装程序。"
        alert.alertStyle = .informational
        alert.addButton(withTitle: "下载并安装")
        alert.addButton(withTitle: "稍后")
        guard alert.runModal() == .alertFirstButtonReturn else { return }

        FeitianUpdateManager.shared.downloadAndOpen(info) { result in
            DispatchQueue.main.async {
                switch result {
                case .success:
                    self.showUpdateAlert(title: "更新包已下载", message: "安装包已经打开，请按安装程序提示完成更新。", buttons: ["确定"])
                case .failure(let error):
                    self.showUpdateAlert(title: "下载更新失败", message: error.localizedDescription, buttons: ["确定"])
                }
            }
        }
    }

    private func showUpdateAlert(title: String, message: String, buttons: [String]) {
        let alert = NSAlert()
        alert.messageText = title
        alert.informativeText = message
        alert.alertStyle = .informational
        for button in buttons { alert.addButton(withTitle: button) }
        alert.runModal()
    }

    // MARK: - NSWindowDelegate (Fullscreen Sync)
    func windowWillEnterFullScreen(_ notification: Notification) { sendFullscreenEvent(true) }
    func windowDidEnterFullScreen(_ notification: Notification) { sendFullscreenEvent(true) }
    func windowWillExitFullScreen(_ notification: Notification) { sendFullscreenEvent(false) }
    func windowDidExitFullScreen(_ notification: Notification) { sendFullscreenEvent(false) }

    private func sendFullscreenEvent(_ isFs: Bool) {
        webView?.evaluateJavaScript(
            "window.__feitianNativeEvent && window.__feitianNativeEvent({type:'fullscreenChange',payload:\(isFs ? "true" : "false")});",
            completionHandler: nil
        )
    }
}
