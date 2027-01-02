import Cocoa
import WebKit

final class LoginWindowController: NSWindowController, WKNavigationDelegate, NSWindowDelegate {
    private let webView: WKWebView
    private let onSuccess: () -> Void
    private let onClose: (() -> Void)?
    private var checking = false
    private var didFinishLogin = false
    private var pollTimer: Timer?
    private let statusLabel = NSTextField(labelWithString: "请使用南航统一身份认证登录，账号密码仅提交给学校官方认证页。")
    private let hintLabel = NSTextField(labelWithString: "登录成功后将自动跳转")
    private let spinner = NSProgressIndicator()

    init(onSuccess: @escaping () -> Void, onClose: (() -> Void)? = nil) {
        self.onSuccess = onSuccess
        self.onClose = onClose

        let config = WKWebViewConfiguration()
        config.websiteDataStore = .default()
        self.webView = WKWebView(frame: .zero, configuration: config)

        let window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 980, height: 700),
            styleMask: [.titled, .closable, .resizable],
            backing: .buffered,
            defer: false
        )
        window.title = "登录补天云课堂 · 南航统一身份认证"
        window.center()
        window.minSize = NSSize(width: 720, height: 540)

        super.init(window: window)

        window.delegate = self
        webView.navigationDelegate = self
        setupLayout(in: window)
        loadLoginPage()
        startPolling()
    }

    required init?(coder: NSCoder) {
        fatalError("init(coder:) not supported")
    }

    deinit {
        pollTimer?.invalidate()
    }

    func windowWillClose(_ notification: Notification) {
        pollTimer?.invalidate()
        pollTimer = nil
        if !didFinishLogin {
            onClose?()
        }
    }

    private func setupLayout(in window: NSWindow) {
        let root = NSView()
        root.translatesAutoresizingMaskIntoConstraints = false
        window.contentView = root

        let bar = NSView()
        bar.wantsLayer = true
        bar.translatesAutoresizingMaskIntoConstraints = false

        statusLabel.font = NSFont.systemFont(ofSize: 12)
        statusLabel.textColor = .secondaryLabelColor
        statusLabel.lineBreakMode = .byTruncatingTail
        statusLabel.translatesAutoresizingMaskIntoConstraints = false

        hintLabel.font = NSFont.systemFont(ofSize: 12)
        hintLabel.textColor = .tertiaryLabelColor
        hintLabel.translatesAutoresizingMaskIntoConstraints = false

        spinner.style = .spinning
        spinner.controlSize = .small
        spinner.isDisplayedWhenStopped = false
        spinner.translatesAutoresizingMaskIntoConstraints = false

        let sep = NSBox()
        sep.boxType = .separator
        sep.translatesAutoresizingMaskIntoConstraints = false

        webView.translatesAutoresizingMaskIntoConstraints = false

        bar.addSubview(statusLabel)
        bar.addSubview(spinner)
        bar.addSubview(hintLabel)
        root.addSubview(bar)
        root.addSubview(sep)
        root.addSubview(webView)

        NSLayoutConstraint.activate([
            bar.topAnchor.constraint(equalTo: root.topAnchor),
            bar.leadingAnchor.constraint(equalTo: root.leadingAnchor),
            bar.trailingAnchor.constraint(equalTo: root.trailingAnchor),
            bar.heightAnchor.constraint(equalToConstant: 42),

            statusLabel.leadingAnchor.constraint(equalTo: bar.leadingAnchor, constant: 16),
            statusLabel.centerYAnchor.constraint(equalTo: bar.centerYAnchor),
            statusLabel.trailingAnchor.constraint(lessThanOrEqualTo: spinner.leadingAnchor, constant: -10),

            spinner.trailingAnchor.constraint(equalTo: hintLabel.leadingAnchor, constant: -8),
            spinner.centerYAnchor.constraint(equalTo: bar.centerYAnchor),

            hintLabel.trailingAnchor.constraint(equalTo: bar.trailingAnchor, constant: -16),
            hintLabel.centerYAnchor.constraint(equalTo: bar.centerYAnchor),

            sep.topAnchor.constraint(equalTo: bar.bottomAnchor),
            sep.leadingAnchor.constraint(equalTo: root.leadingAnchor),
            sep.trailingAnchor.constraint(equalTo: root.trailingAnchor),

            webView.topAnchor.constraint(equalTo: sep.bottomAnchor),
            webView.leadingAnchor.constraint(equalTo: root.leadingAnchor),
            webView.trailingAnchor.constraint(equalTo: root.trailingAnchor),
            webView.bottomAnchor.constraint(equalTo: root.bottomAnchor),
        ])
    }

    private func loadLoginPage() {
        if let url = URL(string: "https://ft.nuaa.edu.cn/jy-application-resourcemanage-ui/") {
            webView.load(URLRequest(url: url))
        }
    }

    private func startPolling() {
        pollTimer?.invalidate()
        pollTimer = Timer.scheduledTimer(withTimeInterval: 1.0, repeats: true) { [weak self] _ in
            guard let self = self, !self.didFinishLogin else { return }
            if let host = self.webView.url?.host?.lowercased(), host == "ft.nuaa.edu.cn" {
                self.syncCookiesAndVerify()
            }
        }
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        guard !didFinishLogin, let host = webView.url?.host?.lowercased() else { return }
        if host == "ft.nuaa.edu.cn" {
            syncCookiesAndVerify()
        }
    }

    private func syncCookiesAndVerify() {
        guard !checking, !didFinishLogin else { return }
        checking = true
        DispatchQueue.main.async {
            self.spinner.startAnimation(nil)
            self.hintLabel.stringValue = "正在完成登录并自动跳转..."
        }
        webView.configuration.websiteDataStore.httpCookieStore.getAllCookies { [weak self] allCookies in
            guard let self = self, !self.didFinishLogin else { return }
            let nuaaCookies = allCookies.filter { c in
                let d = c.domain.lowercased()
                return d == "nuaa.edu.cn" || d.hasSuffix(".nuaa.edu.cn")
            }
            CookieStore.shared.update(from: nuaaCookies)

            guard let verifyURL = URL(string: "https://ft.nuaa.edu.cn/jy-application-resourcemanage/v1/currentuser") else {
                self.checking = false
                DispatchQueue.main.async {
                    self.spinner.stopAnimation(nil)
                    self.hintLabel.stringValue = "登录成功后将自动跳转"
                }
                return
            }
            var req = URLRequest(url: verifyURL)
            req.setValue("https://ft.nuaa.edu.cn/jy-application-resourcemanage-ui/", forHTTPHeaderField: "Referer")
            if let hdr = CookieStore.shared.header(for: verifyURL) {
                req.setValue(hdr, forHTTPHeaderField: "Cookie")
            }

            URLSession.shared.dataTask(with: req) { data, resp, _ in
                var ok = false
                if let http = resp as? HTTPURLResponse,
                   http.statusCode == 200,
                   let d = data,
                   let json = try? JSONSerialization.jsonObject(with: d) as? [String: Any],
                   let userData = json["data"] as? [String: Any],
                   let rawId = userData["id"],
                   !(rawId is NSNull) {
                    ok = true
                }
                DispatchQueue.main.async {
                    self.checking = false
                    self.spinner.stopAnimation(nil)
                    if ok && !self.didFinishLogin {
                        self.didFinishLogin = true
                        self.pollTimer?.invalidate()
                        self.pollTimer = nil
                        self.window?.close()
                        self.onSuccess()
                    } else if !self.didFinishLogin {
                        self.hintLabel.stringValue = "登录成功后将自动跳转"
                    }
                }
            }.resume()
        }
    }
}
