import AVFoundation
import Cocoa
import UniformTypeIdentifiers
import WebKit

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
    private var dragRegionView: WindowDragRegionView?
    private var serverPort: UInt16 = 0
    private var updateCheckInFlight = false
    private var latestUpdateInfo: FeitianUpdateInfo?
    private var floatingPipController: FloatingPipPanelController?

    func applicationDidFinishLaunching(_ notification: Notification) {
        setupMenus()
        startServerAndLaunchWindow()
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
        return true
    }

    func applicationWillTerminate(_ notification: Notification) {
        floatingPipController?.closeSilently()
        webView?.configuration.userContentController.removeScriptMessageHandler(forName: "native")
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
        window.isReleasedWhenClosed = false
        window.delegate = self
        window.contentView = webView

        // WKWebView does not honor Chromium's -webkit-app-region reliably.
        // Use a native strip for the 26px drag area above the web content.
        let dragRegion = WindowDragRegionView()
        dragRegionView = dragRegion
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

        // Check silently on launch when enabled in settings. The app menu & Settings UI also expose manual check.
        if savedAutoCheckUpdate() {
            checkForUpdates(manual: false, fromWebUI: false)
        }
    }

    private func savedAutoCheckUpdate() -> Bool {
        let data = StorageManager.shared.readPrefs(sharedOnly: true)
        guard let obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
              let enabled = obj["autoCheckUpdate"] as? Bool else {
            return true
        }
        return enabled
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
        case "checkUpdate":
            checkForUpdates(manual: true, fromWebUI: true)
        case "downloadUpdate":
            startUpdateDownloadFromWebUI()
        case "openFloatingPip":
            if let urlStr = dict["url"] as? String, let url = URL(string: urlStr) {
                let audioUrlStr = dict["audioUrl"] as? String
                let audioUrl = audioUrlStr.flatMap { URL(string: $0) }
                let timeSec = (dict["timeSec"] as? Double) ?? 0
                let durationSec = (dict["durationSec"] as? Double) ?? 0
                let rate = Float((dict["playbackRate"] as? Double) ?? 1.0)
                let title = (dict["title"] as? String) ?? "补天云课堂"
                let playing = (dict["playing"] as? Bool) ?? true
                let poster = dict["poster"] as? String
                openFloatingPip(url: url, audioUrl: audioUrl, timeSec: timeSec, durationSec: durationSec, rate: rate, title: title, playing: playing, poster: poster)
            }
        case "closeFloatingPip":
            if (dict["syncBack"] as? Bool) == true {
                floatingPipController?.finishAndClose(expand: true)
            } else {
                floatingPipController?.closeSilently()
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
        let allowed = (mode == "dark" || mode == "light") ? mode : "system"
        webView?.evaluateJavaScript("window.__feitianNativeEvent && window.__feitianNativeEvent({type:'setTheme',payload:'\(allowed)'});", completionHandler: nil)
    }

    private func appVersionString() -> String {
        return (Bundle.main.object(forInfoDictionaryKey: "FeitianAppVersion") as? String)
            ?? (Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String)
            ?? "1.3.0-dev"
    }

    private func sendUpdateStateEvent(
        status: String,
        currentVersion: String,
        latestVersion: String? = nil,
        releaseNotes: String? = nil,
        message: String? = nil
    ) {
        var payload: [String: Any] = [
            "status": status,
            "currentVersion": currentVersion,
        ]
        if let latestVersion, !latestVersion.isEmpty { payload["latestVersion"] = latestVersion }
        if let releaseNotes, !releaseNotes.isEmpty { payload["releaseNotes"] = releaseNotes }
        if let message, !message.isEmpty { payload["message"] = message }
        let wrapper: [String: Any] = ["type": "updateState", "payload": payload]
        guard let data = try? JSONSerialization.data(withJSONObject: wrapper),
              let json = String(data: data, encoding: .utf8) else { return }
        DispatchQueue.main.async {
            self.webView?.evaluateJavaScript(
                "window.__feitianNativeEvent && window.__feitianNativeEvent(\(json));",
                completionHandler: nil
            )
        }
    }

    private func checkForUpdates(manual: Bool, fromWebUI: Bool = false) {
        let currentVersion = appVersionString()
        guard !updateCheckInFlight else {
            sendUpdateStateEvent(status: "checking", currentVersion: currentVersion)
            return
        }
        updateCheckInFlight = true
        sendUpdateStateEvent(status: "checking", currentVersion: currentVersion)
        FeitianUpdateManager.shared.check(currentVersion: currentVersion) { [weak self] result in
            DispatchQueue.main.async {
                guard let self else { return }
                self.updateCheckInFlight = false
                switch result {
                case .success(let info):
                    guard let info else {
                        self.latestUpdateInfo = nil
                        self.sendUpdateStateEvent(status: "up_to_date", currentVersion: currentVersion)
                        if manual && !fromWebUI {
                            self.showUpdateAlert(title: "已是最新版本", message: "当前版本 \(currentVersion) 已经是最新版本。", buttons: ["确定"])
                        }
                        return
                    }
                    self.latestUpdateInfo = info
                    self.sendUpdateStateEvent(
                        status: "available",
                        currentVersion: currentVersion,
                        latestVersion: info.version,
                        releaseNotes: info.releaseNotes
                    )
                    if !fromWebUI {
                        self.offerUpdate(info)
                    }
                case .failure(let error):
                    self.sendUpdateStateEvent(
                        status: "error",
                        currentVersion: currentVersion,
                        message: error.localizedDescription
                    )
                    if manual && !fromWebUI {
                        self.showUpdateAlert(title: "检查更新失败", message: error.localizedDescription, buttons: ["确定"])
                    }
                }
            }
        }
    }

    private func startUpdateDownloadFromWebUI() {
        let currentVersion = appVersionString()
        guard let info = latestUpdateInfo else {
            sendUpdateStateEvent(status: "error", currentVersion: currentVersion, message: "请先检查更新")
            return
        }
        sendUpdateStateEvent(status: "downloading", currentVersion: currentVersion, latestVersion: info.version)
        FeitianUpdateManager.shared.downloadAndOpen(info) { [weak self] result in
            DispatchQueue.main.async {
                guard let self else { return }
                switch result {
                case .success:
                    self.sendUpdateStateEvent(
                        status: "downloaded",
                        currentVersion: currentVersion,
                        latestVersion: info.version
                    )
                case .failure(let error):
                    self.sendUpdateStateEvent(
                        status: "error",
                        currentVersion: currentVersion,
                        latestVersion: info.version,
                        message: error.localizedDescription
                    )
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
    func windowWillEnterFullScreen(_ notification: Notification) {
        dragRegionView?.isHidden = true
        sendFullscreenEvent(true)
    }
    func windowDidEnterFullScreen(_ notification: Notification) {
        dragRegionView?.isHidden = true
        sendFullscreenEvent(true)
    }
    func windowWillExitFullScreen(_ notification: Notification) {
        dragRegionView?.isHidden = false
        sendFullscreenEvent(false)
    }
    func windowDidExitFullScreen(_ notification: Notification) {
        dragRegionView?.isHidden = false
        sendFullscreenEvent(false)
    }

    private func openFloatingPip(url: URL, audioUrl: URL?, timeSec: Double, durationSec: Double, rate: Float, title: String, playing: Bool, poster: String?) {
        guard let token = localServer?.authToken else { return }
        if floatingPipController == nil {
            floatingPipController = FloatingPipPanelController { [weak self] closedTime, wasPlaying, shouldExpand in
                guard let self else { return }
                if shouldExpand {
                    NSApp.activate()
                    self.mainWindow?.makeKeyAndOrderFront(nil)
                }
                let payload: [String: Any] = [
                    "timeSec": closedTime,
                    "playing": wasPlaying,
                    "expand": shouldExpand,
                ]
                let wrapper: [String: Any] = ["type": "floatingPipClosed", "payload": payload]
                guard let data = try? JSONSerialization.data(withJSONObject: wrapper),
                      let json = String(data: data, encoding: .utf8) else { return }
                DispatchQueue.main.async {
                    self.webView?.evaluateJavaScript(
                        "window.__feitianNativeEvent && window.__feitianNativeEvent(\(json));",
                        completionHandler: nil
                    )
                }
            }
        }
        floatingPipController?.present(
            url: url,
            audioUrl: audioUrl,
            authToken: token,
            serverPort: serverPort,
            timeSec: timeSec,
            durationSec: durationSec,
            rate: rate,
            title: title,
            playing: playing,
            poster: poster,
            anchorWindow: mainWindow
        )
    }

    private func sendFullscreenEvent(_ isFs: Bool) {
        webView?.evaluateJavaScript(
            "window.__feitianNativeEvent && window.__feitianNativeEvent({type:'fullscreenChange',payload:\(isFs ? "true" : "false")});",
            completionHandler: nil
        )
    }
}

/// Always-on-top cross-window floating Picture-in-Picture panel for macOS.
/// Uses a GPU-composited passthrough WKWebView (the exact same WebKit HTML5 engine that plays
/// NUAA videos in the main window) beneath a native Cocoa Liquid Glass hover HUD.
private final class FloatingPipPanelController: NSObject, WKScriptMessageHandler, WKNavigationDelegate {
    private let onClosed: (Double, Bool, Bool) -> Void
    private var panel: NSPanel?
    private var pipWebView: PipPassthroughWebView?
    private var allowedOriginPort: UInt16 = 0
    private var posterView: PipPosterImageView?
    private var loadingView: PipLoadingOverlayView?
    private var firstFrameRevealed = false
    private var playPauseBtn: NSButton?
    private var elapsedLabel: NSTextField?
    private var remainingLabel: NSTextField?
    private var scrubber: PipScrubberTrackView?
    private var overlayView: NSView?
    private var desiredRate: Float = 1.0
    private var totalDurationSec: Double = 0
    private var lastKnownTimeSec: Double = 0
    private var isPlaying = false
    private var isScrubbing = false

    init(onClosed: @escaping (Double, Bool, Bool) -> Void) {
        self.onClosed = onClosed
        super.init()
    }

    deinit {
        closeSilently()
    }

    private func isAllowedLocalMediaURL(_ url: URL, serverPort: UInt16) -> Bool {
        guard url.scheme?.lowercased() == "http",
              url.host?.lowercased() == "127.0.0.1",
              url.port == Int(serverPort) else {
            return false
        }
        let path = url.path
        return path == "/media" || path == "/media.mp4" || path == "/media.m3u8" || path.hasPrefix("/local/offline-video/")
    }

    private func authorizedURLString(_ url: URL, token: String, serverPort: UInt16) -> String? {
        if isAllowedLocalMediaURL(url, serverPort: serverPort),
           var comps = URLComponents(url: url, resolvingAgainstBaseURL: false) {
            var items = comps.queryItems ?? []
            if !items.contains(where: { $0.name == "token" }) {
                items.append(URLQueryItem(name: "token", value: token))
                comps.queryItems = items
            }
            return comps.url?.absoluteString
        }
        if StorageManager.isAllowedNuaaURL(url) {
            return url.absoluteString
        }
        return nil
    }

    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let url = navigationAction.request.url else {
            decisionHandler(.cancel)
            return
        }
        if url.absoluteString == "about:blank" {
            decisionHandler(.allow)
            return
        }
        if url.scheme?.lowercased() == "http",
           url.host?.lowercased() == "127.0.0.1",
           url.port == Int(allowedOriginPort) {
            decisionHandler(.allow)
            return
        }
        decisionHandler(.cancel)
    }

    private func jsonQuoted(_ value: String) -> String {
        guard let data = try? JSONSerialization.data(withJSONObject: [value]),
              let raw = String(data: data, encoding: .utf8),
              raw.count >= 2 else {
            return "\"\""
        }
        return String(raw.dropFirst().dropLast())
    }

    private func buildPlayerHTML(videoURL: String, audioURL: String?, startTime: Double, rate: Float, playing: Bool) -> String {
        let vLiteral = jsonQuoted(videoURL)
        let aLiteral = audioURL.map { jsonQuoted($0) } ?? "null"
        let safeStart = startTime.isFinite && startTime >= 0 ? startTime : 0
        let safeRate = rate.isFinite && rate > 0 ? rate : 1.0
        let playFlag = playing ? "true" : "false"
        return """
        <!doctype html>
        <html>
        <head>
        <meta charset="utf-8" />
        <style>
          html, body {
            margin: 0;
            padding: 0;
            width: 100%;
            height: 100%;
            overflow: hidden;
            background: #000;
          }
          #v {
            width: 100vw;
            height: 100vh;
            display: block;
            object-fit: contain;
            background: #000;
          }
          #a { display: none; }
        </style>
        </head>
        <body>
        <video id="v" playsinline preload="auto"></video>
        <video id="a" playsinline preload="auto"></video>
        <script>
          (function () {
            const v = document.getElementById('v');
            const a = document.getElementById('a');
            const videoUrl = \(vLiteral);
            const audioUrl = \(aLiteral);
            const hasSubAudio = Boolean(audioUrl && audioUrl !== videoUrl);
            const startTime = \(safeStart);
            const desiredRate = \(safeRate);
            let wantPlay = \(playFlag);
            let sentFirstFrame = false;

            function post(obj) {
              try {
                window.webkit.messageHandlers.pip.postMessage(obj);
              } catch (_) {}
            }

            function emitFirstFrame() {
              if (sentFirstFrame) return;
              sentFirstFrame = true;
              post({ type: 'firstFrame' });
            }

            function emitState() {
              const t = Number.isFinite(v.currentTime) ? v.currentTime : 0;
              const d = Number.isFinite(v.duration) && v.duration > 0 ? v.duration : 0;
              post({ type: 'state', currentTime: t, duration: d, playing: !v.paused && !v.ended });
            }

            function syncAudio(forceSeek) {
              if (!hasSubAudio) return;
              const t = Number.isFinite(v.currentTime) ? v.currentTime : 0;
              if (forceSeek || Math.abs((a.currentTime || 0) - t) > 0.3) {
                try { a.currentTime = t; } catch (_) {}
              }
              if (Math.abs((a.playbackRate || 1) - desiredRate) > 0.01) a.playbackRate = desiredRate;
              if (!v.paused && a.paused) a.play().catch(() => {});
              if (v.paused && !a.paused) a.pause();
            }

            function applyStartAndPlay() {
              v.playbackRate = desiredRate;
              if (startTime > 0 && Math.abs((v.currentTime || 0) - startTime) > 0.35) {
                try { v.currentTime = startTime; } catch (_) {}
              }
              if (hasSubAudio) {
                a.playbackRate = desiredRate;
                if (startTime > 0) {
                  try { a.currentTime = startTime; } catch (_) {}
                }
              }
              if (wantPlay) {
                v.play().catch((err) => {
                  post({ type: 'error', message: String(err && err.message || err || 'play failed') });
                });
                if (hasSubAudio) a.play().catch(() => {});
              }
              emitState();
            }

            if (hasSubAudio) {
              v.muted = true;
              a.src = audioUrl;
            }
            v.src = videoUrl;

            v.addEventListener('loadedmetadata', applyStartAndPlay, { once: true });
            if (v.readyState >= 1) applyStartAndPlay();
            v.addEventListener('loadeddata', () => { if (!wantPlay && v.readyState >= 2) emitFirstFrame(); });
            v.addEventListener('canplay', () => {
              if (wantPlay && v.paused) {
                v.play().catch((err) => {
                  post({ type: 'error', message: String(err && err.message || err || 'play failed') });
                });
                if (hasSubAudio) a.play().catch(() => {});
              }
              if (v.readyState >= 2) emitFirstFrame();
            });
            v.addEventListener('playing', () => { if (v.readyState >= 2) emitFirstFrame(); });
            v.addEventListener('timeupdate', () => { if (v.readyState >= 2) emitFirstFrame(); });
            v.addEventListener('play', () => { syncAudio(false); emitState(); });
            v.addEventListener('pause', () => { syncAudio(false); emitState(); });
            v.addEventListener('seeked', () => { syncAudio(true); if (!wantPlay && v.readyState >= 2) emitFirstFrame(); emitState(); });
            v.addEventListener('ended', () => { wantPlay = false; if (hasSubAudio) a.pause(); emitState(); });
            v.addEventListener('error', () => {
              const code = v.error ? v.error.code : 'unknown';
              post({ type: 'error', message: 'video error code=' + code });
            });
            setTimeout(() => {
              if (v.readyState >= 2) emitFirstFrame();
            }, 1500);

            window.__pipSetPlaying = function (flag) {
              wantPlay = Boolean(flag);
              if (wantPlay) {
                v.playbackRate = desiredRate;
                v.play().catch((err) => {
                  post({ type: 'error', message: String(err && err.message || err || 'play failed') });
                });
                if (hasSubAudio) {
                  a.playbackRate = desiredRate;
                  syncAudio(true);
                }
              } else {
                v.pause();
                if (hasSubAudio) a.pause();
              }
              emitState();
            };

            window.__pipSeek = function (sec) {
              const dur = Number.isFinite(v.duration) && v.duration > 0 ? v.duration : 0;
              const target = dur > 0 ? Math.max(0, Math.min(dur, sec)) : Math.max(0, sec);
              try { v.currentTime = target; } catch (_) {}
              if (hasSubAudio) {
                try { a.currentTime = target; } catch (_) {}
              }
              emitState();
            };

            window.__pipSeekBy = function (delta) {
              window.__pipSeek((Number.isFinite(v.currentTime) ? v.currentTime : 0) + delta);
            };

            setInterval(() => {
              if (!v.paused) {
                syncAudio(false);
                emitState();
              }
            }, 250);
          })();
        </script>
        </body>
        </html>
        """
    }

    private func revealVideoFromPoster() {
        guard !firstFrameRevealed else { return }
        let pv = posterView
        let lv = loadingView
        guard pv != nil || lv != nil else {
            firstFrameRevealed = true
            return
        }
        firstFrameRevealed = true
        NSAnimationContext.runAnimationGroup({ ctx in
            ctx.duration = 0.14
            pv?.animator().alphaValue = 0.0
            lv?.animator().alphaValue = 0.0
        }, completionHandler: { [weak self] in
            if let pv, self?.posterView === pv {
                pv.isHidden = true
            }
            if let lv, self?.loadingView === lv {
                lv.stopSpinner()
                lv.isHidden = true
            }
        })
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard let dict = message.body as? [String: Any],
              let type = dict["type"] as? String else { return }
        if type == "firstFrame" {
            revealVideoFromPoster()
            return
        }
        if type == "error" {
            let msg = (dict["message"] as? String) ?? "unknown pip webview error"
            StorageManager.shared.appendDiagnosticLog(
                level: "ERROR",
                category: "pip",
                message: "Floating PiP webview error: \(msg)"
            )
            if !firstFrameRevealed {
                loadingView?.showError("画面加载失败，请返回重试")
            }
            return
        }
        guard type == "state" else { return }
        let cur = (dict["currentTime"] as? Double) ?? lastKnownTimeSec
        let dur = (dict["duration"] as? Double) ?? 0
        let playing = (dict["playing"] as? Bool) ?? isPlaying
        if cur.isFinite && cur >= 0 { lastKnownTimeSec = cur }
        if dur.isFinite && dur > 0 { totalDurationSec = dur }
        if isPlaying != playing {
            isPlaying = playing
            playPauseBtn?.image = symbolImage(isPlaying ? "pause.fill" : "play.fill", pointSize: 22, weight: .bold)
            playPauseBtn?.toolTip = isPlaying ? "暂停" : "播放"
        }
        if !isScrubbing {
            elapsedLabel?.stringValue = formatTime(lastKnownTimeSec)
            if totalDurationSec > 0 {
                let ratio = max(0, min(1, lastKnownTimeSec / totalDurationSec))
                scrubber?.progress = CGFloat(ratio)
                remainingLabel?.stringValue = "-\(formatTime(max(0, totalDurationSec - lastKnownTimeSec)))"
            }
        }
    }

    private func formatTime(_ seconds: Double) -> String {
        guard seconds.isFinite && seconds >= 0 else { return "0:00" }
        let total = Int(seconds.rounded(.down))
        let h = total / 3600
        let m = (total % 3600) / 60
        let s = total % 60
        if h > 0 {
            return String(format: "%d:%02d:%02d", h, m, s)
        }
        return String(format: "%d:%02d", m, s)
    }

    private func symbolImage(_ name: String, fallback: String? = nil, pointSize: CGFloat, weight: NSFont.Weight = .semibold) -> NSImage? {
        let cfg = NSImage.SymbolConfiguration(pointSize: pointSize, weight: weight)
        if let img = NSImage(systemSymbolName: name, accessibilityDescription: nil)?.withSymbolConfiguration(cfg) {
            return img
        }
        if let fb = fallback {
            return NSImage(systemSymbolName: fb, accessibilityDescription: nil)?.withSymbolConfiguration(cfg)
        }
        return nil
    }

    private func makeGlassCircleButton(
        diameter: CGFloat,
        symbol: String,
        fallbackSymbol: String? = nil,
        pointSize: CGFloat,
        weight: NSFont.Weight = .semibold,
        tooltip: String,
        target: AnyObject,
        action: Selector
    ) -> (container: NSVisualEffectView, button: NSButton) {
        let glass = NSVisualEffectView()
        glass.translatesAutoresizingMaskIntoConstraints = false
        glass.material = .hudWindow
        glass.blendingMode = .withinWindow
        glass.state = .active
        glass.wantsLayer = true
        glass.layer?.cornerRadius = diameter / 2
        glass.layer?.masksToBounds = true
        glass.layer?.borderWidth = 1
        glass.layer?.borderColor = NSColor.white.withAlphaComponent(0.34).cgColor

        let btn = NSButton()
        btn.translatesAutoresizingMaskIntoConstraints = false
        btn.isBordered = false
        btn.bezelStyle = .regularSquare
        btn.image = symbolImage(symbol, fallback: fallbackSymbol, pointSize: pointSize, weight: weight)
        btn.imagePosition = .imageOnly
        btn.contentTintColor = .white
        btn.toolTip = tooltip
        btn.target = target
        btn.action = action
        glass.addSubview(btn)

        NSLayoutConstraint.activate([
            glass.widthAnchor.constraint(equalToConstant: diameter),
            glass.heightAnchor.constraint(equalToConstant: diameter),
            btn.leadingAnchor.constraint(equalTo: glass.leadingAnchor),
            btn.trailingAnchor.constraint(equalTo: glass.trailingAnchor),
            btn.topAnchor.constraint(equalTo: glass.topAnchor),
            btn.bottomAnchor.constraint(equalTo: glass.bottomAnchor),
        ])
        return (glass, btn)
    }

    private func decodePosterImage(_ dataURL: String?) -> NSImage? {
        guard let dataURL, let comma = dataURL.firstIndex(of: ",") else { return nil }
        let base64 = String(dataURL[dataURL.index(after: comma)...])
        guard let data = Data(base64Encoded: base64, options: .ignoreUnknownCharacters) else { return nil }
        return NSImage(data: data)
    }

    func present(
        url: URL,
        audioUrl: URL?,
        authToken: String,
        serverPort: UInt16,
        timeSec: Double,
        durationSec: Double,
        rate: Float,
        title: String,
        playing: Bool,
        poster: String?,
        anchorWindow: NSWindow?
    ) {
        closeSilently()
        desiredRate = max(0.25, rate)
        totalDurationSec = max(0, durationSec)
        lastKnownTimeSec = max(0, timeSec)
        isPlaying = playing
        isScrubbing = false
        firstFrameRevealed = false

        // Always open anchored to the bottom-right corner of the app's main window.
        let visibleScreen = (anchorWindow?.screen ?? NSScreen.main)?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1280, height: 800)
        let anchorFrame = anchorWindow?.frame ?? visibleScreen
        let defaultSize = NSSize(width: 400, height: 225)
        let inset: CGFloat = 20
        let rawX = anchorFrame.maxX - defaultSize.width - inset
        let rawY = anchorFrame.minY + inset
        let clampedX = max(visibleScreen.minX + 12, min(visibleScreen.maxX - defaultSize.width - 12, rawX))
        let clampedY = max(visibleScreen.minY + 12, min(visibleScreen.maxY - defaultSize.height - 12, rawY))
        let rect = NSRect(origin: NSPoint(x: clampedX, y: clampedY), size: defaultSize)

        let p = NSPanel(
            contentRect: rect,
            styleMask: [.borderless, .resizable, .nonactivatingPanel],
            backing: .buffered,
            defer: false
        )
        p.level = .floating
        p.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
        p.isOpaque = false
        p.backgroundColor = .clear
        p.hasShadow = true
        p.minSize = NSSize(width: 280, height: 158)
        p.maxSize = NSSize(width: 640, height: 360)
        p.aspectRatio = NSSize(width: 16, height: 9)

        let root = PipHoverContainerView(frame: NSRect(origin: .zero, size: rect.size))
        root.wantsLayer = true
        root.layer?.backgroundColor = NSColor.black.cgColor
        root.layer?.cornerRadius = 18
        root.layer?.masksToBounds = true
        root.layer?.borderWidth = 1
        root.layer?.borderColor = NSColor.white.withAlphaComponent(0.22).cgColor
        root.autoresizingMask = [.width, .height]

        // Dedicated video stage wrapper scaled via GPU CATransform3D during live resize
        // so WKWebView does not lag behind with side black bars.
        let videoStageView = NSView(frame: root.bounds)
        videoStageView.wantsLayer = true
        videoStageView.autoresizingMask = [.width, .height]
        root.addSubview(videoStageView)
        root.videoStageView = videoStageView

        let contentController = WKUserContentController()
        contentController.add(self, name: "pip")
        let config = WKWebViewConfiguration()
        config.userContentController = contentController
        config.allowsAirPlayForMediaPlayback = true
        config.mediaTypesRequiringUserActionForPlayback = []

        let webView = PipPassthroughWebView(frame: videoStageView.bounds, configuration: config)
        webView.autoresizingMask = [.width, .height]
        webView.setValue(false, forKey: "drawsBackground")
        videoStageView.addSubview(webView)

        guard let videoURLStr = authorizedURLString(url, token: authToken, serverPort: serverPort) else {
            StorageManager.shared.appendDiagnosticLog(level: "WARN", category: "pip", message: "Rejected untrusted PiP URL")
            return
        }
        let audioURLStr = audioUrl.flatMap { $0 != url ? authorizedURLString($0, token: authToken, serverPort: serverPort) : nil }
        allowedOriginPort = serverPort
        webView.navigationDelegate = self
        let html = buildPlayerHTML(videoURL: videoURLStr, audioURL: audioURLStr, startTime: timeSec, rate: desiredRate, playing: playing)
        let baseURL = URL(string: "http://127.0.0.1:\(serverPort)/")
        webView.loadHTMLString(html, baseURL: baseURL)

        // Instant captured-frame poster layer (or loading indicator when opened before initial load finishes)
        var pv: PipPosterImageView?
        var lv: PipLoadingOverlayView?
        if let posterImg = decodePosterImage(poster) {
            let imgView = PipPosterImageView(frame: videoStageView.bounds)
            imgView.image = posterImg
            imgView.imageScaling = .scaleProportionallyUpOrDown
            imgView.wantsLayer = true
            imgView.layer?.backgroundColor = NSColor.black.cgColor
            imgView.autoresizingMask = [.width, .height]
            videoStageView.addSubview(imgView)
            pv = imgView
        } else {
            let loader = PipLoadingOverlayView(frame: videoStageView.bounds)
            loader.autoresizingMask = [.width, .height]
            videoStageView.addSubview(loader)
            lv = loader
        }

        // Hover-only Liquid Glass HUD overlay (passthrough everywhere except explicit buttons & scrubber)
        let overlay = PipPassthroughHudView(frame: root.bounds)
        overlay.translatesAutoresizingMaskIntoConstraints = false
        overlay.wantsLayer = true
        overlay.layer?.backgroundColor = NSColor.black.withAlphaComponent(0.20).cgColor
        overlay.alphaValue = 0.0
        root.addSubview(overlay)

        let grips = PipCornerGripsView(frame: root.bounds)
        grips.translatesAutoresizingMaskIntoConstraints = false
        overlay.addSubview(grips)
        NSLayoutConstraint.activate([
            grips.leadingAnchor.constraint(equalTo: overlay.leadingAnchor),
            grips.trailingAnchor.constraint(equalTo: overlay.trailingAnchor),
            grips.topAnchor.constraint(equalTo: overlay.topAnchor),
            grips.bottomAnchor.constraint(equalTo: overlay.bottomAnchor),
        ])

        NSLayoutConstraint.activate([
            overlay.leadingAnchor.constraint(equalTo: root.leadingAnchor),
            overlay.trailingAnchor.constraint(equalTo: root.trailingAnchor),
            overlay.topAnchor.constraint(equalTo: root.topAnchor),
            overlay.bottomAnchor.constraint(equalTo: root.bottomAnchor),
        ])

        // Top-left close button
        let closeCircle = makeGlassCircleButton(
            diameter: 30,
            symbol: "xmark",
            pointSize: 12,
            weight: .bold,
            tooltip: "关闭画中画",
            target: self,
            action: #selector(handleClose)
        )
        overlay.addSubview(closeCircle.container)

        // Top-right return to player button
        let returnCircle = makeGlassCircleButton(
            diameter: 30,
            symbol: "pip.exit",
            fallbackSymbol: "arrow.up.left.and.arrow.down.right",
            pointSize: 12,
            weight: .semibold,
            tooltip: "返回播放页",
            target: self,
            action: #selector(handleExpand)
        )
        overlay.addSubview(returnCircle.container)

        // Center playback cluster (-10s | play/pause | +10s)
        let back10 = makeGlassCircleButton(
            diameter: 38,
            symbol: "gobackward.10",
            pointSize: 16,
            weight: .semibold,
            tooltip: "后退 10 秒",
            target: self,
            action: #selector(handleSeekBack10)
        )
        let ppCircle = makeGlassCircleButton(
            diameter: 54,
            symbol: playing ? "pause.fill" : "play.fill",
            pointSize: 22,
            weight: .bold,
            tooltip: playing ? "暂停" : "播放",
            target: self,
            action: #selector(handleTogglePlay)
        )
        let fwd10 = makeGlassCircleButton(
            diameter: 38,
            symbol: "goforward.10",
            pointSize: 16,
            weight: .semibold,
            tooltip: "前进 10 秒",
            target: self,
            action: #selector(handleSeekFwd10)
        )
        let centerStack = NSStackView(views: [back10.container, ppCircle.container, fwd10.container])
        centerStack.translatesAutoresizingMaskIntoConstraints = false
        centerStack.orientation = .horizontal
        centerStack.alignment = .centerY
        centerStack.spacing = 16
        overlay.addSubview(centerStack)

        // Bottom floating Liquid Glass progress pill capsule
        let bottomPill = NSVisualEffectView()
        bottomPill.translatesAutoresizingMaskIntoConstraints = false
        bottomPill.material = .hudWindow
        bottomPill.blendingMode = .withinWindow
        bottomPill.state = .active
        bottomPill.wantsLayer = true
        bottomPill.layer?.cornerRadius = 15
        bottomPill.layer?.masksToBounds = true
        bottomPill.layer?.borderWidth = 1
        bottomPill.layer?.borderColor = NSColor.white.withAlphaComponent(0.30).cgColor
        overlay.addSubview(bottomPill)

        let elapsed = NSTextField(labelWithString: formatTime(timeSec))
        elapsed.translatesAutoresizingMaskIntoConstraints = false
        elapsed.font = .monospacedDigitSystemFont(ofSize: 11, weight: .medium)
        elapsed.textColor = .white
        elapsed.alignment = .left
        elapsed.setContentHuggingPriority(.required, for: .horizontal)
        elapsed.setContentCompressionResistancePriority(.required, for: .horizontal)
        bottomPill.addSubview(elapsed)

        let initialRem = totalDurationSec > 0 ? max(0, totalDurationSec - max(0, timeSec)) : 0
        let remaining = NSTextField(labelWithString: totalDurationSec > 0 ? "-\(formatTime(initialRem))" : "--:--")
        remaining.translatesAutoresizingMaskIntoConstraints = false
        remaining.font = .monospacedDigitSystemFont(ofSize: 11, weight: .medium)
        remaining.textColor = NSColor.white.withAlphaComponent(0.88)
        remaining.alignment = .right
        remaining.setContentHuggingPriority(.required, for: .horizontal)
        remaining.setContentCompressionResistancePriority(.required, for: .horizontal)
        bottomPill.addSubview(remaining)

        let scrub = PipScrubberTrackView()
        scrub.translatesAutoresizingMaskIntoConstraints = false
        if totalDurationSec > 0 {
            scrub.progress = CGFloat(max(0, min(1, timeSec / totalDurationSec)))
        }
        scrub.onScrub = { [weak self] ratio, ended in
            guard let self else { return }
            self.isScrubbing = !ended
            let dur = self.totalDurationSec
            guard dur > 0 else { return }
            let targetSec = max(0, min(dur, dur * Double(ratio)))
            self.lastKnownTimeSec = targetSec
            self.elapsedLabel?.stringValue = self.formatTime(targetSec)
            self.remainingLabel?.stringValue = "-\(self.formatTime(max(0, dur - targetSec)))"
            if ended {
                self.pipWebView?.evaluateJavaScript("window.__pipSeek && window.__pipSeek(\(targetSec));", completionHandler: nil)
            }
        }
        bottomPill.addSubview(scrub)

        NSLayoutConstraint.activate([
            closeCircle.container.leadingAnchor.constraint(equalTo: overlay.leadingAnchor, constant: 12),
            closeCircle.container.topAnchor.constraint(equalTo: overlay.topAnchor, constant: 12),

            returnCircle.container.trailingAnchor.constraint(equalTo: overlay.trailingAnchor, constant: -12),
            returnCircle.container.topAnchor.constraint(equalTo: overlay.topAnchor, constant: 12),

            centerStack.centerXAnchor.constraint(equalTo: overlay.centerXAnchor),
            centerStack.centerYAnchor.constraint(equalTo: overlay.centerYAnchor, constant: 2),

            bottomPill.leadingAnchor.constraint(equalTo: overlay.leadingAnchor, constant: 12),
            bottomPill.trailingAnchor.constraint(equalTo: overlay.trailingAnchor, constant: -12),
            bottomPill.bottomAnchor.constraint(equalTo: overlay.bottomAnchor, constant: -10),
            bottomPill.heightAnchor.constraint(equalToConstant: 30),

            elapsed.leadingAnchor.constraint(equalTo: bottomPill.leadingAnchor, constant: 12),
            elapsed.centerYAnchor.constraint(equalTo: bottomPill.centerYAnchor),

            remaining.trailingAnchor.constraint(equalTo: bottomPill.trailingAnchor, constant: -12),
            remaining.centerYAnchor.constraint(equalTo: bottomPill.centerYAnchor),

            scrub.leadingAnchor.constraint(equalTo: elapsed.trailingAnchor, constant: 10),
            scrub.trailingAnchor.constraint(equalTo: remaining.leadingAnchor, constant: -10),
            scrub.centerYAnchor.constraint(equalTo: bottomPill.centerYAnchor),
            scrub.heightAnchor.constraint(equalToConstant: 24),
        ])

        root.onHoverChange = { inside in
            NSAnimationContext.runAnimationGroup { ctx in
                ctx.duration = 0.16
                overlay.animator().alphaValue = inside ? 1.0 : 0.0
            }
        }
        root.onDoubleClick = { [weak self] in
            self?.handleTogglePlay()
        }

        p.title = title
        p.contentView = root
        p.orderFrontRegardless()

        panel = p
        pipWebView = webView
        posterView = pv
        loadingView = lv
        playPauseBtn = ppCircle.button
        elapsedLabel = elapsed
        remainingLabel = remaining
        scrubber = scrub
        overlayView = overlay
    }

    @objc private func handleSeekBack10() {
        pipWebView?.evaluateJavaScript("window.__pipSeekBy && window.__pipSeekBy(-10);", completionHandler: nil)
    }

    @objc private func handleSeekFwd10() {
        pipWebView?.evaluateJavaScript("window.__pipSeekBy && window.__pipSeekBy(10);", completionHandler: nil)
    }

    @objc private func handleTogglePlay() {
        let next = !isPlaying
        isPlaying = next
        playPauseBtn?.image = symbolImage(next ? "pause.fill" : "play.fill", pointSize: 22, weight: .bold)
        playPauseBtn?.toolTip = next ? "暂停" : "播放"
        pipWebView?.evaluateJavaScript("window.__pipSetPlaying && window.__pipSetPlaying(\(next ? "true" : "false"));", completionHandler: nil)
    }

    @objc private func handleExpand() {
        finishAndClose(expand: true)
    }

    @objc private func handleClose() {
        finishAndClose(expand: false)
    }

    func finishAndClose(expand: Bool) {
        guard panel != nil else { return }
        let safeSec = lastKnownTimeSec.isFinite && lastKnownTimeSec >= 0 ? lastKnownTimeSec : 0
        let wasPlaying = isPlaying
        closeSilently()
        onClosed(safeSec, wasPlaying, expand)
    }

    func closeSilently() {
        if let wv = pipWebView {
            wv.configuration.userContentController.removeScriptMessageHandler(forName: "pip")
            wv.loadHTMLString("", baseURL: nil)
            wv.removeFromSuperview()
        }
        panel?.orderOut(nil)
        panel = nil
        pipWebView = nil
        posterView = nil
        loadingView?.stopSpinner()
        loadingView = nil
        firstFrameRevealed = false
        playPauseBtn = nil
        elapsedLabel = nil
        remainingLabel = nil
        scrubber = nil
        overlayView = nil
    }
}

/// Passthrough WKWebView: renders HTML5 video smoothly via WebKit while letting every
/// mouse/hover/drag event fall straight through to the native Cocoa PiP HUD and window.
private final class PipPassthroughWebView: WKWebView {
    override func hitTest(_ point: NSPoint) -> NSView? {
        return nil
    }
}

/// Passthrough captured-frame poster shown until the PiP video renders its first frame.
private final class PipPosterImageView: NSImageView {
    override func hitTest(_ point: NSPoint) -> NSView? {
        return nil
    }
}

/// Passthrough loading overlay shown when PiP opens before the main player has a rendered frame.
private final class PipLoadingOverlayView: NSView {
    private let spinner = NSProgressIndicator()
    private let label = NSTextField(labelWithString: "正在加载画面…")

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        wantsLayer = true
        layer?.backgroundColor = NSColor(srgbRed: 0.05, green: 0.055, blue: 0.078, alpha: 1.0).cgColor

        spinner.style = .spinning
        spinner.controlSize = .regular
        spinner.appearance = NSAppearance(named: .darkAqua)
        spinner.translatesAutoresizingMaskIntoConstraints = false
        spinner.startAnimation(nil)

        label.font = .systemFont(ofSize: 12, weight: .medium)
        label.textColor = NSColor.white.withAlphaComponent(0.78)
        label.alignment = .center
        label.translatesAutoresizingMaskIntoConstraints = false

        let stack = NSStackView(views: [spinner, label])
        stack.orientation = .vertical
        stack.alignment = .centerX
        stack.spacing = 10
        stack.translatesAutoresizingMaskIntoConstraints = false
        addSubview(stack)

        NSLayoutConstraint.activate([
            stack.centerXAnchor.constraint(equalTo: centerXAnchor),
            stack.centerYAnchor.constraint(equalTo: centerYAnchor),
        ])
    }

    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    override func hitTest(_ point: NSPoint) -> NSView? {
        return nil
    }

    func stopSpinner() {
        spinner.stopAnimation(nil)
        spinner.isHidden = true
    }

    func showError(_ text: String) {
        stopSpinner()
        label.stringValue = text
        label.textColor = NSColor.white.withAlphaComponent(0.88)
    }
}

/// HUD overlay that ONLY captures hits on explicit buttons & the timeline scrubber.
/// Empty regions fall straight through so body dragging and 8-direction resizing work everywhere.
private final class PipPassthroughHudView: NSView {
    override func hitTest(_ point: NSPoint) -> NSView? {
        guard let hit = super.hitTest(point), hit !== self else { return nil }
        var cur: NSView? = hit
        while let v = cur, v !== self {
            if v is NSControl || v is PipScrubberTrackView {
                return hit
            }
            cur = v.superview
        }
        return nil
    }
}

/// Subtle concentric curved corner arcs shown on hover to make the 4 resize corners discoverable.
private final class PipCornerGripsView: NSView {
    override func hitTest(_ point: NSPoint) -> NSView? {
        return nil
    }

    override func draw(_ dirtyRect: NSRect) {
        super.draw(dirtyRect)
        let cornerRadius: CGFloat = 18
        let inset: CGFloat = 5.5
        let arcRadius = cornerRadius - inset
        let w = bounds.width
        let h = bounds.height
        let corners: [(center: NSPoint, start: CGFloat, end: CGFloat)] = [
            (NSPoint(x: cornerRadius, y: cornerRadius), 195, 255),
            (NSPoint(x: w - cornerRadius, y: cornerRadius), 285, 345),
            (NSPoint(x: w - cornerRadius, y: h - cornerRadius), 15, 75),
            (NSPoint(x: cornerRadius, y: h - cornerRadius), 105, 165),
        ]
        NSColor.white.withAlphaComponent(0.78).setStroke()
        for corner in corners {
            let path = NSBezierPath()
            path.appendArc(
                withCenter: corner.center,
                radius: arcRadius,
                startAngle: corner.start,
                endAngle: corner.end,
                clockwise: false
            )
            path.lineWidth = 2.5
            path.lineCapStyle = .round
            path.stroke()
        }
    }
}

private final class PipScrubberTrackView: NSView {
    var onScrub: ((CGFloat, Bool) -> Void)?
    var progress: CGFloat = 0 {
        didSet {
            let clamped = max(0, min(1, progress))
            if clamped != oldValue {
                needsDisplay = true
            }
        }
    }

    override var mouseDownCanMoveWindow: Bool { false }

    override func draw(_ dirtyRect: NSRect) {
        super.draw(dirtyRect)
        let trackH: CGFloat = 4
        let y = (bounds.height - trackH) / 2
        let fullRect = NSRect(x: 0, y: y, width: bounds.width, height: trackH)
        let bgPath = NSBezierPath(roundedRect: fullRect, xRadius: trackH / 2, yRadius: trackH / 2)
        NSColor.white.withAlphaComponent(0.28).setFill()
        bgPath.fill()

        let fillW = max(progress > 0 ? trackH : 0, bounds.width * max(0, min(1, progress)))
        if fillW > 0 {
            let fillRect = NSRect(x: 0, y: y, width: fillW, height: trackH)
            let fillPath = NSBezierPath(roundedRect: fillRect, xRadius: trackH / 2, yRadius: trackH / 2)
            NSColor.white.withAlphaComponent(0.92).setFill()
            fillPath.fill()
        }
    }

    private func ratio(for event: NSEvent) -> CGFloat {
        let pt = convert(event.locationInWindow, from: nil)
        guard bounds.width > 0 else { return 0 }
        return max(0, min(1, pt.x / bounds.width))
    }

    override func mouseDown(with event: NSEvent) {
        let r = ratio(for: event)
        progress = r
        onScrub?(r, false)
    }

    override func mouseDragged(with event: NSEvent) {
        let r = ratio(for: event)
        progress = r
        onScrub?(r, false)
    }

    override func mouseUp(with event: NSEvent) {
        let r = ratio(for: event)
        progress = r
        onScrub?(r, true)
    }
}

private enum PipResizeEdge {
    case none, n, s, e, w, ne, nw, se, sw
}

private final class PipHoverContainerView: NSView {
    var onHoverChange: ((Bool) -> Void)?
    var onDoubleClick: (() -> Void)?
    weak var videoStageView: NSView?
    private var tracking: NSTrackingArea?
    private var isInteracting = false
    private let edgeThickness: CGFloat = 12
    private let cornerSize: CGFloat = 22
    private let minWidth: CGFloat = 280
    private let maxWidth: CGFloat = 640
    private let aspect: CGFloat = 16.0 / 9.0

    override var mouseDownCanMoveWindow: Bool { false }

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        if let tracking { removeTrackingArea(tracking) }
        let area = NSTrackingArea(
            rect: bounds,
            options: [.mouseEnteredAndExited, .mouseMoved, .activeAlways, .inVisibleRect],
            owner: self,
            userInfo: nil
        )
        addTrackingArea(area)
        tracking = area
    }

    private func resizeEdge(at pt: NSPoint) -> PipResizeEdge {
        let w = bounds.width
        let h = bounds.height
        let nearLeftCorner = pt.x <= cornerSize
        let nearRightCorner = pt.x >= w - cornerSize
        let nearBottomCorner = pt.y <= cornerSize
        let nearTopCorner = pt.y >= h - cornerSize

        if nearLeftCorner && nearBottomCorner { return .sw }
        if nearRightCorner && nearBottomCorner { return .se }
        if nearLeftCorner && nearTopCorner { return .nw }
        if nearRightCorner && nearTopCorner { return .ne }

        if pt.x <= edgeThickness { return .w }
        if pt.x >= w - edgeThickness { return .e }
        if pt.y <= edgeThickness { return .s }
        if pt.y >= h - edgeThickness { return .n }
        return .none
    }

    private func cursor(for edge: PipResizeEdge) -> NSCursor {
        switch edge {
        case .e, .w:
            return .resizeLeftRight
        case .n, .s:
            return .resizeUpDown
        case .ne, .sw:
            if #available(macOS 15.0, *) {
                return .frameResize(position: .topRight, directions: .all)
            }
            return .crosshair
        case .nw, .se:
            if #available(macOS 15.0, *) {
                return .frameResize(position: .topLeft, directions: .all)
            }
            return .crosshair
        case .none:
            return .arrow
        }
    }

    override func mouseEntered(with event: NSEvent) {
        onHoverChange?(true)
        let pt = convert(event.locationInWindow, from: nil)
        cursor(for: resizeEdge(at: pt)).set()
    }

    override func mouseMoved(with event: NSEvent) {
        let pt = convert(event.locationInWindow, from: nil)
        cursor(for: resizeEdge(at: pt)).set()
    }

    override func mouseExited(with event: NSEvent) {
        if isInteracting { return }
        NSCursor.arrow.set()
        onHoverChange?(false)
    }

    private func computeResizedFrame(startFrame: NSRect, edge: PipResizeEdge, dx: CGFloat, dy: CGFloat, visibleFrame: NSRect?) -> NSRect {
        let maxW = maxWidth
        let minW = minWidth
        func clampW(_ raw: CGFloat) -> CGFloat {
            return max(minW, min(maxW, raw))
        }
        let h: CGFloat = (edge == .e || edge == .ne || edge == .se) ? dx : (edge == .w || edge == .nw || edge == .sw) ? -dx : 0
        let v: CGFloat = (edge == .n || edge == .ne || edge == .nw) ? dy : (edge == .s || edge == .se || edge == .sw) ? -dy : 0
        let deltaW: CGFloat
        switch edge {
        case .ne, .nw, .se, .sw:
            deltaW = (h * aspect * aspect + v * aspect) / (aspect * aspect + 1.0)
        case .e, .w:
            deltaW = h
        case .n, .s:
            deltaW = v * aspect
        case .none:
            return startFrame
        }
        var newW = clampW(startFrame.width + deltaW)
        if let vf = visibleFrame {
            let maxByScreen = min(vf.width * 0.60, (vf.height * 0.60) * aspect)
            if maxByScreen >= minW {
                newW = min(newW, maxByScreen)
            }
        }
        newW = newW.rounded()
        let newH = (newW / aspect).rounded()
        var originX = startFrame.origin.x
        var originY = startFrame.origin.y
        switch edge {
        case .e:
            originY = startFrame.midY - newH / 2
        case .w:
            originX = startFrame.maxX - newW
            originY = startFrame.midY - newH / 2
        case .n:
            originX = startFrame.midX - newW / 2
        case .s:
            originX = startFrame.midX - newW / 2
            originY = startFrame.maxY - newH
        case .se:
            originY = startFrame.maxY - newH
        case .ne:
            break
        case .sw:
            originX = startFrame.maxX - newW
            originY = startFrame.maxY - newH
        case .nw:
            originX = startFrame.maxX - newW
        case .none:
            break
        }
        if let vf = visibleFrame {
            originX = max(vf.minX + 12, min(vf.maxX - newW - 12, originX))
            originY = max(vf.minY + 12, min(vf.maxY - newH - 12, originY))
        }
        return NSRect(x: originX.rounded(), y: originY.rounded(), width: newW, height: newH)
    }

    override func mouseDown(with event: NSEvent) {
        guard let window else { return }
        if event.clickCount == 2 {
            onDoubleClick?()
            return
        }
        let localPt = convert(event.locationInWindow, from: nil)
        let edge = resizeEdge(at: localPt)

        isInteracting = true
        defer {
            isInteracting = false
            let endScreenPt = NSEvent.mouseLocation
            let inside = window.frame.contains(endScreenPt)
            if !inside {
                NSCursor.arrow.set()
                onHoverChange?(false)
            } else {
                let endLocal = convert(window.convertPoint(fromScreen: endScreenPt), from: nil)
                cursor(for: resizeEdge(at: endLocal)).set()
            }
        }

        if edge != .none {
            let startMouse = NSEvent.mouseLocation
            let startFrame = window.frame
            let visible = (window.screen ?? NSScreen.main)?.visibleFrame
            if let stage = videoStageView {
                stage.autoresizesSubviews = false
                stage.autoresizingMask = []
                stage.frame = NSRect(origin: .zero, size: startFrame.size)
                stage.bounds = NSRect(origin: .zero, size: startFrame.size)
            }
            defer {
                if let stage = videoStageView {
                    CATransaction.begin()
                    CATransaction.setDisableActions(true)
                    stage.frame = bounds
                    stage.bounds = NSRect(origin: .zero, size: bounds.size)
                    stage.autoresizesSubviews = true
                    stage.autoresizingMask = [.width, .height]
                    for sub in stage.subviews {
                        sub.frame = stage.bounds
                    }
                    CATransaction.commit()
                }
            }
            cursor(for: edge).push()
            window.trackEvents(matching: [.leftMouseDragged, .leftMouseUp], timeout: NSEvent.foreverDuration, mode: .eventTracking) { nextEvent, stop in
                guard let nextEvent else { return }
                let curMouse = NSEvent.mouseLocation
                let dx = curMouse.x - startMouse.x
                let dy = curMouse.y - startMouse.y
                let nextFrame = self.computeResizedFrame(startFrame: startFrame, edge: edge, dx: dx, dy: dy, visibleFrame: visible)
                if nextFrame != window.frame {
                    CATransaction.begin()
                    CATransaction.setDisableActions(true)
                    window.setFrame(nextFrame, display: false)
                    if let stage = self.videoStageView {
                        stage.frame = NSRect(origin: .zero, size: nextFrame.size)
                        stage.bounds = NSRect(origin: .zero, size: startFrame.size)
                    }
                    self.layoutSubtreeIfNeeded()
                    window.displayIfNeeded()
                    CATransaction.commit()
                }
                if nextEvent.type == .leftMouseUp {
                    stop.pointee = true
                }
            }
            NSCursor.pop()
            return
        }

        // Reliable body drag for borderless non-activating NSPanel across all apps & Spaces.
        let startMouse = NSEvent.mouseLocation
        let startOrigin = window.frame.origin
        let visible = (window.screen ?? NSScreen.main)?.visibleFrame ?? NSRect(x: -10000, y: -10000, width: 20000, height: 20000)
        NSCursor.closedHand.push()
        window.trackEvents(matching: [.leftMouseDragged, .leftMouseUp], timeout: NSEvent.foreverDuration, mode: .eventTracking) { nextEvent, stop in
            guard let nextEvent else { return }
            let curMouse = NSEvent.mouseLocation
            let rawX = startOrigin.x + (curMouse.x - startMouse.x)
            let rawY = startOrigin.y + (curMouse.y - startMouse.y)
            let keep: CGFloat = 80
            let clampedX = max(visible.minX - window.frame.width + keep, min(visible.maxX - keep, rawX))
            let clampedY = max(visible.minY - window.frame.height + keep, min(visible.maxY - keep, rawY))
            window.setFrameOrigin(NSPoint(x: clampedX.rounded(), y: clampedY.rounded()))
            if nextEvent.type == .leftMouseUp {
                stop.pointee = true
            }
        }
        NSCursor.pop()
    }
}
