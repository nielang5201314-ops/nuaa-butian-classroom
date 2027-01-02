import CryptoKit
import Darwin
import Foundation

/// Embedded POSIX socket HTTP/1.1 server bound strictly to 127.0.0.1:0.
/// Handles:
///   - Static SPA bundle from Contents/Resources/web/
///   - /api/* authenticated proxy to https://ft.nuaa.edu.cn/jy-application-resourcemanage/*
///   - /media?url=... streaming HTTP Range proxy to *.nuaa.edu.cn (zero full-file RAM buffering!)
///   - /local/* persistence APIs (prefs, notes, screenshots, markdown export, offline cache)
final class LocalServer {
    private(set) var port: UInt16 = 0
    private let stateLock = NSLock()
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
    private let mediaPreloadCache = MediaPreloadCache()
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
        stateLock.lock()
        listenFD = fd
        running = true
        stateLock.unlock()

        acceptQueue.async { [weak self] in
            self?.acceptLoop()
        }
        return port
    }

    func stop() {
        stateLock.lock()
        running = false
        let fd = listenFD
        listenFD = -1
        stateLock.unlock()
        if fd >= 0 {
            Darwin.close(fd)
        }
        sessionLock.lock()
        let a = _apiSession
        let m = _mediaSession
        _apiSession = nil
        _mediaSession = nil
        sessionLock.unlock()
        a?.invalidateAndCancel()
        m?.invalidateAndCancel()
        mediaPreloadCache.shutdown()
    }

    private func acceptLoop() {
        while true {
            stateLock.lock()
            let active = running
            let fd = listenFD
            stateLock.unlock()
            guard active && fd >= 0 else { break }

            var clientAddr = sockaddr_in()
            var clientLen = socklen_t(MemoryLayout<sockaddr_in>.size)
            let clientFD = withUnsafeMutablePointer(to: &clientAddr) {
                $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                    Darwin.accept(fd, $0, &clientLen)
                }
            }
            if clientFD < 0 {
                stateLock.lock()
                let stillRunning = running
                stateLock.unlock()
                if !stillRunning { break }
                continue
            }
            // Prevent SIGPIPE when video element cancels a Range request mid-stream
            var noSigPipe: Int32 = 1
            setsockopt(clientFD, SOL_SOCKET, SO_NOSIGPIPE, &noSigPipe, socklen_t(MemoryLayout<Int32>.size))
            // Disable Nagle algorithm for lower latency on loopback Range headers
            var noDelay: Int32 = 1
            setsockopt(clientFD, IPPROTO_TCP, TCP_NODELAY, &noDelay, socklen_t(MemoryLayout<Int32>.size))
            // Guard against stalled clients pinning workerQueue threads indefinitely
            var recvTimeout = timeval(tv_sec: 15, tv_usec: 0)
            setsockopt(clientFD, SOL_SOCKET, SO_RCVTIMEO, &recvTimeout, socklen_t(MemoryLayout<timeval>.size))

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
        } else if path == "/media" || path == "/media.mp4" || path == "/media.m3u8" {
            guard isAuthorized(headers: request.headers, query: query, allowQueryToken: true) else {
                sendJSON(fd: fd, status: 403, obj: ["error": "未授权的本地请求", "errorCode": "unauthorized_local"])
                return
            }
            handleMediaStream(fd: fd, method: request.method, requestPath: path, query: query, headers: request.headers)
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
        let lowerSub = subPath.lowercased()
        let decodedSub = subPath.removingPercentEncoding?.lowercased() ?? lowerSub
        if subPath.contains("\\") || lowerSub.contains("%2e") || lowerSub.contains("..") || decodedSub.contains("..") || decodedSub.contains("\\") {
            sendJSON(fd: fd, status: 400, obj: ["error": "invalid api path"])
            return
        }
        var urlString = "https://ft.nuaa.edu.cn/jy-application-resourcemanage\(subPath)"
        if !query.isEmpty { urlString += "?\(query)" }
        guard let url = URL(string: urlString),
              url.host?.lowercased() == "ft.nuaa.edu.cn",
              url.standardized.path.hasPrefix("/jy-application-resourcemanage/") else {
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
        let resultLock = NSLock()
        var outData = Data()
        var outResp: HTTPURLResponse?
        var outErr: Error?

        let task = session.dataTask(with: req) { data, resp, err in
            resultLock.lock()
            outData = data ?? Data()
            outResp = resp as? HTTPURLResponse
            outErr = err
            resultLock.unlock()
            sem.signal()
        }
        task.resume()
        guard sem.wait(timeout: .now() + 30) == .success else {
            task.cancel()
            StorageManager.shared.appendDiagnosticLog(level: "ERROR", category: "api-proxy", message: "\(method) \(path) timed out")
            sendJSON(fd: fd, status: 504, obj: ["error": "upstream timeout"])
            return
        }
        resultLock.lock()
        let finalData = outData
        let finalResp = outResp
        let finalErr = outErr
        resultLock.unlock()

        if let err = finalErr {
            StorageManager.shared.appendDiagnosticLog(level: "ERROR", category: "api-proxy", message: "\(method) \(path) failed: \(err.localizedDescription)")
            sendJSON(fd: fd, status: 502, obj: ["error": err.localizedDescription])
            return
        }

        guard let http = finalResp else {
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
        sendRaw(fd: fd, status: http.statusCode, contentType: ct, body: finalData)
    }

    // MARK: - Streaming Media Proxy (/media?url=...)
    private func handleMediaStream(fd: Int32, method: String, requestPath: String = "/media", query: String, headers: [String: String]) {
        guard let encoded = queryParam(query, name: "url"),
              let decoded = encoded.removingPercentEncoding,
              let url = URL(string: decoded),
              StorageManager.isAllowedNuaaURL(url) else {
            sendJSON(fd: fd, status: 403, obj: ["error": "disallowed media url"])
            return
        }

        let isHead = (method == "HEAD")
        let isPreview = queryParam(query, name: "preview") == "1"
        let rangeHdr = headers["range"]
        let parsedRange = MediaPreloadCache.parseByteRange(rangeHdr)
        if !isHead {
            if !isPreview {
                mediaPreloadCache.notePlaybackRead(url: url, offset: parsedRange?.start ?? 0)
            }
            if let r = parsedRange,
               mediaPreloadCache.serveCachedRange(url: url, start: r.start, requestedEnd: r.end, to: fd) {
                return
            }
        }

        var req = URLRequest(url: url)
        req.httpMethod = isHead ? "HEAD" : "GET"
        req.timeoutInterval = 30
        req.setValue("https://ft.nuaa.edu.cn/", forHTTPHeaderField: "Referer")
        if let range = rangeHdr {
            req.setValue(range, forHTTPHeaderField: "Range")
        }
        if let cookie = CookieStore.shared.header(for: url) {
            req.setValue(cookie, forHTTPHeaderField: "Cookie")
        }

        let cache = self.mediaPreloadCache
        let handler = MediaStreamHandler(clientFD: fd, upstreamURL: url, requestPath: requestPath) { totalLength, contentType in
            cache.updateMetadata(url: url, totalLength: totalLength, contentType: contentType)
        }
        let session = self.mediaSession
        let task = session.dataTask(with: req)
        mediaRouter.register(taskId: task.taskIdentifier, handler: handler)
        task.resume()
        if !handler.wait(timeout: 600) {
            handler.abort()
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
                let prevUser = StorageManager.shared.getAccountState()["activeUserId"] as? String
                let state = StorageManager.shared.setActiveAccount(
                    userId: userId,
                    userName: userName,
                    orgaName: orgaName,
                    persistLastActive: persistLastActive,
                    clearLastActive: clearLastActive
                )
                let nextUser = state["activeUserId"] as? String
                if prevUser != nextUser {
                    mediaPreloadCache.clearAll()
                }
                sendJSON(fd: fd, status: state["error"] == nil ? 200 : 500, obj: state)
                return
            }
        }

        if path == "/local/media/preload" && method == "POST" {
            guard let obj = (try? JSONSerialization.jsonObject(with: body)) as? [String: Any] else {
                sendJSON(fd: fd, status: 400, obj: ["error": "invalid json"])
                return
            }
            let enabled = (obj["enabled"] as? Bool) ?? true
            let rawList = (obj["urls"] as? [String]) ?? []
            let allowed = rawList.compactMap { raw -> URL? in
                guard let u = URL(string: raw),
                      StorageManager.isAllowedNuaaURL(u),
                      !u.path.lowercased().hasSuffix(".m3u8") else {
                    return nil
                }
                return u
            }
            mediaPreloadCache.configure(urls: allowed, enabled: enabled)
            sendJSON(fd: fd, status: 200, obj: ["ok": true, "count": allowed.count, "enabled": enabled])
            return
        }

        if path == "/local/media/preload-status" && method == "GET" {
            guard let encoded = queryParam(query, name: "url"),
                  let decoded = encoded.removingPercentEncoding,
                  let url = URL(string: decoded),
                  StorageManager.isAllowedNuaaURL(url) else {
                sendJSON(fd: fd, status: 400, obj: ["error": "invalid url"])
                return
            }
            sendJSON(fd: fd, status: 200, obj: mediaPreloadCache.status(for: url))
            return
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
            sendStorageResult(fd: fd, StorageManager.shared.resumeOffline(
                courId: courId,
                primaryUrl: payload["primaryUrl"] as? String,
                secondaryUrl: payload["secondaryUrl"] as? String,
                audioUrl: payload["teacherAudioUrl"] as? String,
                expectedUserId: expectedAccount,
                expectedSessionId: expectedSession
            ))
            return
        }

        if path == "/local/offline/retry" && method == "POST" {
            guard let payload = (try? JSONSerialization.jsonObject(with: body)) as? [String: Any],
                  let courId = payload["courId"] as? String else {
                sendJSON(fd: fd, status: 400, obj: ["error": "invalid payload"])
                return
            }
            sendStorageResult(fd: fd, StorageManager.shared.retryOffline(
                courId: courId,
                primaryUrl: payload["primaryUrl"] as? String,
                secondaryUrl: payload["secondaryUrl"] as? String,
                audioUrl: payload["teacherAudioUrl"] as? String,
                expectedUserId: expectedAccount,
                expectedSessionId: expectedSession
            ))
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
            serveLocalVideoWithRange(fd: fd, fileURL: fileURL, rangeHeader: headers["range"], isHead: method == "HEAD")
            return
        }

        sendJSON(fd: fd, status: 404, obj: ["error": "unknown local endpoint"])
    }

    private func serveLocalVideoWithRange(fd: Int32, fileURL: URL, rangeHeader: String?, isHead: Bool = false) {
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

        if let r = rangeHeader?.trimmingCharacters(in: .whitespaces), r.lowercased().hasPrefix("bytes=") {
            if fileSize <= 0 {
                let hdr = "HTTP/1.1 416 Range Not Satisfiable\r\nContent-Range: bytes */0\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                _ = writeAll(fd, data: Data(hdr.utf8))
                return
            }
            let spec = r.dropFirst(6).split(separator: ",", maxSplits: 1).first.map { $0.trimmingCharacters(in: .whitespaces) } ?? ""
            let bounds = spec.split(separator: "-", maxSplits: 1, omittingEmptySubsequences: false)
            if bounds.count == 2 {
                let startStr = bounds[0].trimmingCharacters(in: .whitespaces)
                let endStr = bounds[1].trimmingCharacters(in: .whitespaces)
                if startStr.isEmpty {
                    // Suffix range: bytes=-N
                    guard let suffixLen = Int64(endStr), suffixLen > 0 else {
                        let hdr = "HTTP/1.1 416 Range Not Satisfiable\r\nContent-Range: bytes */\(fileSize)\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                        _ = writeAll(fd, data: Data(hdr.utf8))
                        return
                    }
                    start = max(0, fileSize - suffixLen)
                    end = fileSize - 1
                    status = 206
                } else {
                    guard let s = Int64(startStr), s >= 0, s < fileSize else {
                        let hdr = "HTTP/1.1 416 Range Not Satisfiable\r\nContent-Range: bytes */\(fileSize)\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                        _ = writeAll(fd, data: Data(hdr.utf8))
                        return
                    }
                    start = s
                    if endStr.isEmpty {
                        end = fileSize - 1
                    } else if let e = Int64(endStr), e >= start {
                        end = min(fileSize - 1, e)
                    } else {
                        let hdr = "HTTP/1.1 416 Range Not Satisfiable\r\nContent-Range: bytes */\(fileSize)\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                        _ = writeAll(fd, data: Data(hdr.utf8))
                        return
                    }
                    status = 206
                }
            }
        }

        let contentLength: Int64 = fileSize <= 0 ? 0 : max(0, end - start + 1)
        var header = "HTTP/1.1 \(status) \(status == 206 ? "Partial Content" : "OK")\r\n"
        header += "Content-Type: video/mp4\r\n"
        header += "Cache-Control: no-store\r\n"
        header += "Accept-Ranges: bytes\r\n"
        header += "Content-Length: \(contentLength)\r\n"
        if status == 206 {
            header += "Content-Range: bytes \(start)-\(end)/\(fileSize)\r\n"
        }
        header += "Connection: close\r\n\r\n"

        guard writeAll(fd, data: Data(header.utf8)), !isHead else { return }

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
        let rootURL = webRoot.resolvingSymlinksInPath().standardizedFileURL
        let rootPath = rootURL.path
        let rootPrefix = rootPath.hasSuffix("/") ? rootPath : rootPath + "/"
        let candidate = rootURL.appendingPathComponent(rel).resolvingSymlinksInPath().standardizedFileURL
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
                    if n <= 0 { return .failed }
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

private func sanitizeHeaderValue(_ raw: String) -> String {
    return raw.replacingOccurrences(of: "\r", with: "").replacingOccurrences(of: "\n", with: "")
}

private func normalizedMediaContentType(raw: String?, upstreamURL: URL, requestPath: String = "/media") -> String {
    let trimmed = sanitizeHeaderValue((raw ?? "").trimmingCharacters(in: .whitespacesAndNewlines))
    let lower = trimmed.lowercased()
    if trimmed.isEmpty || lower == "application/octet-stream" || lower.hasPrefix("application/octet-stream;") {
        let isHls = upstreamURL.path.lowercased().hasSuffix(".m3u8") || requestPath.lowercased().hasSuffix(".m3u8")
        return isHls ? "application/vnd.apple.mpegurl" : "video/mp4"
    }
    return trimmed
}

private final class MediaStreamHandler {
    private let clientFD: Int32
    private let upstreamURL: URL?
    private let requestPath: String
    private let onMetadata: ((Int64, String) -> Void)?
    private let sem = DispatchSemaphore(value: 0)
    private let stateLock = NSLock()
    private var headerSent = false
    private var aborted = false
    private var signaled = false

    init(clientFD: Int32, upstreamURL: URL? = nil, requestPath: String = "/media", onMetadata: ((Int64, String) -> Void)? = nil) {
        self.clientFD = clientFD
        self.upstreamURL = upstreamURL
        self.requestPath = requestPath
        self.onMetadata = onMetadata
    }

    @discardableResult
    func wait(timeout seconds: TimeInterval) -> Bool {
        let res = sem.wait(timeout: .now() + seconds)
        return res == .success
    }

    func abort() {
        stateLock.lock()
        aborted = true
        stateLock.unlock()
        finish()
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
            let rawContentType = http.value(forHTTPHeaderField: "Content-Type")
            let contentType = upstreamURL.map { normalizedMediaContentType(raw: rawContentType, upstreamURL: $0, requestPath: requestPath) } ?? sanitizeHeaderValue(rawContentType ?? "video/mp4")
            var hdr = "HTTP/1.1 \(status) \(reason)\r\n"
            hdr += "Content-Type: \(contentType)\r\n"
            let clStr = http.value(forHTTPHeaderField: "Content-Length").map(sanitizeHeaderValue)
            if let cl = clStr {
                hdr += "Content-Length: \(cl)\r\n"
            }
            let crStr = http.value(forHTTPHeaderField: "Content-Range").map(sanitizeHeaderValue)
            if let cr = crStr {
                hdr += "Content-Range: \(cr)\r\n"
            }
            let arStr = sanitizeHeaderValue(http.value(forHTTPHeaderField: "Accept-Ranges") ?? "bytes")
            hdr += "Accept-Ranges: \(arStr)\r\n"
            hdr += "Cache-Control: no-store\r\n"
            hdr += "Connection: close\r\n\r\n"

            if let onMetadata = onMetadata {
                var totalLen: Int64 = 0
                if let cr = crStr, let slash = cr.lastIndex(of: "/"),
                   let parsed = Int64(cr[cr.index(after: slash)...].trimmingCharacters(in: .whitespaces)),
                   parsed > 0 {
                    totalLen = parsed
                } else if status == 200, let cl = clStr, let parsed = Int64(cl), parsed > 0 {
                    totalLen = parsed
                }
                if totalLen > 0 && !contentType.lowercased().contains("text/html") && !contentType.lowercased().contains("mpegurl") {
                    onMetadata(totalLen, contentType)
                }
            }

            stateLock.lock()
            if aborted {
                stateLock.unlock()
                completionHandler(.cancel)
                return
            }
            headerSent = true
            let ok = writeAll(clientFD, data: Data(hdr.utf8))
            if !ok { aborted = true }
            stateLock.unlock()
            if !ok {
                completionHandler(.cancel)
                return
            }
        }
        completionHandler(.allow)
    }

    func handleData(_ data: Data, task: URLSessionDataTask) {
        stateLock.lock()
        if aborted {
            stateLock.unlock()
            task.cancel()
            return
        }
        let ok = writeAll(clientFD, data: data)
        if !ok { aborted = true }
        stateLock.unlock()
        if !ok {
            task.cancel()
        }
    }

    func handleComplete(error: Error?) {
        stateLock.lock()
        let needFallback = !headerSent && !aborted
        if needFallback {
            let body = Data("{\"error\":\"stream failed\"}".utf8)
            let hdr = "HTTP/1.1 502 Bad Gateway\r\nContent-Type: application/json\r\nContent-Length: \(body.count)\r\nConnection: close\r\n\r\n"
            _ = writeAll(clientFD, data: Data(hdr.utf8))
            _ = writeAll(clientFD, data: body)
            headerSent = true
        }
        stateLock.unlock()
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

/// Thread-safe 2 MB chunked disk read-ahead cache for online MP4 playback.
/// Prefetches up to 64 MB ahead of the current playback read offset (capped at 512 MB total)
/// so seeking and continuous playback feel instantaneous without full-file RAM buffering.
final class MediaPreloadCache {
    static let chunkSize: Int64 = 2 * 1024 * 1024
    static let readAheadBytes: Int64 = 64 * 1024 * 1024
    static let maxTotalBytes: Int64 = 512 * 1024 * 1024
    static let maxServeSpanBytes: Int64 = 4 * 1024 * 1024

    private struct ChunkEntry {
        let key: String
        let chunkIndex: Int64
        let size: Int64
        var lastAccess: CFAbsoluteTime
        let fileURL: URL
    }

    private struct StreamMeta {
        var url: URL
        let key: String
        var totalLength: Int64 = 0
        var contentType: String = "video/mp4"
        var anchorOffset: Int64 = 0
        var chunks: [Int64: ChunkEntry] = [:]
    }

    private let lock = NSLock()
    private let cacheDir: URL
    private let queue = DispatchQueue(label: "edu.nuaa.feitian.media-preload", qos: .utility)
    private lazy var session: URLSession = {
        let cfg = URLSessionConfiguration.ephemeral
        cfg.httpMaximumConnectionsPerHost = 2
        cfg.timeoutIntervalForRequest = 20
        cfg.timeoutIntervalForResource = 60
        cfg.requestCachePolicy = .reloadIgnoringLocalCacheData
        return URLSession(configuration: cfg, delegate: NoRedirectDelegate(), delegateQueue: nil)
    }()

    private var enabled = false
    private var activeKeys: [String] = []
    private var streams: [String: StreamMeta] = [:]
    private var totalCachedBytes: Int64 = 0
    private var inFlightChunk: String?
    private var inFlightTask: URLSessionDataTask?
    private var scheduling = false
    private var epoch: UInt64 = 0

    init() {
        cacheDir = FileManager.default.temporaryDirectory.appendingPathComponent("feitian_media_preload", isDirectory: true)
        try? FileManager.default.removeItem(at: cacheDir)
        try? FileManager.default.createDirectory(at: cacheDir, withIntermediateDirectories: true)
    }

    static func parseByteRange(_ header: String?) -> (start: Int64, end: Int64?)? {
        guard let raw = header?.trimmingCharacters(in: .whitespacesAndNewlines),
              raw.lowercased().hasPrefix("bytes=") else {
            return nil
        }
        let spec = raw.dropFirst(6).trimmingCharacters(in: .whitespaces)
        // Reject multi-range requests
        if spec.contains(",") { return nil }
        let parts = spec.split(separator: "-", maxSplits: 1, omittingEmptySubsequences: false)
        guard parts.count == 2 else { return nil }
        guard !parts[0].isEmpty, let start = Int64(parts[0]), start >= 0 else {
            return nil
        }
        if parts[1].isEmpty {
            return (start, nil)
        }
        guard let end = Int64(parts[1]), end >= start else {
            return nil
        }
        return (start, end)
    }

    private func keyForURL(_ url: URL) -> String {
        let digest = SHA256.hash(data: Data(url.absoluteString.utf8))
        return digest.prefix(16).map { String(format: "%02x", $0) }.joined()
    }

    private func chunkFileURL(key: String, index: Int64) -> URL {
        return cacheDir.appendingPathComponent("\(key)_\(index).chk")
    }

    func configure(urls: [URL], enabled: Bool) {
        var taskToCancel: URLSessionDataTask?
        lock.lock()
        self.enabled = enabled
        var nextKeys: [String] = []
        for u in urls where StorageManager.isAllowedNuaaURL(u) {
            let k = keyForURL(u)
            if !nextKeys.contains(k) {
                nextKeys.append(k)
            }
            if streams[k] == nil {
                streams[k] = StreamMeta(url: u, key: k)
            } else {
                streams[k]?.url = u
            }
        }
        activeKeys = enabled ? nextKeys : []
        if let cur = inFlightChunk {
            let stillWanted = activeKeys.contains { cur.hasPrefix("\($0)_") }
            if !stillWanted {
                taskToCancel = inFlightTask
                inFlightTask = nil
                inFlightChunk = nil
            }
        }
        lock.unlock()
        taskToCancel?.cancel()
        if enabled && !nextKeys.isEmpty {
            scheduleNextPrefetch()
        }
    }

    func notePlaybackRead(url: URL, offset: Int64) {
        let k = keyForURL(url)
        lock.lock()
        if streams[k] == nil {
            streams[k] = StreamMeta(url: url, key: k)
        }
        streams[k]?.anchorOffset = max(0, offset)
        let shouldWake = enabled && activeKeys.contains(k)
        lock.unlock()
        if shouldWake {
            scheduleNextPrefetch()
        }
    }

    func updateMetadata(url: URL, totalLength: Int64, contentType: String) {
        guard totalLength > 0 else { return }
        let k = keyForURL(url)
        lock.lock()
        if streams[k] == nil {
            streams[k] = StreamMeta(url: url, key: k)
        }
        streams[k]?.totalLength = totalLength
        streams[k]?.contentType = contentType
        let shouldWake = enabled && activeKeys.contains(k)
        lock.unlock()
        if shouldWake {
            scheduleNextPrefetch()
        }
    }

    func serveCachedRange(url: URL, start: Int64, requestedEnd: Int64?, to clientFD: Int32) -> Bool {
        guard start >= 0 else { return false }
        let k = keyForURL(url)
        let now = CFAbsoluteTimeGetCurrent()
        var openedSlices: [(handle: FileHandle, offset: Int64, length: Int64)] = []
        var totalLength: Int64 = 0
        var contentType = "video/mp4"

        lock.lock()
        guard var meta = streams[k], meta.totalLength > 0, start < meta.totalLength else {
            lock.unlock()
            return false
        }
        totalLength = meta.totalLength
        contentType = normalizedMediaContentType(raw: meta.contentType, upstreamURL: url)
        let maxEnd = min(
            totalLength - 1,
            requestedEnd ?? (start + Self.maxServeSpanBytes - 1),
            start + Self.maxServeSpanBytes - 1
        )
        var cursor = start
        while cursor <= maxEnd {
            let idx = cursor / Self.chunkSize
            guard var entry = meta.chunks[idx],
                  let fh = try? FileHandle(forReadingFrom: entry.fileURL) else { break }
            let chunkStart = idx * Self.chunkSize
            let chunkEnd = chunkStart + entry.size - 1
            if cursor < chunkStart || cursor > chunkEnd {
                try? fh.close()
                break
            }
            let localOffset = cursor - chunkStart
            let takeEnd = min(maxEnd, chunkEnd)
            let takeLen = takeEnd - cursor + 1
            entry.lastAccess = now
            meta.chunks[idx] = entry
            openedSlices.append((fh, localOffset, takeLen))
            cursor = takeEnd + 1
        }
        streams[k] = meta
        lock.unlock()

        defer {
            for slice in openedSlices { try? slice.handle.close() }
        }
        guard !openedSlices.isEmpty else { return false }
        let serveLen = openedSlices.reduce(Int64(0)) { $0 + $1.length }
        let serveEnd = start + serveLen - 1
        var hdr = "HTTP/1.1 206 Partial Content\r\n"
        hdr += "Content-Type: \(contentType)\r\n"
        hdr += "Content-Length: \(serveLen)\r\n"
        hdr += "Content-Range: bytes \(start)-\(serveEnd)/\(totalLength)\r\n"
        hdr += "Accept-Ranges: bytes\r\n"
        hdr += "Cache-Control: no-store\r\n"
        hdr += "Connection: close\r\n\r\n"

        guard writeAll(clientFD, data: Data(hdr.utf8)) else { return true }
        for slice in openedSlices {
            try? slice.handle.seek(toOffset: UInt64(slice.offset))
            var remaining = slice.length
            while remaining > 0 {
                let toRead = Int(min(remaining, 128 * 1024))
                let chunk = (try? slice.handle.read(upToCount: toRead)) ?? Data()
                if chunk.isEmpty { break }
                if !writeAll(clientFD, data: chunk) { return true }
                remaining -= Int64(chunk.count)
            }
        }
        return true
    }

    func status(for url: URL) -> [String: Any] {
        let k = keyForURL(url)
        lock.lock()
        defer { lock.unlock() }
        guard let meta = streams[k] else {
            return ["totalBytes": 0, "contiguousEndBytes": 0, "cachedBytes": 0, "active": false]
        }
        let cachedBytes = meta.chunks.values.reduce(Int64(0)) { $0 + $1.size }
        var contEnd = meta.anchorOffset
        if meta.totalLength > 0 {
            var idx = max(0, meta.anchorOffset / Self.chunkSize)
            while let entry = meta.chunks[idx] {
                let chunkStart = idx * Self.chunkSize
                let chunkEnd = chunkStart + entry.size
                if chunkEnd > contEnd { contEnd = chunkEnd }
                if chunkEnd >= meta.totalLength {
                    contEnd = meta.totalLength
                    break
                }
                idx += 1
            }
        }
        return [
            "totalBytes": meta.totalLength,
            "contiguousEndBytes": min(meta.totalLength, contEnd),
            "cachedBytes": cachedBytes,
            "active": enabled && activeKeys.contains(k),
        ]
    }

    func clearAll() {
        var taskToCancel: URLSessionDataTask?
        var trashDir: URL?
        lock.lock()
        epoch &+= 1
        enabled = false
        activeKeys.removeAll()
        streams.removeAll()
        totalCachedBytes = 0
        taskToCancel = inFlightTask
        inFlightTask = nil
        inFlightChunk = nil
        let fm = FileManager.default
        if fm.fileExists(atPath: cacheDir.path) {
            let trash = cacheDir.deletingLastPathComponent().appendingPathComponent("feitian_media_preload_trash_\(UUID().uuidString)", isDirectory: true)
            if (try? fm.moveItem(at: cacheDir, to: trash)) != nil {
                trashDir = trash
            }
        }
        try? fm.createDirectory(at: cacheDir, withIntermediateDirectories: true)
        lock.unlock()
        taskToCancel?.cancel()
        if let trashDir {
            queue.async {
                try? FileManager.default.removeItem(at: trashDir)
            }
        }
    }

    func shutdown() {
        clearAll()
        session.invalidateAndCancel()
    }

    private func evictIfNeededLocked(protecting key: String, protectingIndex: Int64) {
        guard totalCachedBytes > Self.maxTotalBytes else { return }
        var allEntries: [ChunkEntry] = []
        for meta in streams.values {
            for entry in meta.chunks.values {
                if entry.key == key && entry.chunkIndex == protectingIndex { continue }
                allEntries.append(entry)
            }
        }
        allEntries.sort { $0.lastAccess < $1.lastAccess }
        for entry in allEntries where totalCachedBytes > Self.maxTotalBytes {
            try? FileManager.default.removeItem(at: entry.fileURL)
            streams[entry.key]?.chunks.removeValue(forKey: entry.chunkIndex)
            totalCachedBytes = max(0, totalCachedBytes - entry.size)
        }
    }

    private func scheduleNextPrefetch() {
        lock.lock()
        guard enabled, !scheduling, inFlightTask == nil else {
            lock.unlock()
            return
        }
        scheduling = true
        let curEpoch = epoch
        lock.unlock()

        queue.async { [weak self] in
            guard let self else { return }
            self.lock.lock()
            self.scheduling = false
            guard self.enabled, self.epoch == curEpoch, self.inFlightTask == nil else {
                self.lock.unlock()
                return
            }

            var target: (url: URL, key: String, chunkIndex: Int64, start: Int64, end: Int64)?
            for k in self.activeKeys {
                guard let meta = self.streams[k], meta.totalLength > 0 else { continue }
                let firstIdx = max(0, meta.anchorOffset / Self.chunkSize)
                let horizon = min(meta.totalLength - 1, meta.anchorOffset + Self.readAheadBytes - 1)
                let lastIdx = max(firstIdx, horizon / Self.chunkSize)
                for idx in firstIdx...lastIdx {
                    if meta.chunks[idx] == nil {
                        let start = idx * Self.chunkSize
                        let end = min(meta.totalLength - 1, start + Self.chunkSize - 1)
                        target = (meta.url, k, idx, start, end)
                        break
                    }
                }
                if target != nil { break }
            }

            guard let job = target else {
                self.lock.unlock()
                return
            }

            var req = URLRequest(url: job.url)
            req.setValue("https://ft.nuaa.edu.cn/", forHTTPHeaderField: "Referer")
            req.setValue("bytes=\(job.start)-\(job.end)", forHTTPHeaderField: "Range")
            if let cookie = CookieStore.shared.header(for: job.url) {
                req.setValue(cookie, forHTTPHeaderField: "Cookie")
            }

            let chunkID = "\(job.key)_\(job.chunkIndex)"
            self.inFlightChunk = chunkID
            let task = self.session.dataTask(with: req) { [weak self] data, response, error in
                guard let self else { return }
                let expectedLen = job.end - job.start + 1
                var stored = false
                if error == nil,
                   let http = response as? HTTPURLResponse,
                   (http.statusCode == 206 || http.statusCode == 200),
                   let data = data,
                   Int64(data.count) == expectedLen {
                    let fileURL = self.chunkFileURL(key: job.key, index: job.chunkIndex)
                    do {
                        try FileManager.default.createDirectory(at: self.cacheDir, withIntermediateDirectories: true)
                        try data.write(to: fileURL, options: .atomic)
                        self.lock.lock()
                        if self.epoch == curEpoch && self.streams[job.key] != nil {
                            if let old = self.streams[job.key]?.chunks[job.chunkIndex] {
                                self.totalCachedBytes = max(0, self.totalCachedBytes - old.size)
                            }
                            self.streams[job.key]?.chunks[job.chunkIndex] = ChunkEntry(
                                key: job.key,
                                chunkIndex: job.chunkIndex,
                                size: Int64(data.count),
                                lastAccess: CFAbsoluteTimeGetCurrent(),
                                fileURL: fileURL
                            )
                            self.totalCachedBytes += Int64(data.count)
                            self.evictIfNeededLocked(protecting: job.key, protectingIndex: job.chunkIndex)
                            stored = true
                        } else {
                            try? FileManager.default.removeItem(at: fileURL)
                        }
                        self.lock.unlock()
                    } catch {
                        try? FileManager.default.removeItem(at: fileURL)
                    }
                }
                self.lock.lock()
                if self.inFlightChunk == chunkID {
                    self.inFlightChunk = nil
                    self.inFlightTask = nil
                }
                self.lock.unlock()
                if stored {
                    self.scheduleNextPrefetch()
                }
            }
            self.inFlightTask = task
            self.lock.unlock()
            task.resume()
        }
    }
}
