import Foundation
import Cocoa
import AVFoundation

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
    var secondaryFileName: String?
    var secondaryLocalUrl: String?
    var viewMode: String? // "ppt" | "teacher" | "dual"
    var viewLabel: String? // "仅 PPT" | "仅教师/黑板" | "双屏"
    var quality: String? // "original" | "720p" | "540p" | "480p"
    var qualityLabel: String? // "原画" | "720P" | "540P" | "480P"
    var actualResolution: String? // e.g. "960×540"
    var speedBytesPerSec: Double?
    var stage: String? // "下载中" | "合成音轨中" | "压缩转码中" | "已完成"
    var progress: Double
    var status: String // "downloading" | "done" | "error"
    var totalBytes: Int64
    var receivedBytes: Int64
    var error: String?
    var createdAt: Double
}

private struct OfflineJob {
    var courId: String
    var role: String // "primary" | "secondary" | "audio"
}

private final class OfflineJobContext {
    let courId: String
    let viewMode: String
    let quality: String
    let primaryTemp: URL
    var secondaryTemp: URL?
    var audioTemp: URL?
    var needPrimary: Bool = true
    var needSecondary: Bool = false
    var needAudio: Bool = false
    var primaryDone = false
    var secondaryDone = false
    var audioDone = false
    var primaryBytes: Int64 = 0
    var secondaryBytes: Int64 = 0
    var audioBytes: Int64 = 0
    var primaryTotal: Int64 = 0
    var secondaryTotal: Int64 = 0
    var audioTotal: Int64 = 0
    var lastSpeedSampleTime: CFAbsoluteTime = CFAbsoluteTimeGetCurrent()
    var lastSpeedSampleBytes: Int64 = 0
    var smoothedSpeed: Double = 0
    let primaryDest: URL
    let secondaryDest: URL?

    init(courId: String, viewMode: String, quality: String, primaryTemp: URL, primaryDest: URL, secondaryDest: URL?) {
        self.courId = courId
        self.viewMode = viewMode
        self.quality = quality
        self.primaryTemp = primaryTemp
        self.primaryDest = primaryDest
        self.secondaryDest = secondaryDest
    }

    var totalReceived: Int64 { primaryBytes + secondaryBytes + audioBytes }
    var totalExpected: Int64 { primaryTotal + secondaryTotal + audioTotal }
    var streamCount: Double {
        var c = 0.0
        if needPrimary { c += 1.0 }
        if needSecondary { c += 1.0 }
        if needAudio { c += 1.0 }
        return max(1.0, c)
    }
    var averageDownloadRatio: Double {
        var sum = 0.0
        if needPrimary {
            sum += primaryDone ? 1.0 : (primaryTotal > 0 ? min(1.0, Double(primaryBytes) / Double(primaryTotal)) : 0.0)
        }
        if needSecondary {
            sum += secondaryDone ? 1.0 : (secondaryTotal > 0 ? min(1.0, Double(secondaryBytes) / Double(secondaryTotal)) : 0.0)
        }
        if needAudio {
            sum += audioDone ? 1.0 : (audioTotal > 0 ? min(1.0, Double(audioBytes) / Double(audioTotal)) : 0.0)
        }
        return min(1.0, max(0.0, sum / streamCount))
    }
    var allDownloadsFinished: Bool {
        (!needPrimary || primaryDone) && (!needSecondary || secondaryDone) && (!needAudio || audioDone)
    }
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
    private var activeTasks: [Int: OfflineJob] = [:] // taskIdentifier -> job
    private var jobContexts: [String: OfflineJobContext] = [:] // courId -> context
    private let processQueue = DispatchQueue(label: "edu.nuaa.feitian.offline-process", attributes: .concurrent)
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
        guard let courId = payload["courId"] as? String else { return nil }
        let primaryUrlStr = (payload["primaryUrl"] as? String) ?? (payload["rawUrl"] as? String) ?? ""
        guard let primaryURL = URL(string: primaryUrlStr), Self.isAllowedNuaaURL(primaryURL) else {
            return nil
        }

        let viewMode = (payload["viewMode"] as? String) ?? "ppt"
        let quality = (payload["quality"] as? String) ?? "720p"
        let viewLabel = viewMode == "dual" ? "双屏" : (viewMode == "teacher" ? "仅教师/黑板" : "仅 PPT")
        let qualityLabel: String
        switch quality {
        case "original": qualityLabel = "原画"
        case "540p": qualityLabel = "540P"
        case "480p": qualityLabel = "480P"
        default: qualityLabel = "720P"
        }

        let baseToken = Self.sanitizeToken(courId)
        let suffix = viewMode == "dual" ? "dual_ppt" : (viewMode == "teacher" ? "teacher" : "ppt")
        let fileName = "\(baseToken)_\(suffix)_\(quality).mp4"
        let primaryDest = offlineDir.appendingPathComponent(fileName)

        var secondaryFileName: String?
        var secondaryLocalUrl: String?
        var secondaryURL: URL?
        var secondaryDest: URL?
        if viewMode == "dual",
           let secStr = payload["secondaryUrl"] as? String,
           let sURL = URL(string: secStr),
           Self.isAllowedNuaaURL(sURL) {
            let sName = "\(baseToken)_dual_teacher_\(quality).mp4"
            secondaryFileName = sName
            secondaryLocalUrl = "/local/offline-video/\(sName)"
            secondaryURL = sURL
            secondaryDest = offlineDir.appendingPathComponent(sName)
        }

        var audioURL: URL?
        if viewMode == "ppt",
           let aStr = payload["teacherAudioUrl"] as? String,
           let aURL = URL(string: aStr),
           aURL.absoluteString != primaryURL.absoluteString,
           Self.isAllowedNuaaURL(aURL) {
            audioURL = aURL
        }

        let record = OfflineRecordModel(
            courId: courId,
            teclId: (payload["teclId"] as? String) ?? "",
            courseName: (payload["courseName"] as? String) ?? "课程回放",
            lectureTitle: (payload["lectureTitle"] as? String) ?? "",
            teacherName: (payload["teacherName"] as? String) ?? "",
            fileName: fileName,
            localUrl: "/local/offline-video/\(fileName)",
            secondaryFileName: secondaryFileName,
            secondaryLocalUrl: secondaryLocalUrl,
            viewMode: viewMode,
            viewLabel: viewLabel,
            quality: quality,
            qualityLabel: qualityLabel,
            stage: "下载中",
            progress: 0,
            status: "downloading",
            totalBytes: 0,
            receivedBytes: 0,
            error: nil,
            createdAt: Date().timeIntervalSince1970 * 1000
        )

        let tmpBase = offlineDir.appendingPathComponent(".tmp_\(baseToken)_\(Int(Date().timeIntervalSince1970))")
        let ctx = OfflineJobContext(
            courId: courId,
            viewMode: viewMode,
            quality: quality,
            primaryTemp: URL(fileURLWithPath: tmpBase.path + "_primary.mp4"),
            primaryDest: primaryDest,
            secondaryDest: secondaryDest
        )
        if secondaryURL != nil {
            ctx.needSecondary = true
            ctx.secondaryTemp = URL(fileURLWithPath: tmpBase.path + "_secondary.mp4")
        }
        if audioURL != nil {
            ctx.needAudio = true
            ctx.audioTemp = URL(fileURLWithPath: tmpBase.path + "_audio_src.mp4")
        }

        func makeReq(_ url: URL) -> URLRequest {
            var req = URLRequest(url: url)
            req.setValue("https://ft.nuaa.edu.cn/", forHTTPHeaderField: "Referer")
            if let cookie = CookieStore.shared.header(for: url) {
                req.setValue(cookie, forHTTPHeaderField: "Cookie")
            }
            return req
        }

        let pTask = downloadSession.downloadTask(with: makeReq(primaryURL))
        ioLock.lock()
        offlineRecords[courId] = record
        jobContexts[courId] = ctx
        activeTasks[pTask.taskIdentifier] = OfflineJob(courId: courId, role: "primary")
        saveOfflineIndex()
        ioLock.unlock()
        pTask.resume()

        if let sURL = secondaryURL {
            let sTask = downloadSession.downloadTask(with: makeReq(sURL))
            ioLock.lock()
            activeTasks[sTask.taskIdentifier] = OfflineJob(courId: courId, role: "secondary")
            ioLock.unlock()
            sTask.resume()
        }
        if let aURL = audioURL {
            let aTask = downloadSession.downloadTask(with: makeReq(aURL))
            ioLock.lock()
            activeTasks[aTask.taskIdentifier] = OfflineJob(courId: courId, role: "audio")
            ioLock.unlock()
            aTask.resume()
        }

        return record
    }

    func deleteOffline(courId: String) {
        ioLock.lock()
        if let rec = offlineRecords.removeValue(forKey: courId) {
            let fileURL = offlineDir.appendingPathComponent(URL(fileURLWithPath: rec.fileName).lastPathComponent)
            try? FileManager.default.removeItem(at: fileURL)
            if let sec = rec.secondaryFileName {
                let secURL = offlineDir.appendingPathComponent(URL(fileURLWithPath: sec).lastPathComponent)
                try? FileManager.default.removeItem(at: secURL)
            }
            jobContexts.removeValue(forKey: courId)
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
        if let job = activeTasks[downloadTask.taskIdentifier],
           let ctx = jobContexts[job.courId],
           var rec = offlineRecords[job.courId] {
            if job.role == "primary" {
                ctx.primaryBytes = totalBytesWritten
                ctx.primaryTotal = max(0, totalBytesExpectedToWrite)
            } else if job.role == "secondary" {
                ctx.secondaryBytes = totalBytesWritten
                ctx.secondaryTotal = max(0, totalBytesExpectedToWrite)
            } else {
                ctx.audioBytes = totalBytesWritten
                ctx.audioTotal = max(0, totalBytesExpectedToWrite)
            }
            rec.receivedBytes = ctx.totalReceived
            rec.totalBytes = ctx.totalExpected
            rec.stage = "下载中"
            let now = CFAbsoluteTimeGetCurrent()
            let dt = now - ctx.lastSpeedSampleTime
            if dt >= 0.4 {
                let dBytes = max(0, ctx.totalReceived - ctx.lastSpeedSampleBytes)
                let instantSpeed = Double(dBytes) / dt
                ctx.smoothedSpeed = ctx.smoothedSpeed > 0 ? (ctx.smoothedSpeed * 0.65 + instantSpeed * 0.35) : instantSpeed
                ctx.lastSpeedSampleTime = now
                ctx.lastSpeedSampleBytes = ctx.totalReceived
            }
            rec.speedBytesPerSec = ctx.smoothedSpeed
            let rawProg = ctx.averageDownloadRatio
            let scaled = ctx.quality == "original" ? rawProg * 0.92 : rawProg * 0.65
            // Monotonic progress guard: NEVER allow progress percentage to jump backwards!
            rec.progress = max(rec.progress, min(0.99, scaled))
            offlineRecords[job.courId] = rec
        }
        ioLock.unlock()
    }

    func urlSession(_ session: URLSession, downloadTask: URLSessionDownloadTask, didFinishDownloadingTo location: URL) {
        ioLock.lock()
        guard let job = activeTasks.removeValue(forKey: downloadTask.taskIdentifier),
              let ctx = jobContexts[job.courId] else {
            ioLock.unlock()
            return
        }
        let tempDest: URL
        if job.role == "primary" { tempDest = ctx.primaryTemp }
        else if job.role == "secondary", let st = ctx.secondaryTemp { tempDest = st }
        else if job.role == "audio", let at = ctx.audioTemp { tempDest = at }
        else { ioLock.unlock(); return }
        ioLock.unlock()

        let fm = FileManager.default
        try? fm.removeItem(at: tempDest)
        do {
            try fm.moveItem(at: location, to: tempDest)
        } catch {
            markOfflineError(courId: job.courId, message: error.localizedDescription)
            return
        }

        ioLock.lock()
        if job.role == "primary" { ctx.primaryDone = true }
        else if job.role == "secondary" { ctx.secondaryDone = true }
        else if job.role == "audio" { ctx.audioDone = true }
        let ready = ctx.allDownloadsFinished
        if ready {
            jobContexts.removeValue(forKey: job.courId)
        }
        ioLock.unlock()

        if ready {
            processQueue.async { [weak self] in
                self?.finalizeOfflineJob(ctx)
            }
        }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        guard let error = error else { return }
        ioLock.lock()
        if let job = activeTasks.removeValue(forKey: task.taskIdentifier) {
            jobContexts.removeValue(forKey: job.courId)
            ioLock.unlock()
            markOfflineError(courId: job.courId, message: error.localizedDescription)
            return
        }
        ioLock.unlock()
    }

    private func markOfflineError(courId: String, message: String) {
        ioLock.lock()
        if var rec = offlineRecords[courId] {
            rec.status = "error"
            rec.error = message
            rec.stage = "失败"
            offlineRecords[courId] = rec
            saveOfflineIndex()
        }
        ioLock.unlock()
    }

    private func updateOfflineStage(courId: String, stage: String, progress: Double) {
        ioLock.lock()
        if var rec = offlineRecords[courId] {
            rec.stage = stage
            rec.speedBytesPerSec = 0
            rec.progress = max(rec.progress, min(0.99, progress))
            offlineRecords[courId] = rec
        }
        ioLock.unlock()
    }

    private func presetCandidates(for quality: String) -> [String] {
        switch quality {
        case "480p":
            return [AVAssetExportPreset640x480, AVAssetExportPreset960x540, AVAssetExportPresetMediumQuality]
        case "540p":
            return [AVAssetExportPreset960x540, AVAssetExportPreset640x480, AVAssetExportPreset1280x720, AVAssetExportPresetMediumQuality]
        case "720p":
            return [AVAssetExportPreset1280x720, AVAssetExportPreset960x540, AVAssetExportPresetMediumQuality]
        default:
            return []
        }
    }

    private func inspectVideoResolution(_ fileURL: URL) -> (res: String, label: String)? {
        let asset = AVURLAsset(url: fileURL)
        guard let track = asset.tracks(withMediaType: .video).first else { return nil }
        let transformed = track.naturalSize.applying(track.preferredTransform)
        let w = Int(abs(transformed.width).rounded())
        let h = Int(abs(transformed.height).rounded())
        guard w > 0, h > 0 else { return nil }
        let shortSide = min(w, h)
        let label = shortSide >= 1000 ? "1080P" : shortSide >= 700 ? "720P" : shortSide >= 500 ? "540P" : "\(shortSide)P"
        return ("\(w)×\(h)", label)
    }

    private func finalizeOfflineJob(_ ctx: OfflineJobContext) {
        let fm = FileManager.default
        defer {
            try? fm.removeItem(at: ctx.primaryTemp)
            if let s = ctx.secondaryTemp { try? fm.removeItem(at: s) }
            if let a = ctx.audioTemp { try? fm.removeItem(at: a) }
        }

        let candidates = presetCandidates(for: ctx.quality)
        let primaryPreset = candidates.first

        // 1. Export primary (with auto audio muxing if PPT lacks audio track)
        let primaryOK: Bool
        if let audioTmp = ctx.audioTemp, fm.fileExists(atPath: audioTmp.path) {
            let pAsset = AVURLAsset(url: ctx.primaryTemp)
            let pAudioTracks = pAsset.tracks(withMediaType: .audio)
            if pAudioTracks.isEmpty {
                updateOfflineStage(courId: ctx.courId, stage: "合成人声音轨", progress: 0.68)
                primaryOK = exportWithMuxedAudio(
                    videoURL: ctx.primaryTemp,
                    audioSourceURL: audioTmp,
                    destURL: ctx.primaryDest,
                    quality: ctx.quality,
                    courId: ctx.courId,
                    baseProgress: 0.68,
                    progressSpan: ctx.needSecondary ? 0.16 : 0.30
                )
            } else if primaryPreset != nil {
                updateOfflineStage(courId: ctx.courId, stage: "压缩转码中", progress: 0.66)
                primaryOK = exportAsset(sourceURL: ctx.primaryTemp, destURL: ctx.primaryDest, quality: ctx.quality, courId: ctx.courId, baseProgress: 0.66, progressSpan: ctx.needSecondary ? 0.17 : 0.32)
            } else {
                primaryOK = moveReplace(from: ctx.primaryTemp, to: ctx.primaryDest)
            }
        } else if primaryPreset != nil {
            updateOfflineStage(courId: ctx.courId, stage: "压缩转码中", progress: 0.66)
            primaryOK = exportAsset(sourceURL: ctx.primaryTemp, destURL: ctx.primaryDest, quality: ctx.quality, courId: ctx.courId, baseProgress: 0.66, progressSpan: ctx.needSecondary ? 0.17 : 0.32)
        } else {
            primaryOK = moveReplace(from: ctx.primaryTemp, to: ctx.primaryDest)
        }

        if !primaryOK {
            markOfflineError(courId: ctx.courId, message: "视频导出失败")
            return
        }

        // 2. Export secondary if dual mode
        var secondarySize: Int64 = 0
        if ctx.needSecondary, let sTmp = ctx.secondaryTemp, let sDest = ctx.secondaryDest {
            let secOK: Bool
            if primaryPreset != nil {
                updateOfflineStage(courId: ctx.courId, stage: "压缩教师画面", progress: 0.84)
                secOK = exportAsset(sourceURL: sTmp, destURL: sDest, quality: ctx.quality, courId: ctx.courId, baseProgress: 0.84, progressSpan: 0.14)
            } else {
                secOK = moveReplace(from: sTmp, to: sDest)
            }
            if secOK {
                secondarySize = ((try? fm.attributesOfItem(atPath: sDest.path)[.size]) as? Int64) ?? 0
            }
        }

        let primarySize = ((try? fm.attributesOfItem(atPath: ctx.primaryDest.path)[.size]) as? Int64) ?? 0
        let totalSize = primarySize + secondarySize
        let actualInfo = inspectVideoResolution(ctx.primaryDest)

        ioLock.lock()
        if var rec = offlineRecords[ctx.courId] {
            rec.status = "done"
            rec.stage = "已完成"
            rec.speedBytesPerSec = 0
            rec.progress = 1.0
            rec.receivedBytes = totalSize
            rec.totalBytes = totalSize
            if let info = actualInfo {
                rec.actualResolution = info.res
                rec.qualityLabel = info.label
            }
            offlineRecords[ctx.courId] = rec
            saveOfflineIndex()
        }
        ioLock.unlock()
    }

    private func moveReplace(from: URL, to: URL) -> Bool {
        let fm = FileManager.default
        try? fm.removeItem(at: to)
        return (try? fm.moveItem(at: from, to: to)) != nil
    }

    private func exportWithMuxedAudio(
        videoURL: URL,
        audioSourceURL: URL,
        destURL: URL,
        quality: String,
        courId: String,
        baseProgress: Double,
        progressSpan: Double
    ) -> Bool {
        let composition = AVMutableComposition()
        let vAsset = AVURLAsset(url: videoURL)
        let aAsset = AVURLAsset(url: audioSourceURL)

        guard let srcVideo = vAsset.tracks(withMediaType: .video).first,
              let compVideo = composition.addMutableTrack(withMediaType: .video, preferredTrackID: kCMPersistentTrackID_Invalid) else {
            return moveReplace(from: videoURL, to: destURL)
        }
        let duration = vAsset.duration
        do {
            try compVideo.insertTimeRange(CMTimeRange(start: .zero, duration: duration), of: srcVideo, at: .zero)
            compVideo.preferredTransform = srcVideo.preferredTransform
            if let srcAudio = aAsset.tracks(withMediaType: .audio).first,
               let compAudio = composition.addMutableTrack(withMediaType: .audio, preferredTrackID: kCMPersistentTrackID_Invalid) {
                let aDur = CMTimeMinimum(duration, aAsset.duration)
                try compAudio.insertTimeRange(CMTimeRange(start: .zero, duration: aDur), of: srcAudio, at: .zero)
            }
        } catch {
            return moveReplace(from: videoURL, to: destURL)
        }

        return runExportSession(asset: composition, destURL: destURL, quality: quality, courId: courId, baseProgress: baseProgress, progressSpan: progressSpan)
    }

    private func exportAsset(sourceURL: URL, destURL: URL, quality: String, courId: String, baseProgress: Double, progressSpan: Double) -> Bool {
        let asset = AVURLAsset(url: sourceURL)
        return runExportSession(asset: asset, destURL: destURL, quality: quality, courId: courId, baseProgress: baseProgress, progressSpan: progressSpan)
    }

    private func runExportSession(asset: AVAsset, destURL: URL, quality: String, courId: String, baseProgress: Double, progressSpan: Double) -> Bool {
        let compatible = AVAssetExportSession.exportPresets(compatibleWith: asset)
        let ladder = presetCandidates(for: quality)
        let chosenPreset = ladder.first(where: { compatible.contains($0) })
            ?? (quality == "original" ? AVAssetExportPresetPassthrough : AVAssetExportPresetMediumQuality)
        guard let session = AVAssetExportSession(asset: asset, presetName: chosenPreset) else {
            return false
        }
        try? FileManager.default.removeItem(at: destURL)
        session.outputURL = destURL
        session.outputFileType = .mp4
        session.shouldOptimizeForNetworkUse = true

        let sem = DispatchSemaphore(value: 0)
        session.exportAsynchronously {
            sem.signal()
        }
        while sem.wait(timeout: .now() + 0.4) == .timedOut {
            updateOfflineStage(courId: courId, stage: "压缩转码中", progress: baseProgress + Double(session.progress) * progressSpan)
        }
        return session.status == .completed
    }
}
