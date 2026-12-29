import Foundation
import Cocoa

final class CookieStore {
    static let shared = CookieStore()
    private let lock = NSLock()
    private var cookies: [HTTPCookie] = []
    private let persistURL: URL

    private init() {
        let appSupport = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first!
        let dir = appSupport.appendingPathComponent("FeitianClassroom", isDirectory: true)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        persistURL = dir.appendingPathComponent("session_cookies.json")
        loadFromDisk()
    }

    func update(from newCookies: [HTTPCookie]) {
        lock.lock()
        var merged = Dictionary(uniqueKeysWithValues: cookies.map { ("\($0.domain)|\($0.path)|\($0.name)", $0) })
        for c in newCookies where isAllowedDomain(c.domain) {
            merged["\(c.domain)|\(c.path)|\(c.name)"] = c
        }
        cookies = Array(merged.values)
        let snapshot = cookies
        lock.unlock()
        saveToDisk(snapshot)
    }

    func clearAll() {
        lock.lock()
        cookies.removeAll()
        lock.unlock()
        try? FileManager.default.removeItem(at: persistURL)
    }

    func header(for url: URL) -> String? {
        guard let host = url.host?.lowercased() else { return nil }
        lock.lock()
        let matching = cookies.filter { cookie in
            let dom = cookie.domain.lowercased()
            let cleanDom = dom.hasPrefix(".") ? String(dom.dropFirst()) : dom
            if host != cleanDom && !host.hasSuffix(".\(cleanDom)") { return false }
            if let exp = cookie.expiresDate, exp < Date() { return false }
            return true
        }
        lock.unlock()
        guard !matching.isEmpty else { return nil }
        return matching.map { "\($0.name)=\($0.value)" }.joined(separator: "; ")
    }

    private func isAllowedDomain(_ domain: String) -> Bool {
        let d = domain.lowercased()
        return d == "nuaa.edu.cn" || d.hasSuffix(".nuaa.edu.cn")
    }

    private func saveToDisk(_ list: [HTTPCookie]) {
        let serialized: [[String: Any]] = list.compactMap { c in
            guard let props = c.properties else { return nil }
            var out: [String: Any] = [:]
            for (k, v) in props {
                if let date = v as? Date {
                    out[k.rawValue] = date.timeIntervalSince1970
                } else if let str = v as? String {
                    out[k.rawValue] = str
                } else if let num = v as? NSNumber {
                    out[k.rawValue] = num
                }
            }
            return out
        }
        if let data = try? JSONSerialization.data(withJSONObject: serialized) {
            try? data.write(to: persistURL, options: .atomic)
        }
    }

    private func loadFromDisk() {
        guard let data = try? Data(contentsOf: persistURL),
              let arr = try? JSONSerialization.jsonObject(with: data) as? [[String: Any]] else {
            return
        }
        var loaded: [HTTPCookie] = []
        for item in arr {
            var props: [HTTPCookiePropertyKey: Any] = [:]
            for (k, v) in item {
                let key = HTTPCookiePropertyKey(k)
                if key == .expires, let ts = v as? TimeInterval {
                    props[key] = Date(timeIntervalSince1970: ts)
                } else {
                    props[key] = v
                }
            }
            if let c = HTTPCookie(properties: props), isAllowedDomain(c.domain) {
                loaded.append(c)
            }
        }
        lock.lock()
        cookies = loaded
        lock.unlock()
    }
}

struct OfflineRecordModel: Codable {
    var courId: String
    var teclId: String
    var courseName: String
    var lectureTitle: String
    var teacherName: String
    var fileName: String
    var localUrl: String
    var progress: Double
    var status: String // "downloading" | "done" | "error"
    var totalBytes: Int64
    var receivedBytes: Int64
    var error: String?
    var createdAt: Double
}

final class StorageManager: NSObject, URLSessionDownloadDelegate {
    static let shared = StorageManager()

    let baseDir: URL
    let prefsURL: URL
    let notesDir: URL
    let offlineDir: URL
    let offlineIndexURL: URL

    private let ioLock = NSLock()
    private var offlineRecords: [String: OfflineRecordModel] = [:]
    private var activeTasks: [Int: String] = [:] // taskIdentifier -> courId
    private lazy var downloadSession: URLSession = {
        let cfg = URLSessionConfiguration.default
        cfg.timeoutIntervalForRequest = 60
        cfg.timeoutIntervalForResource = 3600
        return URLSession(configuration: cfg, delegate: self, delegateQueue: nil)
    }()

    override private init() {
        let appSupport = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first!
        baseDir = appSupport.appendingPathComponent("FeitianClassroom", isDirectory: true)
        prefsURL = baseDir.appendingPathComponent("prefs.json")
        notesDir = baseDir.appendingPathComponent("notes", isDirectory: true)
        offlineDir = baseDir.appendingPathComponent("offline", isDirectory: true)
        offlineIndexURL = offlineDir.appendingPathComponent("index.json")
        super.init()

        let fm = FileManager.default
        try? fm.createDirectory(at: notesDir, withIntermediateDirectories: true)
        try? fm.createDirectory(at: offlineDir, withIntermediateDirectories: true)
        loadOfflineIndex()
    }

    static func sanitizeToken(_ raw: String) -> String {
        let allowed = CharacterSet.alphanumerics.union(CharacterSet(charactersIn: "-_"))
        let cleaned = raw.unicodeScalars.map { allowed.contains($0) ? Character($0) : "_" }
        let s = String(cleaned)
        return s.isEmpty ? "item" : String(s.prefix(80))
    }

    static func isAllowedNuaaURL(_ url: URL) -> Bool {
        guard let scheme = url.scheme?.lowercased(), scheme == "https" || scheme == "http" else { return false }
        guard let host = url.host?.lowercased() else { return false }
        return host == "nuaa.edu.cn" || host.hasSuffix(".nuaa.edu.cn")
    }

    // MARK: - Prefs
    func readPrefs() -> Data {
        ioLock.lock()
        defer { ioLock.unlock() }
        if let d = try? Data(contentsOf: prefsURL), !d.isEmpty {
            return d
        }
        return Data("{}".utf8)
    }

    func writePrefs(_ data: Data) -> Bool {
        guard (try? JSONSerialization.jsonObject(with: data)) != nil else { return false }
        ioLock.lock()
        defer { ioLock.unlock() }
        do {
            try data.write(to: prefsURL, options: .atomic)
            return true
        } catch {
            return false
        }
    }

    // MARK: - Notes
    private func notesFile(for courId: String) -> URL {
        return notesDir.appendingPathComponent("\(Self.sanitizeToken(courId)).json")
    }

    func listNotes(courId: String) -> [[String: Any]] {
        ioLock.lock()
        defer { ioLock.unlock() }
        let url = notesFile(for: courId)
        guard let data = try? Data(contentsOf: url),
              let arr = try? JSONSerialization.jsonObject(with: data) as? [[String: Any]] else {
            return []
        }
        return arr
    }

    func createNote(courId: String, payload: [String: Any]) -> [String: Any] {
        let noteId = "note-\(Int(Date().timeIntervalSince1970 * 1000))-\(Int.random(in: 100...999))"
        let timeSec = (payload["timeSec"] as? Double) ?? Double((payload["timeSec"] as? Int) ?? 0)
        let text = (payload["text"] as? String) ?? ""
        let slideTitle = payload["slideTitle"] as? String

        var imageName: String?
        var imageUrl: String?

        if let dataUrl = payload["imageDataUrl"] as? String,
           dataUrl.hasPrefix("data:image/png;base64,") {
            let b64 = String(dataUrl.dropFirst("data:image/png;base64,".count))
            if let pngData = Data(base64Encoded: b64) {
                let fname = "\(Self.sanitizeToken(courId))_\(noteId).png"
                let imgPath = notesDir.appendingPathComponent(fname)
                try? pngData.write(to: imgPath, options: .atomic)
                imageName = fname
                imageUrl = "/local/note-image/\(fname)"
            }
        }

        var note: [String: Any] = [
            "id": noteId,
            "courId": courId,
            "timeSec": timeSec,
            "text": text,
            "createdAt": Date().timeIntervalSince1970 * 1000,
        ]
        if let st = slideTitle { note["slideTitle"] = st }
        if let inm = imageName { note["imageName"] = inm }
        if let iurl = imageUrl { note["imageUrl"] = iurl }

        ioLock.lock()
        var existing: [[String: Any]] = []
        let file = notesFile(for: courId)
        if let d = try? Data(contentsOf: file),
           let arr = try? JSONSerialization.jsonObject(with: d) as? [[String: Any]] {
            existing = arr
        }
        existing.insert(note, at: 0)
        if let out = try? JSONSerialization.data(withJSONObject: existing) {
            try? out.write(to: file, options: .atomic)
        }
        ioLock.unlock()
        return note
    }

    func deleteNote(courId: String, noteId: String) {
        ioLock.lock()
        defer { ioLock.unlock() }
        let file = notesFile(for: courId)
        guard let d = try? Data(contentsOf: file),
              let arr = try? JSONSerialization.jsonObject(with: d) as? [[String: Any]] else {
            return
        }
        var kept: [[String: Any]] = []
        for item in arr {
            if (item["id"] as? String) == noteId {
                if let img = item["imageName"] as? String {
                    let safe = URL(fileURLWithPath: img).lastPathComponent
                    try? FileManager.default.removeItem(at: notesDir.appendingPathComponent(safe))
                }
            } else {
                kept.append(item)
            }
        }
        if let out = try? JSONSerialization.data(withJSONObject: kept) {
            try? out.write(to: file, options: .atomic)
        }
    }

    func noteImageURL(fileName: String) -> URL? {
        let safe = URL(fileURLWithPath: fileName).lastPathComponent
        guard !safe.isEmpty, safe.hasSuffix(".png") else { return nil }
        let url = notesDir.appendingPathComponent(safe)
        return FileManager.default.fileExists(atPath: url.path) ? url : nil
    }

    // MARK: - Save Panels
    func saveTextWithPanel(defaultName: String, content: String) -> Bool {
        var saved = false
        let run = {
            let panel = NSSavePanel()
            panel.nameFieldStringValue = defaultName
            panel.canCreateDirectories = true
            panel.title = "导出 Markdown 笔记"
            if panel.runModal() == .OK, let dest = panel.url {
                do {
                    try Data(content.utf8).write(to: dest, options: .atomic)
                    saved = true
                } catch {
                    saved = false
                }
            }
        }
        if Thread.isMainThread { run() } else { DispatchQueue.main.sync(execute: run) }
        return saved
    }

    func downloadAndSavePDF(urlString: String, defaultName: String) -> Bool {
        let targetURL: URL?
        if urlString.hasPrefix("/api/") {
            let suffix = String(urlString.dropFirst("/api".count))
            targetURL = URL(string: "https://ft.nuaa.edu.cn/jy-application-resourcemanage\(suffix)")
        } else {
            targetURL = URL(string: urlString)
        }
        guard let url = targetURL, Self.isAllowedNuaaURL(url) else { return false }

        var req = URLRequest(url: url)
        req.setValue("https://ft.nuaa.edu.cn/jy-application-resourcemanage-ui/", forHTTPHeaderField: "Referer")
        if let cookieHeader = CookieStore.shared.header(for: url) {
            req.setValue(cookieHeader, forHTTPHeaderField: "Cookie")
        }

        let sem = DispatchSemaphore(value: 0)
        var downloadedData: Data?
        URLSession.shared.dataTask(with: req) { data, resp, _ in
            if let http = resp as? HTTPURLResponse, http.statusCode == 200, let d = data, !d.isEmpty {
                downloadedData = d
            }
            sem.signal()
        }.resume()
        _ = sem.wait(timeout: .now() + 30)

        guard let pdfData = downloadedData else { return false }

        var saved = false
        let run = {
            let panel = NSSavePanel()
            panel.nameFieldStringValue = defaultName
            panel.canCreateDirectories = true
            panel.title = "保存课程资料"
            if panel.runModal() == .OK, let dest = panel.url {
                do {
                    try pdfData.write(to: dest, options: .atomic)
                    saved = true
                } catch {
                    saved = false
                }
            }
        }
        if Thread.isMainThread { run() } else { DispatchQueue.main.sync(execute: run) }
        return saved
    }

    // MARK: - Offline Video Downloads
    private func loadOfflineIndex() {
        guard let data = try? Data(contentsOf: offlineIndexURL),
              let arr = try? JSONDecoder().decode([OfflineRecordModel].self, from: data) else {
            return
        }
        for rec in arr {
            offlineRecords[rec.courId] = rec
        }
    }

    private func saveOfflineIndex() {
        let list = Array(offlineRecords.values).sorted { $0.createdAt > $1.createdAt }
        if let data = try? JSONEncoder().encode(list) {
            try? data.write(to: offlineIndexURL, options: .atomic)
        }
    }

    func listOffline() -> [OfflineRecordModel] {
        ioLock.lock()
        defer { ioLock.unlock() }
        return Array(offlineRecords.values).sorted { $0.createdAt > $1.createdAt }
    }

    func startOfflineDownload(payload: [String: Any]) -> OfflineRecordModel? {
        guard let courId = payload["courId"] as? String,
              let rawUrl = payload["rawUrl"] as? String,
              let url = URL(string: rawUrl),
              Self.isAllowedNuaaURL(url) else {
            return nil
        }

        let fileName = "\(Self.sanitizeToken(courId)).mp4"
        let record = OfflineRecordModel(
            courId: courId,
            teclId: (payload["teclId"] as? String) ?? "",
            courseName: (payload["courseName"] as? String) ?? "课程回放",
            lectureTitle: (payload["lectureTitle"] as? String) ?? "",
            teacherName: (payload["teacherName"] as? String) ?? "",
            fileName: fileName,
            localUrl: "/local/offline-video/\(fileName)",
            progress: 0,
            status: "downloading",
            totalBytes: 0,
            receivedBytes: 0,
            error: nil,
            createdAt: Date().timeIntervalSince1970 * 1000
        )

        var req = URLRequest(url: url)
        req.setValue("https://ft.nuaa.edu.cn/", forHTTPHeaderField: "Referer")
        if let cookie = CookieStore.shared.header(for: url) {
            req.setValue(cookie, forHTTPHeaderField: "Cookie")
        }

        let task = downloadSession.downloadTask(with: req)
        ioLock.lock()
        offlineRecords[courId] = record
        activeTasks[task.taskIdentifier] = courId
        saveOfflineIndex()
        ioLock.unlock()
        task.resume()
        return record
    }

    func deleteOffline(courId: String) {
        ioLock.lock()
        if let rec = offlineRecords.removeValue(forKey: courId) {
            let fileURL = offlineDir.appendingPathComponent(URL(fileURLWithPath: rec.fileName).lastPathComponent)
            try? FileManager.default.removeItem(at: fileURL)
            saveOfflineIndex()
        }
        ioLock.unlock()
    }

    func offlineVideoURL(fileName: String) -> URL? {
        let safe = URL(fileURLWithPath: fileName).lastPathComponent
        guard !safe.isEmpty, safe.hasSuffix(".mp4") else { return nil }
        let url = offlineDir.appendingPathComponent(safe)
        return FileManager.default.fileExists(atPath: url.path) ? url : nil
    }

    // URLSessionDownloadDelegate
    func urlSession(_ session: URLSession, downloadTask: URLSessionDownloadTask, didWriteData bytesWritten: Int64, totalBytesWritten: Int64, totalBytesExpectedToWrite: Int64) {
        ioLock.lock()
        if let courId = activeTasks[downloadTask.taskIdentifier], var rec = offlineRecords[courId] {
            rec.receivedBytes = totalBytesWritten
            rec.totalBytes = max(0, totalBytesExpectedToWrite)
            rec.progress = totalBytesExpectedToWrite > 0 ? Double(totalBytesWritten) / Double(totalBytesExpectedToWrite) : 0
            offlineRecords[courId] = rec
        }
        ioLock.unlock()
    }

    func urlSession(_ session: URLSession, downloadTask: URLSessionDownloadTask, didFinishDownloadingTo location: URL) {
        ioLock.lock()
        guard let courId = activeTasks[downloadTask.taskIdentifier], var rec = offlineRecords[courId] else {
            ioLock.unlock()
            return
        }
        let dest = offlineDir.appendingPathComponent(URL(fileURLWithPath: rec.fileName).lastPathComponent)
        ioLock.unlock()

        let fm = FileManager.default
        try? fm.removeItem(at: dest)
        do {
            try fm.moveItem(at: location, to: dest)
            let size = ((try? fm.attributesOfItem(atPath: dest.path)[.size]) as? Int64) ?? rec.receivedBytes
            ioLock.lock()
            rec.status = "done"
            rec.progress = 1.0
            rec.receivedBytes = size
            rec.totalBytes = size
            offlineRecords[courId] = rec
            activeTasks.removeValue(forKey: downloadTask.taskIdentifier)
            saveOfflineIndex()
            ioLock.unlock()
        } catch {
            ioLock.lock()
            rec.status = "error"
            rec.error = error.localizedDescription
            offlineRecords[courId] = rec
            activeTasks.removeValue(forKey: downloadTask.taskIdentifier)
            saveOfflineIndex()
            ioLock.unlock()
        }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        guard let error = error else { return }
        ioLock.lock()
        if let courId = activeTasks.removeValue(forKey: task.taskIdentifier), var rec = offlineRecords[courId] {
            rec.status = "error"
            rec.error = error.localizedDescription
            offlineRecords[courId] = rec
            saveOfflineIndex()
        }
        ioLock.unlock()
    }
}
