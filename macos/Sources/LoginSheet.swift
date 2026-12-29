import Cocoa
import WebKit

final class LoginWindowController: NSWindowController, WKNavigationDelegate {
    private let webView: WKWebView
    private let onSuccess: () -> Void
    private var checking = false
    private let statusLabel = NSTextField(labelWithString: "请通过学校官方统一身份认证登录（支持 i 南航扫码），密码仅提交给学校官网。")

    init(onSuccess: @escaping () -> Void) {
        self.onSuccess = onSuccess

        let config = WKWebViewConfiguration()
        config.websiteDataStore = .default()
        self.webView = WKWebView(frame: .zero, configuration: config)

        let window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 980, height: 700),
            styleMask: [.titled, .closable, .resizable],
            backing: .buffered,
            defer: false
        )
        window.title = "登录飞天云课堂 · 南航统一身份认证"
        window.center()
        window.minSize = NSSize(width: 720, height: 540)

        super.init(window: window)

        webView.navigationDelegate = self
        setupLayout(in: window)
        loadLoginPage()
    }

    required init?(coder: NSCoder) {
        fatalError("init(coder:) not supported")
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

        let checkBtn = NSButton(title: "我已完成登录", target: self, action: #selector(manualCheck))
        checkBtn.bezelStyle = .rounded
        checkBtn.controlSize = .small
        checkBtn.translatesAutoresizingMaskIntoConstraints = false

        let sep = NSBox()
        sep.boxType = .separator
        sep.translatesAutoresizingMaskIntoConstraints = false

        webView.translatesAutoresizingMaskIntoConstraints = false

        bar.addSubview(statusLabel)
        bar.addSubview(checkBtn)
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
            statusLabel.trailingAnchor.constraint(lessThanOrEqualTo: checkBtn.leadingAnchor, constant: -12),

            checkBtn.trailingAnchor.constraint(equalTo: bar.trailingAnchor, constant: -16),
            checkBtn.centerYAnchor.constraint(equalTo: bar.centerYAnchor),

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

    @objc private func manualCheck() {
        statusLabel.stringValue = "正在核验登录状态..."
        syncCookiesAndVerify()
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        guard let host = webView.url?.host?.lowercased() else { return }
        if host == "ft.nuaa.edu.cn" {
            syncCookiesAndVerify()
        }
    }

    private func syncCookiesAndVerify() {
        guard !checking else { return }
        checking = true
        webView.configuration.websiteDataStore.httpCookieStore.getAllCookies { [weak self] allCookies in
            guard let self = self else { return }
            let nuaaCookies = allCookies.filter { c in
                let d = c.domain.lowercased()
                return d == "nuaa.edu.cn" || d.hasSuffix(".nuaa.edu.cn")
            }
            CookieStore.shared.update(from: nuaaCookies)

            guard let verifyURL = URL(string: "https://ft.nuaa.edu.cn/jy-application-resourcemanage/v1/currentuser") else {
                self.checking = false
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
                   userData["id"] != nil {
                    ok = true
                }
                DispatchQueue.main.async {
                    self.checking = false
                    if ok {
                        self.window?.close()
                        self.onSuccess()
                    }
                }
            }.resume()
        }
    }
}
