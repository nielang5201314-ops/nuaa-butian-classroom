import Foundation
import Darwin

/// Embedded POSIX socket HTTP/1.1 server bound strictly to 127.0.0.1:0.
/// Handles:
///   - Static SPA bundle from Contents/Resources/web/
///   - /api/* authenticated proxy to https://ft.nuaa.edu.cn/jy-application-resourcemanage/*
///   - /media?url=... streaming HTTP Range proxy to *.nuaa.edu.cn (zero full-file RAM buffering!)
///   - /local/* persistence APIs (prefs, notes, screenshots, markdown export, offline cache)
final class LocalServer {
    private(set) var port: UInt16 = 0
    private var listenFD: Int32 = -1
    private var running = false
    private let acceptQueue = DispatchQueue(label: "edu.nuaa.feitian.accept")
    private let workerQueue = DispatchQueue(label: "edu.nuaa.feitian.worker", attributes: .concurrent)
    private let webRoot: URL
    let authToken: String
    private static let maxRequestBodyBytes: Int = 32 * 1024 * 1024

    private let apiDelegate = NoRedirectDelegate()
    private var _apiSession: URLSession?
    private let mediaRouter = MediaProxyRouter()
    private var _mediaSession: URLSession?
    private let sessionLock = NSLock()

    private var apiSession: URLSession {
        sessionLock.lock()
        defer { sessionLock.unlock() }
        if let s = _apiSession { return s }
        let cfg = URLSessionConfiguration.default
        cfg.httpMaximumConnectionsPerHost = 12
        cfg.timeoutIntervalForRequest = 25
        cfg.waitsForConnectivity = false
        let s = URLSession(configuration: cfg, delegate: apiDelegate, delegateQueue: nil)
        _apiSession = s
        return s
    }

    private var mediaSession: URLSession {
        sessionLock.lock()
        defer { sessionLock.unlock() }
        if let s = _mediaSession { return s }
        let cfg = URLSessionConfiguration.default
        cfg.requestCachePolicy = .reloadIgnoringLocalCacheData
        cfg.httpMaximumConnectionsPerHost = 12
        cfg.timeoutIntervalForRequest = 30
        cfg.waitsForConnectivity = false
        let queue = OperationQueue()
        queue.name = "edu.nuaa.feitian.mediaProxy"
        queue.maxConcurrentOperationCount = 16
        let s = URLSession(configuration: cfg, delegate: mediaRouter, delegateQueue: queue)
        _mediaSession = s
        return s
    }

    init(webRoot: URL, authToken: String? = nil) {
        self.webRoot = webRoot
        if let provided = authToken, !provided.isEmpty {
            self.authToken = provided
        } else {
            var bytes = [UInt8](repeating: 0, count: 32)
            arc4random_buf(&bytes, bytes.count)
            self.authToken = bytes.map { String(format: "%02x", $0) }.joined()
        }
    }

    private func tokenMatches(_ candidate: String) -> Bool {
        let expectedBytes = Array(authToken.utf8)
        let candidateBytes = Array(candidate.utf8)
        guard !expectedBytes.isEmpty, expectedBytes.count == candidateBytes.count else { return false }
        var diff: UInt8 = 0
        for i in 0..<expectedBytes.count {
            diff |= expectedBytes[i] ^ candidateBytes[i]
        }
        return diff == 0
    }

    private func isAuthorized(headers: [String: String], query: String, allowQueryToken: Bool) -> Bool {
        if let hdr = headers["x-feitian-token"], tokenMatches(hdr) {
            return true
        }
        if let auth = headers["authorization"] {
            let trimmed = auth.trimmingCharacters(in: .whitespaces)
            if trimmed.count > 7 && trimmed.prefix(7).lowercased() == "bearer " {
                let bearer = String(trimmed.dropFirst(7)).trimmingCharacters(in: .whitespaces)
                if tokenMatches(bearer) { return true }
            }
        }
        if allowQueryToken, let qTok = queryParam(query, name: "token")?.removingPercentEncoding, tokenMatches(qTok) {
            return true
        }
        return false
    }

    func start() throws -> UInt16 {
        let fd = Darwin.socket(AF_INET, SOCK_STREAM, 0)
        guard fd >= 0 else { throw NSError(domain: "LocalServer", code: 1, userInfo: [NSLocalizedDescriptionKey: "socket failed"]) }

        var yes: Int32 = 1
        setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &yes, socklen_t(MemoryLayout<Int32>.size))

        var addr = sockaddr_in()
        addr.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        addr.sin_family = sa_family_t(AF_INET)
        addr.sin_port = 0 // ephemeral port assigned by OS
        addr.sin_addr = in_addr(s_addr: inet_addr("127.0.0.1"))

        let bindRes = withUnsafePointer(to: &addr) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                Darwin.bind(fd, $0, socklen_t(MemoryLayout<sockaddr_in>.size))
            }
        }
        guard bindRes == 0 else {
            Darwin.close(fd)
            throw NSError(domain: "LocalServer", code: 2, userInfo: [NSLocalizedDescriptionKey: "bind failed"])
        }

        guard Darwin.listen(fd, 64) == 0 else {
            Darwin.close(fd)
            throw NSError(domain: "LocalServer", code: 3, userInfo: [NSLocalizedDescriptionKey: "listen failed"])
        }

        var boundAddr = sockaddr_in()
        var len = socklen_t(MemoryLayout<sockaddr_in>.size)
        withUnsafeMutablePointer(to: &boundAddr) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                _ = Darwin.getsockname(fd, $0, &len)
            }
        }
        port = UInt16(bigEndian: boundAddr.sin_port)
        listenFD = fd
        running = true

        acceptQueue.async { [weak self] in
            self?.acceptLoop()
        }
        return port
    }

    func stop() {
        running = false
        if listenFD >= 0 {
            Darwin.close(listenFD)
            listenFD = -1
        }
        sessionLock.lock()
        let a = _apiSession
        let m = _mediaSession
        _apiSession = nil
        _mediaSession = nil
        sessionLock.unlock()
        a?.invalidateAndCancel()
        m?.invalidateAndCancel()
    }

    private func acceptLoop() {
        while running && listenFD >= 0 {
            var clientAddr = sockaddr_in()
            var clientLen = socklen_t(MemoryLayout<sockaddr_in>.size)
            let clientFD = withUnsafeMutablePointer(to: &clientAddr) {
                $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                    Darwin.accept(listenFD, $0, &clientLen)
                }
            }
            if clientFD < 0 {
                if !running { break }
                continue
            }
            // Prevent SIGPIPE when video element cancels a Range request mid-stream
            var noSigPipe: Int32 = 1
            setsockopt(clientFD, SOL_SOCKET, SO_NOSIGPIPE, &noSigPipe, socklen_t(MemoryLayout<Int32>.size))
            // Disable Nagle algorithm for lower latency on loopback Range headers
            var noDelay: Int32 = 1
            setsockopt(clientFD, IPPROTO_TCP, TCP_NODELAY, &noDelay, socklen_t(MemoryLayout<Int32>.size))

            workerQueue.async { [weak self] in
                self?.handleClient(clientFD)
            }
        }
    }

    #if STORAGE_TESTS
    func exerciseRequest(_ fd: Int32) { handleClient(fd) }
    #endif

    private func handleClient(_ fd: Int32) {
        defer { Darwin.close(fd) }

        let request: HTTPRequest
        switch readHTTPRequest(fd) {
        case .ok(let req):
            request = req
        case .payloadTooLarge:
            StorageManager.shared.appendDiagnosticLog(level: "WARN", category: "http", message: "Rejected oversized request body (>32MB)")
            sendJSON(fd: fd, status: 413, obj: ["error": "请求体超过 32 MB 上限", "errorCode": "payload_too_large"])
            return
        case .failed:
            return
        }

        let parts = request.target.split(separator: "?", maxSplits: 1, omittingEmptySubsequences: false)
        let path = String(parts[0])
        let query = parts.count > 1 ? String(parts[1]) : ""

        if path == "/api" || path.hasPrefix("/api/") {
            guard isAuthorized(headers: request.headers, query: query, allowQueryToken: false) else {
                sendJSON(fd: fd, status: 403, obj: ["error": "未授权的本地请求", "errorCode": "unauthorized_local"])
                return
            }
            handleApiProxy(fd: fd, method: request.method, path: path, query: query, headers: request.headers, body: request.body)
        } else if path == "/media" {
            guard isAuthorized(headers: request.headers, query: query, allowQueryToken: true) else {
                sendJSON(fd: fd, status: 403, obj: ["error": "未授权的本地请求", "errorCode": "unauthorized_local"])
                return
            }
            handleMediaStream(fd: fd, method: request.method, query: query, headers: request.headers)
        } else if path.hasPrefix("/local/") {
            let allowQueryToken = path.hasPrefix("/local/note-image/") || path.hasPrefix("/local/offline-video/")
            guard isAuthorized(headers: request.headers, query: query, allowQueryToken: allowQueryToken) else {
                sendJSON(fd: fd, status: 403, obj: ["error": "未授权的本地请求", "errorCode": "unauthorized_local"])
                return
            }
            handleLocalAPI(fd: fd, method: request.method, path: path, query: query, headers: request.headers, body: request.body)
        } else {
            handleStatic(fd: fd, path: path)
        }
    }

    // MARK: - API Proxy (/api/* -> https://ft.nuaa.edu.cn/jy-application-resourcemanage/*)
    private func handleApiProxy(fd: Int32, method: String, path: String, query: String, headers: [String: String], body: Data) {
        let subPath = String(path.dropFirst("/api".count))
        var urlString = "https://ft.nuaa.edu.cn/jy-application-resourcemanage\(subPath)"
        if !query.isEmpty { urlString += "?\(query)" }
        guard let url = URL(string: urlString) else {
            sendJSON(fd: fd, status: 400, obj: ["error": "invalid url"])
            return
        }

        var req = URLRequest(url: url)
        req.httpMethod = method
        req.timeoutInterval = 25
        req.setValue("https://ft.nuaa.edu.cn/jy-application-resourcemanage-ui/", forHTTPHeaderField: "Referer")
        req.setValue("https://ft.nuaa.edu.cn", forHTTPHeaderField: "Origin")
        req.setValue(headers["accept"] ?? "application/json", forHTTPHeaderField: "Accept")
        if let ct = headers["content-type"] {
            req.setValue(ct, forHTTPHeaderField: "Content-Type")
        }
        if let cookie = CookieStore.shared.header(for: url) {
            req.setValue(cookie, forHTTPHeaderField: "Cookie")
        }
        if !body.isEmpty && method != "GET" && method != "HEAD" {
            req.httpBody = body
        }

        // Reuse shared HTTP/2 + TLS session pool (prevents automatic CAS redirect)
        let session = self.apiSession

        let sem = DispatchSemaphore(value: 0)
        var outData = Data()
        var outResp: HTTPURLResponse?
        var outErr: Error?

        session.dataTask(with: req) { data, resp, err in
            outData = data ?? Data()
            outResp = resp as? HTTPURLResponse
            outErr = err
            sem.signal()
        }.resume()
        _ = sem.wait(timeout: .now() + 30)

        if let err = outErr {
            StorageManager.shared.appendDiagnosticLog(level: "ERROR", category: "api-proxy", message: "\(method) \(path) failed: \(err.localizedDescription)")
            sendJSON(fd: fd, status: 502, obj: ["error": err.localizedDescription])
            return
        }

        guard let http = outResp else {
            StorageManager.shared.appendDiagnosticLog(level: "ERROR", category: "api-proxy", message: "\(method) \(path) returned no response")
            sendJSON(fd: fd, status: 502, obj: ["error": "no response"])
            return
        }

        // Persist any Set-Cookie returned by ft.nuaa.edu.cn
        let allHeaders = http.allHeaderFields.reduce(into: [String: String]()) { acc, kv in
            acc[String(describing: kv.key)] = String(describing: kv.value)
        }
        let newCookies = HTTPCookie.cookies(withResponseHeaderFields: allHeaders, for: url)
        if !newCookies.isEmpty {
            CookieStore.shared.update(from: newCookies)
        }

        // Redirect to CAS login => clean 401
        if (300...399).contains(http.statusCode),
           let loc = http.value(forHTTPHeaderField: "Location"),
           loc.lowercased().contains("authserver") || loc.lowercased().contains("login") {
            sendJSON(fd: fd, status: 401, obj: ["authRequired": true])
            return
        }

        if http.statusCode == 401 {
            sendJSON(fd: fd, status: 401, obj: ["authRequired": true])
            return
        }

        let ct = http.value(forHTTPHeaderField: "Content-Type") ?? "application/json; charset=utf-8"
        sendRaw(fd: fd, status: http.statusCode, contentType: ct, body: outData)
    }

    // MARK: - Streaming Media Proxy (/media?url=...)
    private func handleMediaStream(fd: Int32, method: String, query: String, headers: [String: String]) {
        guard let encoded = queryParam(query, name: "url"),
              let decoded = encoded.removingPercentEncoding,
              let url = URL(string: decoded),
              StorageManager.isAllowedNuaaURL(url) else {
            sendJSON(fd: fd, status: 403, obj: ["error": "disallowed media url"])
            return
        }

        var req = URLRequest(url: url)
        req.httpMethod = (method == "HEAD") ? "HEAD" : "GET"
        req.timeoutInterval = 30
        req.setValue("https://ft.nuaa.edu.cn/", forHTTPHeaderField: "Referer")
        if let range = headers["range"] {
            req.setValue(range, forHTTPHeaderField: "Range")
        }
        if let cookie = CookieStore.shared.header(for: url) {
            req.setValue(cookie, forHTTPHeaderField: "Cookie")
        }

        let handler = MediaStreamHandler(clientFD: fd)
        let session = self.mediaSession
        let task = session.dataTask(with: req)
        mediaRouter.register(taskId: task.taskIdentifier, handler: handler)
        task.resume()
        if !handler.wait(timeout: 600) {
            task.cancel()
            mediaRouter.remove(taskId: task.taskIdentifier)
        }
    }

    // MARK: - Local API (/local/*)
    private func sendStorageResult(fd: Int32, _ res: StorageApiResult) {
        if res.ok {
            sendJSON(fd: fd, status: res.statusCode, obj: res.body)
        } else {
            var errObj = res.body
            errObj["error"] = res.errorMessage ?? "操作失败"
            if let code = res.errorCode { errObj["errorCode"] = code }
            sendJSON(fd: fd, status: res.statusCode, obj: errObj)
        }
    }

    private func handleLocalAPI(fd: Int32, method: String, path: String, query: String, headers: [String: String], body: Data) {
        let expectedAccount = headers["x-feitian-account"] ?? ""
        let expectedSession = headers["x-feitian-session"] ?? ""
        if path == "/local/account" {
            if method == "GET" {
                sendJSON(fd: fd, status: 200, obj: StorageManager.shared.getAccountState())
                return
            }
            if method == "POST" {
                guard let obj = (try? JSONSerialization.jsonObject(with: body)) as? [String: Any] else {
                    sendJSON(fd: fd, status: 400, obj: ["error": "invalid json"])
                    return
                }
                let userId = obj["userId"] as? String
                let userName = obj["userName"] as? String
                let orgaName = obj["orgaName"] as? String
                let persistLastActive = (obj["persistLastActive"] as? Bool) ?? (userId != nil)
                let clearLastActive = (obj["clearLastActive"] as? Bool) ?? false
                let state = StorageManager.shared.setActiveAccount(
                    userId: userId,
                    userName: userName,
                    orgaName: orgaName,
                    persistLastActive: persistLastActive,
                    clearLastActive: clearLastActive
                )
                sendJSON(fd: fd, status: state["error"] == nil ? 200 : 500, obj: state)
                return
            }
        }

        if path == "/local/legacy-data/claim" && method == "POST" {
            sendStorageResult(fd: fd, StorageManager.shared.claimLegacyData(expectedUserId: expectedAccount, expectedSessionId: expectedSession))
            return
        }

        if path == "/local/legacy-data/dismiss" && method == "POST" {
            sendStorageResult(fd: fd, StorageManager.shared.dismissLegacyData(expectedUserId: expectedAccount, expectedSessionId: expectedSession))
            return
        }

        if path == "/local/user-data" {
            if method == "GET" {
                sendStorageResult(fd: fd, StorageManager.shared.readUserData(expectedUserId: expectedAccount, expectedSessionId: expectedSession))
                return
            }
            if method == "PUT" || method == "POST" {
                sendStorageResult(fd: fd, StorageManager.shared.writeUserData(body, expectedUserId: expectedAccount, expectedSessionId: expectedSession))
                return
            }
        }

        if path == "/local/prefs" {
            if method == "GET" {
                let sharedOnly = queryParam(query, name: "sharedOnly") == "1"
                sendStorageResult(fd: fd, StorageManager.shared.prefsSnapshot(sharedOnly: sharedOnly, expectedUserId: expectedAccount, expectedSessionId: expectedSession))
                return
            }
            if method == "PUT" || method == "POST" {
                sendStorageResult(fd: fd, StorageManager.shared.writePrefs(body, expectedUserId: expectedAccount, expectedSessionId: expectedSession))
                return
            }
        }

        if path == "/local/search-index" && method == "GET" {
            sendStorageResult(fd: fd, StorageManager.shared.readCollection(.searchIndex, expectedUserId: expectedAccount, expectedSessionId: expectedSession))
            return
        }

        if path == "/local/search-index" && method == "DELETE" {
            sendStorageResult(fd: fd, StorageManager.shared.clearAllSearchIndices(expectedUserId: expectedAccount, expectedSessionId: expectedSession))
            return
        }

        if path.hasPrefix("/local/search-index/") && (method == "PUT" || method == "POST") {
            let teclId = String(path.dropFirst("/local/search-index/".count)).removingPercentEncoding ?? ""
            sendStorageResult(fd: fd, StorageManager.shared.writeSearchIndex(teclId: teclId, data: body, expectedUserId: expectedAccount, expectedSessionId: expectedSession))
            return
        }

        if path == "/local/notes" && method == "GET" {
            sendStorageResult(fd: fd, StorageManager.shared.readCollection(.notes, expectedUserId: expectedAccount, expectedSessionId: expectedSession))
            return
        }

        if path.hasPrefix("/local/notes/") {
            let courId = String(path.dropFirst("/local/notes/".count)).removingPercentEncoding ?? ""
            if method == "GET" {
                sendStorageResult(fd: fd, StorageManager.shared.listNotes(courId: courId, expectedUserId: expectedAccount, expectedSessionId: expectedSession))
                return
            }
            if method == "POST" {
                guard let payload = (try? JSONSerialization.jsonObject(with: body)) as? [String: Any] else {
                    sendJSON(fd: fd, status: 400, obj: ["error": "invalid json"])
                    return
                }
                sendStorageResult(fd: fd, StorageManager.shared.createNote(courId: courId, payload: payload, expectedUserId: expectedAccount, expectedSessionId: expectedSession))
                return
            }
            if method == "PATCH" || method == "PUT" {
                guard let payload = (try? JSONSerialization.jsonObject(with: body)) as? [String: Any],
                      let noteId = payload["id"] as? String,
                      let text = payload["text"] as? String else {
                    sendJSON(fd: fd, status: 400, obj: ["error": "invalid json"])
                    return
                }
                sendStorageResult(fd: fd, StorageManager.shared.updateNote(courId: courId, noteId: noteId, text: text, expectedUserId: expectedAccount, expectedSessionId: expectedSession))
                return
            }
            if method == "DELETE" {
                let noteId = queryParam(query, name: "id")?.removingPercentEncoding ?? ""
                sendStorageResult(fd: fd, StorageManager.shared.deleteNote(courId: courId, noteId: noteId, expectedUserId: expectedAccount, expectedSessionId: expectedSession))
                return
            }
        }

        if path.hasPrefix("/local/note-image/") {
            let name = String(path.dropFirst("/local/note-image/".count)).removingPercentEncoding ?? ""
            let reqAccount = !expectedAccount.isEmpty ? expectedAccount : (queryParam(query, name: "account")?.removingPercentEncoding ?? "")
            let reqSession = !expectedSession.isEmpty ? expectedSession : (queryParam(query, name: "session")?.removingPercentEncoding ?? "")
            let resolved = StorageManager.shared.noteImageURL(fileName: name, expectedUserId: reqAccount, expectedSessionId: reqSession)
            if let err = resolved.error {
                sendStorageResult(fd: fd, err)
                return
            }
            guard let url = resolved.url, let data = try? Data(contentsOf: url) else {
                sendJSON(fd: fd, status: 404, obj: ["error": "not found"])
                return
            }
            sendRaw(fd: fd, status: 200, contentType: "image/png", body: data)
            return
        }

        if path == "/local/export-text" && method == "POST" {
            guard let obj = (try? JSONSerialization.jsonObject(with: body)) as? [String: Any],
                  let filename = obj["filename"] as? String,
                  let content = obj["content"] as? String else {
                sendJSON(fd: fd, status: 400, obj: ["error": "invalid payload"])
                return
            }
            let title = (obj["title"] as? String) ?? "导出文件"
            let saved = StorageManager.shared.saveTextFileWithPanel(defaultName: filename, content: content, title: title)
            sendJSON(fd: fd, status: 200, obj: ["saved": saved])
            return
        }

        if path == "/local/export-text-batch" && method == "POST" {
            guard let obj = (try? JSONSerialization.jsonObject(with: body)) as? [String: Any],
                  let folderName = obj["folderName"] as? String,
                  let rawFiles = obj["files"] as? [[String: Any]],
                  !rawFiles.isEmpty else {
                sendJSON(fd: fd, status: 400, obj: ["error": "invalid payload"])
                return
            }
            let files: [(name: String, content: String)] = rawFiles.compactMap { entry in
                guard let name = entry["filename"] as? String,
                      let content = entry["content"] as? String else { return nil }
                return (name, content)
            }
            guard !files.isEmpty else {
                sendJSON(fd: fd, status: 400, obj: ["error": "empty files"])
                return
            }
            let title = (obj["title"] as? String) ?? "批量导出字幕"
            let savedCount = StorageManager.shared.saveTextFilesToFolderWithPanel(
                folderName: folderName,
                files: files,
                title: title
            )
            sendJSON(fd: fd, status: 200, obj: ["savedCount": savedCount])
            return
        }

        if path == "/local/diagnostics/log" && method == "POST" {
            if let obj = (try? JSONSerialization.jsonObject(with: body)) as? [String: Any] {
                let level = (obj["level"] as? String) ?? "INFO"
                let category = (obj["category"] as? String) ?? "web"
                let message = (obj["message"] as? String) ?? ""
                if !message.isEmpty {
                    StorageManager.shared.appendDiagnosticLog(level: level, category: category, message: message)
                }
            }
            sendJSON(fd: fd, status: 200, obj: ["ok": true])
            return
        }

        if path == "/local/diagnostics/export" && method == "POST" {
            let obj = (try? JSONSerialization.jsonObject(with: body)) as? [String: Any]
            let clientSummary = (obj?["clientSummary"] as? String) ?? ""
            let clientLogs = (obj?["clientLogs"] as? String) ?? ""
            sendStorageResult(fd: fd, StorageManager.shared.exportDiagnosticsWithPanel(clientSummary: clientSummary, clientLogs: clientLogs))
            return
        }

        if path == "/local/diagnostics" && method == "DELETE" {
            sendStorageResult(fd: fd, StorageManager.shared.clearDiagnosticLogs())
            return
        }

        if path == "/local/offline/cache-dir" && method == "GET" {
            sendStorageResult(fd: fd, StorageManager.shared.getOfflineCacheDirInfo(expectedUserId: expectedAccount, expectedSessionId: expectedSession))
            return
        }

        if path == "/local/offline/cache-dir/pick" && method == "POST" {
            sendStorageResult(fd: fd, StorageManager.shared.pickCustomOfflineCacheDir(expectedUserId: expectedAccount, expectedSessionId: expectedSession))
            return
        }

        if path == "/local/offline/cache-dir/reset" && method == "POST" {
            sendStorageResult(fd: fd, StorageManager.shared.setCustomOfflineCacheDir(path: nil, expectedUserId: expectedAccount, expectedSessionId: expectedSession))
            return
        }

        if path == "/local/offline/open-folder" && method == "POST" {
            let obj = (try? JSONSerialization.jsonObject(with: body)) as? [String: Any]
            let fileName = obj?["fileName"] as? String
            sendStorageResult(fd: fd, StorageManager.shared.openOfflineFolder(fileName: fileName, expectedUserId: expectedAccount, expectedSessionId: expectedSession))
            return
        }

        if path == "/local/export-markdown" && method == "POST" {
            guard let obj = (try? JSONSerialization.jsonObject(with: body)) as? [String: Any],
                  let filename = obj["filename"] as? String,
                  let content = obj["content"] as? String else {
                sendJSON(fd: fd, status: 400, obj: ["error": "invalid payload"])
                return
            }
            let imageNames = (obj["imageNames"] as? [String]) ?? []
            sendStorageResult(fd: fd, StorageManager.shared.saveMarkdownBundleWithPanel(
                defaultName: filename,
                content: content,
                imageNames: imageNames,
                expectedUserId: expectedAccount,
                expectedSessionId: expectedSession
            ))
            return
        }

        if path == "/local/export-pdf" && method == "POST" {
            guard let obj = (try? JSONSerialization.jsonObject(with: body)) as? [String: Any],
                  let filename = obj["filename"] as? String,
                  let courseName = obj["courseName"] as? String,
                  let lectureTitle = obj["lectureTitle"] as? String,
                  let notes = obj["notes"] as? [[String: Any]] else {
                sendJSON(fd: fd, status: 400, obj: ["error": "invalid payload"])
                return
            }
            let teacherName = (obj["teacherName"] as? String) ?? ""
            sendStorageResult(fd: fd, StorageManager.shared.exportNotesPDFWithPanel(
                defaultName: filename,
                courseName: courseName,
                lectureTitle: lectureTitle,
                teacherName: teacherName,
                notes: notes,
                expectedUserId: expectedAccount,
                expectedSessionId: expectedSession
            ))
            return
        }

        if path == "/local/export-html" && method == "POST" {
            guard let obj = (try? JSONSerialization.jsonObject(with: body)) as? [String: Any],
                  let filename = obj["filename"] as? String,
                  let courseName = obj["courseName"] as? String,
                  let lectureTitle = obj["lectureTitle"] as? String,
                  let notes = obj["notes"] as? [[String: Any]] else {
                sendJSON(fd: fd, status: 400, obj: ["error": "invalid payload"])
                return
            }
            let teacherName = (obj["teacherName"] as? String) ?? ""
            sendStorageResult(fd: fd, StorageManager.shared.exportNotesHTMLWithPanel(
                defaultName: filename,
                courseName: courseName,
                lectureTitle: lectureTitle,
                teacherName: teacherName,
                notes: notes,
                expectedUserId: expectedAccount,
                expectedSessionId: expectedSession
            ))
            return
        }

        if path == "/local/download-pdf" && method == "POST" {
            guard let obj = (try? JSONSerialization.jsonObject(with: body)) as? [String: Any],
                  let urlStr = obj["url"] as? String,
                  let filename = obj["filename"] as? String else {
                sendJSON(fd: fd, status: 400, obj: ["error": "invalid payload"])
                return
            }
            sendStorageResult(fd: fd, StorageManager.shared.downloadAndSavePDF(
                urlString: urlStr,
                defaultName: filename,
                expectedUserId: expectedAccount,
                expectedSessionId: expectedSession
            ))
            return
        }

        if path == "/local/offline" && method == "GET" {
            sendStorageResult(fd: fd, StorageManager.shared.readCollection(.offline, expectedUserId: expectedAccount, expectedSessionId: expectedSession))
            return
        }

        if path == "/local/offline/download" && method == "POST" {
            guard let payload = (try? JSONSerialization.jsonObject(with: body)) as? [String: Any] else {
                sendJSON(fd: fd, status: 400, obj: ["error": "invalid offline request"])
                return
            }
            sendStorageResult(fd: fd, StorageManager.shared.startOfflineDownload(payload: payload, expectedUserId: expectedAccount, expectedSessionId: expectedSession))
            return
        }

        if path == "/local/offline/pause" && method == "POST" {
            guard let payload = (try? JSONSerialization.jsonObject(with: body)) as? [String: Any],
                  let courId = payload["courId"] as? String else {
                sendJSON(fd: fd, status: 400, obj: ["error": "invalid payload"])
                return
            }
            sendStorageResult(fd: fd, StorageManager.shared.pauseOffline(courId: courId, expectedUserId: expectedAccount, expectedSessionId: expectedSession))
            return
        }

        if path == "/local/offline/resume" && method == "POST" {
            guard let payload = (try? JSONSerialization.jsonObject(with: body)) as? [String: Any],
                  let courId = payload["courId"] as? String else {
                sendJSON(fd: fd, status: 400, obj: ["error": "invalid payload"])
                return
            }
            sendStorageResult(fd: fd, StorageManager.shared.resumeOffline(courId: courId, expectedUserId: expectedAccount, expectedSessionId: expectedSession))
            return
        }

        if path == "/local/offline/retry" && method == "POST" {
            guard let payload = (try? JSONSerialization.jsonObject(with: body)) as? [String: Any],
                  let courId = payload["courId"] as? String else {
                sendJSON(fd: fd, status: 400, obj: ["error": "invalid payload"])
                return
            }
            sendStorageResult(fd: fd, StorageManager.shared.retryOffline(courId: courId, expectedUserId: expectedAccount, expectedSessionId: expectedSession))
            return
        }

        if path.hasPrefix("/local/offline/") && method == "DELETE" {
            let courId = String(path.dropFirst("/local/offline/".count)).removingPercentEncoding ?? ""
            sendStorageResult(fd: fd, StorageManager.shared.deleteOffline(courId: courId, expectedUserId: expectedAccount, expectedSessionId: expectedSession))
            return
        }

        if path.hasPrefix("/local/offline-video/") {
            let fileName = String(path.dropFirst("/local/offline-video/".count)).removingPercentEncoding ?? ""
            let reqAccount = !expectedAccount.isEmpty ? expectedAccount : (queryParam(query, name: "account")?.removingPercentEncoding ?? "")
            let reqSession = !expectedSession.isEmpty ? expectedSession : (queryParam(query, name: "session")?.removingPercentEncoding ?? "")
            let resolved = StorageManager.shared.offlineVideoURL(fileName: fileName, expectedUserId: reqAccount, expectedSessionId: reqSession)
            if let err = resolved.error {
                sendStorageResult(fd: fd, err)
                return
            }
            guard let fileURL = resolved.url else {
                sendJSON(fd: fd, status: 404, obj: ["error": "video not found"])
                return
            }
            serveLocalVideoWithRange(fd: fd, fileURL: fileURL, rangeHeader: headers["range"])
            return
        }

        sendJSON(fd: fd, status: 404, obj: ["error": "unknown local endpoint"])
    }

    private func serveLocalVideoWithRange(fd: Int32, fileURL: URL, rangeHeader: String?) {
        guard let attrs = try? FileManager.default.attributesOfItem(atPath: fileURL.path),
              let fileSize = attrs[.size] as? Int64,
              let handle = try? FileHandle(forReadingFrom: fileURL) else {
            sendJSON(fd: fd, status: 500, obj: ["error": "failed to read file"])
            return
        }
        defer { try? handle.close() }

        var start: Int64 = 0
        var end: Int64 = max(0, fileSize - 1)
        var status = 200

        if let r = rangeHeader, r.lowercased().hasPrefix("bytes=") {
            let spec = r.dropFirst(6).split(separator: ",", maxSplits: 1).first.map(String.init) ?? ""
            let bounds = spec.split(separator: "-", maxSplits: 1, omittingEmptySubsequences: false)
            if bounds.count == 2 {
                if let s = Int64(bounds[0]) { start = max(0, min(fileSize - 1, s)) }
                if let e = Int64(bounds[1]) { end = max(start, min(fileSize - 1, e)) }
                status = 206
            }
        }

        let contentLength = max(0, end - start + 1)
        var header = "HTTP/1.1 \(status) \(status == 206 ? "Partial Content" : "OK")\r\n"
        header += "Content-Type: video/mp4\r\n"
        header += "Cache-Control: no-store\r\n"
        header += "Accept-Ranges: bytes\r\n"
        header += "Content-Length: \(contentLength)\r\n"
        if status == 206 {
            header += "Content-Range: bytes \(start)-\(end)/\(fileSize)\r\n"
        }
        header += "Connection: close\r\n\r\n"

        guard writeAll(fd, data: Data(header.utf8)) else { return }

        try? handle.seek(toOffset: UInt64(start))
        var remaining = contentLength
        let chunkSize = 64 * 1024
        while remaining > 0 {
            let toRead = Int(min(Int64(chunkSize), remaining))
            guard let chunk = try? handle.read(upToCount: toRead), !chunk.isEmpty else { break }
            if !writeAll(fd, data: chunk) { break }
            remaining -= Int64(chunk.count)
        }
    }

    // MARK: - Static SPA Bundle
    private func handleStatic(fd: Int32, path: String) {
        let rel = path == "/" ? "index.html" : String(path.dropFirst())
        let rootURL = webRoot.standardizedFileURL
        let rootPath = rootURL.path
        let rootPrefix = rootPath.hasSuffix("/") ? rootPath : rootPath + "/"
        let candidate = rootURL.appendingPathComponent(rel).standardizedFileURL
        guard candidate.path == rootPath || candidate.path.hasPrefix(rootPrefix) else {
            sendJSON(fd: fd, status: 403, obj: ["error": "forbidden"])
            return
        }

        var isDir: ObjCBool = false
        let finalURL: URL
        if FileManager.default.fileExists(atPath: candidate.path, isDirectory: &isDir), !isDir.boolValue {
            finalURL = candidate
        } else {
            finalURL = webRoot.appendingPathComponent("index.html")
        }

        guard let data = try? Data(contentsOf: finalURL) else {
            sendJSON(fd: fd, status: 404, obj: ["error": "not found"])
            return
        }
        sendRaw(fd: fd, status: 200, contentType: mimeType(for: finalURL.pathExtension), body: data)
    }

    private func mimeType(for ext: String) -> String {
        switch ext.lowercased() {
        case "html": return "text/html; charset=utf-8"
        case "js", "mjs": return "application/javascript; charset=utf-8"
        case "css": return "text/css; charset=utf-8"
        case "svg": return "image/svg+xml"
        case "png": return "image/png"
        case "jpg", "jpeg": return "image/jpeg"
        case "json": return "application/json; charset=utf-8"
        case "woff2": return "font/woff2"
        default: return "application/octet-stream"
        }
    }

    // MARK: - HTTP Parsing & Writing
    private struct HTTPRequest {
        var method: String
        var target: String
        var headers: [String: String]
        var body: Data
    }

    private enum ReadRequestResult {
        case ok(HTTPRequest)
        case payloadTooLarge
        case failed
    }

    private func readHTTPRequest(_ fd: Int32) -> ReadRequestResult {
        var buffer = Data()
        var temp = [UInt8](repeating: 0, count: 16384)
        let separator = Data("\r\n\r\n".utf8)
        var headerEnd: Range<Data.Index>?

        while headerEnd == nil {
            let n = Darwin.read(fd, &temp, temp.count)
            if n <= 0 { return .failed }
            buffer.append(temp, count: n)
            headerEnd = buffer.range(of: separator)
            if buffer.count > 1024 * 1024 { return .failed }
        }

        guard let range = headerEnd else { return .failed }
        let headerData = buffer.subdata(in: 0..<range.lowerBound)
        var body = buffer.subdata(in: range.upperBound..<buffer.count)

        guard let headerText = String(data: headerData, encoding: .utf8) else { return .failed }
        let lines = headerText.components(separatedBy: "\r\n")
        guard let requestLine = lines.first else { return .failed }
        let reqParts = requestLine.split(separator: " ", maxSplits: 2)
        guard reqParts.count >= 2 else { return .failed }

        let method = String(reqParts[0]).uppercased()
        let target = String(reqParts[1])
        var headers: [String: String] = [:]
        for line in lines.dropFirst() {
            if let colon = line.firstIndex(of: ":") {
                let k = line[..<colon].trimmingCharacters(in: .whitespaces).lowercased()
                let v = line[line.index(after: colon)...].trimmingCharacters(in: .whitespaces)
                headers[k] = v
            }
        }

        let maxBody = Self.maxRequestBodyBytes
        if let rawCl = headers["content-length"]?.trimmingCharacters(in: .whitespaces), !rawCl.isEmpty {
            if let cl = UInt64(rawCl) {
                if cl > UInt64(maxBody) {
                    return .payloadTooLarge
                }
                let targetLen = Int(cl)
                if body.count > maxBody {
                    return .payloadTooLarge
                }
                while body.count < targetLen {
                    let n = Darwin.read(fd, &temp, min(temp.count, targetLen - body.count))
                    if n <= 0 { break }
                    body.append(temp, count: n)
                }
            } else if rawCl.allSatisfy({ $0.isNumber }) {
                return .payloadTooLarge
            }
        }
        if body.count > maxBody {
            return .payloadTooLarge
        }

        return .ok(HTTPRequest(method: method, target: target, headers: headers, body: body))
    }

    private func queryParam(_ query: String, name: String) -> String? {
        for pair in query.split(separator: "&") {
            let kv = pair.split(separator: "=", maxSplits: 1)
            if kv.count == 2 && String(kv[0]) == name {
                return String(kv[1])
            }
        }
        return nil
    }

    private func sendJSON(fd: Int32, status: Int, obj: [String: Any]) {
        let data = (try? JSONSerialization.data(withJSONObject: obj)) ?? Data("{}".utf8)
        sendRaw(fd: fd, status: status, contentType: "application/json; charset=utf-8", body: data)
    }

    private func sendRaw(fd: Int32, status: Int, contentType: String, body: Data) {
        let reason: String
        switch status {
        case 200: reason = "OK"
        case 206: reason = "Partial Content"
        case 400: reason = "Bad Request"
        case 401: reason = "Unauthorized"
        case 403: reason = "Forbidden"
        case 404: reason = "Not Found"
        case 409: reason = "Conflict"
        case 413: reason = "Payload Too Large"
        case 422: reason = "Unprocessable Entity"
        case 500: reason = "Internal Server Error"
        case 502: reason = "Bad Gateway"
        default: reason = "Error"
        }
        var header = "HTTP/1.1 \(status) \(reason)\r\n"
        header += "Content-Type: \(contentType)\r\n"
        header += "Content-Length: \(body.count)\r\n"
        header += "Cache-Control: no-store\r\n"
        header += "Connection: close\r\n\r\n"
        guard writeAll(fd, data: Data(header.utf8)) else { return }
        if !body.isEmpty {
            _ = writeAll(fd, data: body)
        }
    }
}

private func writeAll(_ fd: Int32, data: Data) -> Bool {
    return data.withUnsafeBytes { rawBuf in
        guard let ptr = rawBuf.baseAddress?.assumingMemoryBound(to: UInt8.self) else { return true }
        var sent = 0
        while sent < data.count {
            let n = Darwin.send(fd, ptr.advanced(by: sent), data.count - sent, 0)
            if n <= 0 { return false }
            sent += n
        }
        return true
    }
}

private final class NoRedirectDelegate: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(nil)
    }
}

private final class MediaStreamHandler {
    private let clientFD: Int32
    private let sem = DispatchSemaphore(value: 0)
    private let stateLock = NSLock()
    private var headerSent = false
    private var aborted = false
    private var signaled = false

    init(clientFD: Int32) {
        self.clientFD = clientFD
    }

    @discardableResult
    func wait(timeout seconds: TimeInterval) -> Bool {
        let res = sem.wait(timeout: .now() + seconds)
        return res == .success
    }

    private func finish() {
        stateLock.lock()
        let shouldSignal = !signaled
        signaled = true
        stateLock.unlock()
        if shouldSignal {
            sem.signal()
        }
    }

    func handleResponse(_ response: URLResponse, completionHandler: @escaping (URLSession.ResponseDisposition) -> Void) {
        if let http = response as? HTTPURLResponse {
            let status = http.statusCode
            let reason = status == 206 ? "Partial Content" : (status == 200 ? "OK" : "Status")
            var hdr = "HTTP/1.1 \(status) \(reason)\r\n"
            hdr += "Content-Type: \(http.value(forHTTPHeaderField: "Content-Type") ?? "video/mp4")\r\n"
            if let cl = http.value(forHTTPHeaderField: "Content-Length") {
                hdr += "Content-Length: \(cl)\r\n"
            }
            if let cr = http.value(forHTTPHeaderField: "Content-Range") {
                hdr += "Content-Range: \(cr)\r\n"
            }
            hdr += "Accept-Ranges: \(http.value(forHTTPHeaderField: "Accept-Ranges") ?? "bytes")\r\n"
            hdr += "Cache-Control: no-store\r\n"
            hdr += "Connection: close\r\n\r\n"

            headerSent = true
            if !writeAll(clientFD, data: Data(hdr.utf8)) {
                aborted = true
                completionHandler(.cancel)
                return
            }
        }
        completionHandler(.allow)
    }

    func handleData(_ data: Data, task: URLSessionDataTask) {
        guard !aborted else {
            task.cancel()
            return
        }
        if !writeAll(clientFD, data: data) {
            aborted = true
            task.cancel()
        }
    }

    func handleComplete(error: Error?) {
        if !headerSent && !aborted {
            let body = Data("{\"error\":\"stream failed\"}".utf8)
            let hdr = "HTTP/1.1 502 Bad Gateway\r\nContent-Type: application/json\r\nContent-Length: \(body.count)\r\nConnection: close\r\n\r\n"
            _ = writeAll(clientFD, data: Data(hdr.utf8))
            _ = writeAll(clientFD, data: body)
        }
        finish()
    }
}

private final class MediaProxyRouter: NSObject, URLSessionDataDelegate {
    private let lock = NSLock()
    private var handlers: [Int: MediaStreamHandler] = [:]

    func register(taskId: Int, handler: MediaStreamHandler) {
        lock.lock()
        handlers[taskId] = handler
        lock.unlock()
    }

    func remove(taskId: Int) {
        lock.lock()
        handlers.removeValue(forKey: taskId)
        lock.unlock()
    }

    private func handler(for taskId: Int) -> MediaStreamHandler? {
        lock.lock()
        defer { lock.unlock() }
        return handlers[taskId]
    }

    private func takeHandler(for taskId: Int) -> MediaStreamHandler? {
        lock.lock()
        defer { lock.unlock() }
        return handlers.removeValue(forKey: taskId)
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse, completionHandler: @escaping (URLSession.ResponseDisposition) -> Void) {
        guard let h = handler(for: dataTask.taskIdentifier) else {
            completionHandler(.cancel)
            return
        }
        h.handleResponse(response, completionHandler: completionHandler)
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        guard let h = handler(for: dataTask.taskIdentifier) else {
            dataTask.cancel()
            return
        }
        h.handleData(data, task: dataTask)
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        let h = takeHandler(for: task.taskIdentifier)
        h?.handleComplete(error: error)
    }
}
