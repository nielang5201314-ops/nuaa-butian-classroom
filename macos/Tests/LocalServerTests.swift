import Foundation
import Darwin

var checks = 0
var failures = 0
func check(_ condition: Bool, _ label: String) {
    if condition { checks += 1; print("PASS: \(label)") } else { failures += 1; print("FAIL: \(label)") }
}

// Exercise the actual HTTP parser and route handlers without binding a network port.
func runLocalHTTPChecks(_ dataDir: URL) {
    let server = LocalServer(webRoot: dataDir)
    struct Binding {
        let id: String
        let token: String
    }
    func sendRawRequest(_ method: String, _ path: String, headers extra: [String: String] = [:], body: Data = Data()) -> (header: String, body: Data) {
        var fds: [Int32] = [-1,-1]
        precondition(socketpair(AF_UNIX, SOCK_STREAM, 0, &fds) == 0)
        let client = FileHandle(fileDescriptor: fds[0], closeOnDealloc: true)
        var headerLines = "\(method) \(path) HTTP/1.1\r\nHost: localhost\r\n"
        if extra["Content-Length"] == nil {
            headerLines += "Content-Length: \(body.count)\r\n"
        }
        for (k, v) in extra {
            headerLines += "\(k): \(v)\r\n"
        }
        try! client.write(contentsOf: Data((headerLines + "\r\n").utf8) + body)
        shutdown(fds[0], SHUT_WR)
        server.exerciseRequest(fds[1])
        let raw = client.readDataToEndOfFile()
        let sep = Data("\r\n\r\n".utf8)
        guard let range = raw.range(of: sep) else {
            return (String(decoding: raw, as: UTF8.self), Data())
        }
        return (
            String(decoding: raw[..<range.lowerBound], as: UTF8.self),
            Data(raw[range.upperBound...])
        )
    }
    @discardableResult
    func request(_ method: String, _ path: String, _ user: Binding? = nil, _ json: [String: Any]? = nil, status: Int = 200, authToken: String? = "__default__") -> [String: Any] {
        let body = json.map { try! JSONSerialization.data(withJSONObject: $0) } ?? Data()
        var headers: [String: String] = [:]
        if let tok = authToken == "__default__" ? server.authToken : authToken {
            headers["X-Feitian-Token"] = tok
        }
        if let user = user {
            headers["X-Feitian-Account"] = user.id
            headers["X-Feitian-Session"] = user.token
        }
        let resp = sendRawRequest(method, path, headers: headers, body: body)
        check(resp.header.hasPrefix("HTTP/1.1 \(status) "), "\(method) \(path) expected \(status), got \(resp.header.prefix(170))")
        guard let object = try? JSONSerialization.jsonObject(with: resp.body) as? [String: Any] else {
            check(false, "Invalid JSON response for \(path)")
            return [:]
        }
        return object
    }
    func bind(_ id: String) -> Binding {
        let data = request("POST", "/local/account", nil, ["userId":id,"persistLastActive":true])
        let token = data["sessionId"] as? String ?? ""
        check(data["activeUserId"] as? String == id && !token.isEmpty, "bind \(id)")
        return Binding(id:id, token:token)
    }

    // 1. Auth token checks on all protected endpoints
    for (m, p) in [
        ("GET", "/local/account"),
        ("GET", "/local/prefs"),
        ("GET", "/local/notes/L"),
        ("GET", "/local/note-image/x.png"),
        ("GET", "/local/offline-video/x.mp4"),
        ("GET", "/media?url=https%3A%2F%2Fvodserver.nuaa.edu.cn%2Fa.mp4"),
        ("GET", "/api/v1/currentuser"),
    ] {
        let missing = request(m, p, nil, nil, status: 403, authToken: nil)
        check(missing["errorCode"] as? String == "unauthorized_local", "missing token rejected on \(m) \(p)")
        let wrong = request(m, p, nil, nil, status: 403, authToken: "bad-token")
        check(wrong["errorCode"] as? String == "unauthorized_local", "wrong token rejected on \(m) \(p)")
    }
    // Bearer header also works for protected routes
    let bearerResp = sendRawRequest("GET", "/local/account", headers: ["Authorization": "Bearer \(server.authToken)"])
    check(bearerResp.header.hasPrefix("HTTP/1.1 200 "), "Bearer auth token accepted")

    // 2. Sibling-prefix static path traversal blocked
    let siblingDir = dataDir.deletingLastPathComponent().appendingPathComponent(dataDir.lastPathComponent + "_sibling", isDirectory: true)
    defer { try? FileManager.default.removeItem(at: siblingDir) }
    try! FileManager.default.createDirectory(at: siblingDir, withIntermediateDirectories: true)
    try! Data("secret".utf8).write(to: siblingDir.appendingPathComponent("secret.txt"))
    let traversal = sendRawRequest("GET", "/../\(siblingDir.lastPathComponent)/secret.txt")
    check(traversal.header.hasPrefix("HTTP/1.1 403 "), "sibling-prefix traversal blocked")

    // 3. Oversized body (>32 MB) returns 413 Payload Too Large
    let tooLarge = sendRawRequest("POST", "/local/notes/L", headers: [
        "X-Feitian-Token": server.authToken,
        "Content-Length": "34000000",
    ])
    check(tooLarge.header.hasPrefix("HTTP/1.1 413 "), "oversized Content-Length returns 413")
    let tooLargeJson = (try? JSONSerialization.jsonObject(with: tooLarge.body) as? [String: Any]) ?? [:]
    check(tooLargeJson["errorCode"] as? String == "payload_too_large", "413 includes payload_too_large code")

    request("PUT","/local/prefs",nil,["theme":"light"])
    let a = bind("A")
    request("PUT","/local/prefs",a,["favorites":["A-only"]])
    request("PUT","/local/search-index/Z",a,["teclId":"Z","lectures":[:]])
    request("POST","/local/notes/L",a,["text":"A only","timeSec":125])

    // 4. Note image & offline video require valid account/session (via query or headers)
    let pngBytes = Data(base64Encoded: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2Z8AAAAASUVORK5CYII=")!
    let aNotesDir = dataDir.appendingPathComponent("users/A/notes", isDirectory: true)
    let aVideosDir = dataDir.appendingPathComponent("users/A/offline/videos", isDirectory: true)
    try! FileManager.default.createDirectory(at: aNotesDir, withIntermediateDirectories: true)
    try! FileManager.default.createDirectory(at: aVideosDir, withIntermediateDirectories: true)
    try! pngBytes.write(to: aNotesDir.appendingPathComponent("shot.png"))
    try! Data("FAKE_MP4_DATA".utf8).write(to: aVideosDir.appendingPathComponent("vid.mp4"))

    let okImg = sendRawRequest("GET", "/local/note-image/shot.png?token=\(server.authToken)&account=A&session=\(a.token)")
    check(okImg.header.hasPrefix("HTTP/1.1 200 ") && okImg.body == pngBytes, "note image served with valid query token/account/session")
    let okVid = sendRawRequest("GET", "/local/offline-video/vid.mp4?token=\(server.authToken)&account=A&session=\(a.token)")
    check(okVid.header.hasPrefix("HTTP/1.1 200 ") && okVid.body == Data("FAKE_MP4_DATA".utf8), "offline video served with valid query token/account/session")
    let noBindImg = sendRawRequest("GET", "/local/note-image/shot.png?token=\(server.authToken)")
    check(noBindImg.header.hasPrefix("HTTP/1.1 409 "), "note image without account/session rejected with 409")
    let noBindVid = sendRawRequest("GET", "/local/offline-video/vid.mp4?token=\(server.authToken)")
    check(noBindVid.header.hasPrefix("HTTP/1.1 409 "), "offline video without account/session rejected with 409")

    let b = bind("B")
    let staleImg = sendRawRequest("GET", "/local/note-image/shot.png?token=\(server.authToken)&account=A&session=\(a.token)")
    check(staleImg.header.hasPrefix("HTTP/1.1 409 "), "note image rejects stale account session with 409")
    let staleVid = sendRawRequest("GET", "/local/offline-video/vid.mp4?token=\(server.authToken)&account=A&session=\(a.token)")
    check(staleVid.header.hasPrefix("HTTP/1.1 409 "), "offline video rejects stale account session with 409")

    check((request("GET","/local/notes/L",b)["notes"] as! [Any]).isEmpty,"B notes isolated")
    let bPreferences = request("GET", "/local/prefs", b)
    check(bPreferences["favorites"] == nil || (bPreferences["favorites"] as? [String]) == [],"B favorites isolated")
    request("POST","/local/notes/L",a,["text":"late","timeSec":1],status:409)
    let again = bind("A")
    check(a.token != again.token,"session rotates")
    request("PATCH","/local/notes/L",a,["id":"1","text":"old"],status:409)
    request("PUT","/local/prefs",a,["favorites":[]],status:409)
    request("DELETE","/local/search-index",a,status:409)
    request("DELETE","/local/offline/test",a,status:409)
    request("POST","/local/legacy-data/claim",a,[:],status:409)
    request("POST","/local/offline/open-folder",a,[:],status:409)
    request("POST","/local/export-markdown",a,["filename":"a.md","content":"hi","imageNames":[]],status:409)
    request("POST","/local/export-pdf",a,["filename":"a.pdf","courseName":"C","lectureTitle":"L","notes":[]],status:409)
    request("POST","/local/export-html",a,["filename":"a.html","courseName":"C","lectureTitle":"L","notes":[]],status:409)
    request("POST","/local/download-pdf",a,["url":"/api/v1/course/ai/ppt/download/pdf?courseId=L","filename":"ppt.pdf"],status:409)
    check((request("GET","/local/notes/L",again)["notes"] as? [Any])?.count == 1, "A notes")
    check((request("GET","/local/prefs",again)["favorites"] as? [String]) == ["A-only"],"A favorites")
    check((request("GET","/local/search-index",again)["courses"] as? [String:Any])?["Z"] != nil,"A index")
    check(request("GET","/local/offline",again)["records"] is [Any],"offline response")
    let shared = request("GET","/local/prefs?sharedOnly=1")
    check(shared["favorites"] == nil && shared["theme"] as? String == "light","shared")
    let out = request("POST", "/local/account", nil, ["userId":NSNull(),"clearLastActive":true])
    check(out["activeUserId"] is NSNull && !(out["sessionId"] as? String ?? "").isEmpty && out["lastActiveAccount"] is NSNull, "logout")
    let loggedOutImg = sendRawRequest("GET", "/local/note-image/shot.png?token=\(server.authToken)&account=A&session=\(again.token)")
    check(loggedOutImg.header.hasPrefix("HTTP/1.1 403 "), "note image rejects logged-out state with 403")
    let loggedOutVid = sendRawRequest("GET", "/local/offline-video/vid.mp4?token=\(server.authToken)&account=A&session=\(again.token)")
    check(loggedOutVid.header.hasPrefix("HTTP/1.1 403 "), "offline video rejects logged-out state with 403")
    request("POST","/local/notes/L",again,["text":"late","timeSec":1],status:403)
    request("POST","/local/offline/open-folder",nil,[:],status:403)
    request("POST","/local/export-markdown",nil,["filename":"a.md","content":"hi","imageNames":["x.png"]],status:403)
    request("POST","/local/export-pdf",nil,["filename":"a.pdf","courseName":"C","lectureTitle":"L","notes":[["imageName":"x.png"]]],status:403)
    request("POST","/local/export-html",nil,["filename":"a.html","courseName":"C","lectureTitle":"L","notes":[["imageName":"x.png"]]],status:403)
    request("POST","/local/download-pdf",nil,["url":"/api/v1/course/ai/ppt/download/pdf?courseId=L","filename":"ppt.pdf"],status:403)

    // 5. Courseware / PDF download response validation
    check(StorageManager.validateCoursewareDownloadResponse(statusCode: 200, finalURL: nil, locationHeader: nil, contentType: "application/pdf", data: Data("%PDF-1.7\nbody".utf8), expectPDF: true) == nil, "valid PDF response accepted")
    check(StorageManager.validateCoursewareDownloadResponse(statusCode: 200, finalURL: nil, locationHeader: nil, contentType: "text/html; charset=utf-8", data: Data("<html>login</html>".utf8), expectPDF: true) != nil, "HTML login page rejected for PDF")
    check(StorageManager.validateCoursewareDownloadResponse(statusCode: 200, finalURL: nil, locationHeader: nil, contentType: "application/json", data: Data("{\"code\":401}".utf8), expectPDF: true) != nil, "JSON error rejected for PDF")
    check(StorageManager.validateCoursewareDownloadResponse(statusCode: 302, finalURL: nil, locationHeader: "https://authserver.nuaa.edu.cn/login", contentType: nil, data: Data(), expectPDF: true) != nil, "302 authserver redirect rejected")
    check(StorageManager.validateCoursewareDownloadResponse(statusCode: 200, finalURL: nil, locationHeader: nil, contentType: "application/pdf", data: Data("NOT_A_PDF_HEADER".utf8), expectPDF: true) != nil, "PDF missing %PDF- header rejected")
    check(StorageManager.validateCoursewareDownloadResponse(statusCode: 200, finalURL: nil, locationHeader: nil, contentType: "application/octet-stream", data: Data("<!doctype html><html></html>".utf8), expectPDF: false) != nil, "HTML body rejected even for non-PDF courseware")
    check(StorageManager.validateCoursewareDownloadResponse(statusCode: 200, finalURL: nil, locationHeader: nil, contentType: "application/octet-stream", data: Data([0x50, 0x4B, 0x03, 0x04, 0x00, 0x01]), expectPDF: false) == nil, "valid binary non-PDF courseware accepted")

    // 6. Diagnostic log redaction & endpoints (allowed while logged out with token, blocked without token)
    let rawDiag = "Authorization: Bearer s3cr3t\nCookie: JSESSIONID=xyz\n?token=abc&account=20231111&session=s1\n{\"userId\":\"20231111\",\"userName\":\"张三\",\"orgaName\":\"南航\"}\n/Users/alice/foo C:\\Users\\Bob\\bar"
    let cleanDiag = StorageManager.redactDiagnosticText(rawDiag, activeUserId: "20231111")
    check(!cleanDiag.contains("s3cr3t") && !cleanDiag.contains("JSESSIONID=xyz") && !cleanDiag.contains("20231111") && !cleanDiag.contains("张三") && !cleanDiag.contains("/Users/alice/") && !cleanDiag.contains("C:\\Users\\Bob\\"), "diagnostic redaction strips sensitive data")
    check(cleanDiag.contains("/Users/<user>/") && cleanDiag.contains("C:\\Users\\<user>\\"), "diagnostic redaction keeps generic path template")
    request("POST", "/local/diagnostics/log", nil, ["level": "WARN", "category": "test", "message": "failed"], status: 403, authToken: nil)
    request("POST", "/local/diagnostics/log", nil, ["level": "WARN", "category": "test", "message": "hello token=secret123"])
    let logFile = dataDir.appendingPathComponent("logs/diagnostics.log")
    let logContent = (try? String(contentsOf: logFile, encoding: .utf8)) ?? ""
    check(logContent.contains("hello token=<redacted>") && !logContent.contains("secret123"), "diagnostic log file redacts before writing")
    request("DELETE", "/local/diagnostics")
    check(!FileManager.default.fileExists(atPath: logFile.path), "DELETE /local/diagnostics removes log file")

    // 7. Custom offline cache directory endpoints & fallback playback
    request("GET", "/local/offline/cache-dir", nil, nil, status: 403)
    request("POST", "/local/offline/cache-dir/reset", nil, [:], status: 403)
    let cacheUser = bind("CACHE_U")
    let defInfo = request("GET", "/local/offline/cache-dir", cacheUser)
    check(defInfo["isCustom"] as? Bool == false, "default cache dir isCustom=false")
    let customRoot = dataDir.deletingLastPathComponent().appendingPathComponent("custom_cache_root", isDirectory: true)
    defer { try? FileManager.default.removeItem(at: customRoot) }
    // Seed a video in the default dir before switching
    let defVidDir = dataDir.appendingPathComponent("users/CACHE_U/offline/videos", isDirectory: true)
    try! FileManager.default.createDirectory(at: defVidDir, withIntermediateDirectories: true)
    try! Data("OLD_MP4".utf8).write(to: defVidDir.appendingPathComponent("old.mp4"))
    let setRes = StorageManager.shared.setCustomOfflineCacheDir(path: customRoot.path, expectedUserId: cacheUser.id, expectedSessionId: cacheUser.token)
    check(setRes.ok && (setRes.body["isCustom"] as? Bool == true), "setCustomOfflineCacheDir succeeds")
    let updatedInfo = request("GET", "/local/offline/cache-dir", cacheUser)
    check((updatedInfo["effectiveDir"] as? String)?.hasPrefix(customRoot.standardizedFileURL.path) == true, "effectiveDir points under custom root")
    let oldVidResp = sendRawRequest("GET", "/local/offline-video/old.mp4?token=\(server.authToken)&account=\(cacheUser.id)&session=\(cacheUser.token)")
    check(oldVidResp.header.hasPrefix("HTTP/1.1 200 ") && oldVidResp.body == Data("OLD_MP4".utf8), "old cached video remains playable after changing cache dir")
    let staleReset = request("POST", "/local/offline/cache-dir/reset", Binding(id: cacheUser.id, token: "stale"), [:], status: 409)
    check(staleReset["errorCode"] as? String == "account_mismatch", "stale session rejected on cache-dir reset")
    let resetInfo = request("POST", "/local/offline/cache-dir/reset", cacheUser, [:])
    check(resetInfo["isCustom"] as? Bool == false, "reset restores default cache dir")

    // 8. Media read-ahead preload cache endpoints & Range parsing
    let noTokPreload = sendRawRequest("POST", "/local/media/preload", headers: ["Content-Type": "application/json"], body: Data("{\"urls\":[],\"enabled\":false}".utf8))
    check(noTokPreload.header.hasPrefix("HTTP/1.1 403 "), "missing token rejected on POST /local/media/preload")
    let noTokStatus = sendRawRequest("GET", "/local/media/preload-status?url=https%3A%2F%2Fvodserver.nuaa.edu.cn%2Fa.mp4")
    check(noTokStatus.header.hasPrefix("HTTP/1.1 403 "), "missing token rejected on GET /local/media/preload-status")
    let preloadResp = sendRawRequest("POST", "/local/media/preload", headers: [
        "X-Feitian-Token": server.authToken,
        "Content-Type": "application/json",
    ], body: try! JSONSerialization.data(withJSONObject: [
        "urls": ["https://vodserver.nuaa.edu.cn/a.mp4", "https://evil.example.com/x.mp4", "https://vodserver.nuaa.edu.cn/b.m3u8"],
        "enabled": true,
    ]))
    let preloadObj = (try? JSONSerialization.jsonObject(with: preloadResp.body)) as? [String: Any]
    check(preloadResp.header.hasPrefix("HTTP/1.1 200 ") && preloadObj?["count"] as? Int == 1, "preload filters to allowed non-HLS NUAA URLs")
    let statusResp = sendRawRequest("GET", "/local/media/preload-status?url=https%3A%2F%2Fvodserver.nuaa.edu.cn%2Fa.mp4", headers: [
        "X-Feitian-Token": server.authToken,
    ])
    let statusObj = (try? JSONSerialization.jsonObject(with: statusResp.body)) as? [String: Any]
    check(statusResp.header.hasPrefix("HTTP/1.1 200 ") && statusObj?["active"] as? Bool == true, "preload-status reports active stream")
    let r1 = MediaPreloadCache.parseByteRange("bytes=0-1023")
    check(r1?.start == 0 && r1?.end == 1023, "parseByteRange accepts closed range")
    let r2 = MediaPreloadCache.parseByteRange("bytes=1048576-")
    check(r2?.start == 1048576 && r2?.end == nil, "parseByteRange accepts open-ended range")
    check(MediaPreloadCache.parseByteRange("bytes=0-10, 20-30") == nil, "parseByteRange rejects multi-range")
    check(MediaPreloadCache.parseByteRange("invalid") == nil, "parseByteRange rejects invalid header")

    // 9. API proxy path traversal protection & HEAD offline video returns empty body
    let traversalResp = sendRawRequest("GET", "/api/../cas/login", headers: ["X-Feitian-Token": server.authToken])
    check(traversalResp.header.hasPrefix("HTTP/1.1 400 "), "api proxy rejects .. path traversal")
    let encTraversalResp = sendRawRequest("GET", "/api/%2e%2e/cas/login", headers: ["X-Feitian-Token": server.authToken])
    check(encTraversalResp.header.hasPrefix("HTTP/1.1 400 "), "api proxy rejects %2e%2e path traversal")
    let headVid = sendRawRequest("HEAD", "/local/offline-video/old.mp4?account=CACHE_U&session=\(cacheUser.token)&token=\(server.authToken)")
    check(headVid.header.hasPrefix("HTTP/1.1 200 ") && headVid.body.isEmpty, "HEAD /local/offline-video/ returns headers without body")
}

guard let path = ProcessInfo.processInfo.environment["FEITIAN_DATA_DIR"] else { fatalError("FEITIAN_DATA_DIR is required") }
runLocalHTTPChecks(URL(fileURLWithPath: path))
print("SUMMARY: HTTP checks passed=\(checks) failed=\(failures)")
exit(failures == 0 ? 0 : 1)
