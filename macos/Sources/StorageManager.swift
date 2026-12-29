import Foundation
import Cocoa
import AVFoundation
import CoreMedia
import CoreVideo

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
    let primaryUrlStr: String
    let secondaryUrlStr: String?
    let audioUrlStr: String?
    let primaryTemp: URL
    var secondaryTemp: URL?
    var audioTemp: URL?
    var needPrimary: Bool = true
    var needSecondary: Bool = false
    var needAudio: Bool = false
    var isPaused: Bool = false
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

    init(
        courId: String,
        viewMode: String,
        quality: String,
        primaryUrlStr: String,
        secondaryUrlStr: String?,
        audioUrlStr: String?,
        primaryTemp: URL,
        primaryDest: URL,
        secondaryDest: URL?
    ) {
        self.courId = courId
        self.viewMode = viewMode
        self.quality = quality
        self.primaryUrlStr = primaryUrlStr
        self.secondaryUrlStr = secondaryUrlStr
        self.audioUrlStr = audioUrlStr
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
    let searchIndexDir: URL
    let offlineRootDir: URL
    let offlineDir: URL // Dedicated pure-MP4 folder: offline/videos/
    let offlineTmpDir: URL
    let offlineIndexURL: URL

    private let ioLock = NSLock()
    private var offlineRecords: [String: OfflineRecordModel] = [:]
    private var activeTasks: [Int: OfflineJob] = [:] // taskIdentifier -> job
    private var taskMap: [Int: URLSessionDownloadTask] = [:] // taskIdentifier -> live task
    private var resumeDataMap: [String: [String: Data]] = [:] // courId -> [role: resumeData]
    private var jobContexts: [String: OfflineJobContext] = [:] // courId -> context
    private let processQueue = DispatchQueue(label: "edu.nuaa.feitian.offline-process")
    private lazy var downloadSession: URLSession = {
        let cfg = URLSessionConfiguration.default
        cfg.httpMaximumConnectionsPerHost = 2
        cfg.timeoutIntervalForRequest = 60
        cfg.timeoutIntervalForResource = 3600
        return URLSession(configuration: cfg, delegate: self, delegateQueue: nil)
    }()

    override private init() {
        let appSupport = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first!
        baseDir = appSupport.appendingPathComponent("FeitianClassroom", isDirectory: true)
        prefsURL = baseDir.appendingPathComponent("prefs.json")
        notesDir = baseDir.appendingPathComponent("notes", isDirectory: true)
        searchIndexDir = baseDir.appendingPathComponent("search_index", isDirectory: true)
        offlineRootDir = baseDir.appendingPathComponent("offline", isDirectory: true)
        offlineDir = offlineRootDir.appendingPathComponent("videos", isDirectory: true)
        offlineTmpDir = offlineRootDir.appendingPathComponent("tmp", isDirectory: true)
        offlineIndexURL = offlineRootDir.appendingPathComponent("index.json")
        super.init()

        let fm = FileManager.default
        try? fm.createDirectory(at: notesDir, withIntermediateDirectories: true)
        try? fm.createDirectory(at: searchIndexDir, withIntermediateDirectories: true)
        try? fm.createDirectory(at: offlineRootDir, withIntermediateDirectories: true)
        try? fm.createDirectory(at: offlineDir, withIntermediateDirectories: true)
        try? fm.createDirectory(at: offlineTmpDir, withIntermediateDirectories: true)
        migrateLegacyOfflineVideos()
        loadOfflineIndex()
    }

    private func migrateLegacyOfflineVideos() {
        let fm = FileManager.default
        guard let items = try? fm.contentsOfDirectory(
            at: offlineRootDir,
            includingPropertiesForKeys: [.isRegularFileKey],
            options: []
        ) else {
            return
        }
        for url in items {
            let name = url.lastPathComponent
            if name.hasPrefix(".") { continue }
            guard url.pathExtension.lowercased() == "mp4" else { continue }
            let dest = offlineDir.appendingPathComponent(name)
            if !fm.fileExists(atPath: dest.path) {
                try? fm.moveItem(at: url, to: dest)
            }
        }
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

    // MARK: - Knowledge Search Index
    private func searchIndexFile(for teclId: String) -> URL {
        return searchIndexDir.appendingPathComponent("\(Self.sanitizeToken(teclId)).json")
    }

    func readAllSearchIndices() -> Data {
        ioLock.lock()
        defer { ioLock.unlock() }
        let fm = FileManager.default
        guard let files = try? fm.contentsOfDirectory(at: searchIndexDir, includingPropertiesForKeys: nil) else {
            return Data("{\"courses\":{}}".utf8)
        }
        var courses: [String: Any] = [:]
        for file in files where file.pathExtension.lowercased() == "json" {
            guard let data = try? Data(contentsOf: file),
                  let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
                continue
            }
            let key = (obj["teclId"] as? String).flatMap { $0.isEmpty ? nil : $0 }
                ?? file.deletingPathExtension().lastPathComponent
            courses[key] = obj
        }
        let payload: [String: Any] = ["courses": courses]
        return (try? JSONSerialization.data(withJSONObject: payload)) ?? Data("{\"courses\":{}}".utf8)
    }

    func writeSearchIndex(teclId: String, data: Data) -> Bool {
        let trimmed = teclId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty,
              let parsed = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            return false
        }
        var obj = parsed
        obj["teclId"] = trimmed
        guard let out = try? JSONSerialization.data(withJSONObject: obj) else { return false }
        ioLock.lock()
        defer { ioLock.unlock() }
        do {
            try fmEnsureSearchIndexDir()
            try out.write(to: searchIndexFile(for: trimmed), options: .atomic)
            return true
        } catch {
            return false
        }
    }

    private func fmEnsureSearchIndexDir() throws {
        try FileManager.default.createDirectory(at: searchIndexDir, withIntermediateDirectories: true)
    }

    func clearAllSearchIndices() -> Bool {
        ioLock.lock()
        defer { ioLock.unlock() }
        let fm = FileManager.default
        guard let files = try? fm.contentsOfDirectory(at: searchIndexDir, includingPropertiesForKeys: nil) else {
            return true
        }
        var ok = true
        for file in files where file.pathExtension.lowercased() == "json" {
            do {
                try fm.removeItem(at: file)
            } catch {
                ok = false
            }
        }
        return ok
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

    func listAllNotes() -> [[String: Any]] {
        ioLock.lock()
        defer { ioLock.unlock() }
        let fm = FileManager.default
        guard let files = try? fm.contentsOfDirectory(at: notesDir, includingPropertiesForKeys: nil) else {
            return []
        }
        var all: [[String: Any]] = []
        for file in files where file.pathExtension.lowercased() == "json" {
            let fallbackCourId = file.deletingPathExtension().lastPathComponent
            guard let data = try? Data(contentsOf: file),
                  let arr = try? JSONSerialization.jsonObject(with: data) as? [[String: Any]] else {
                continue
            }
            for var item in arr {
                if item["courId"] == nil {
                    item["courId"] = fallbackCourId
                }
                all.append(item)
            }
        }
        all.sort {
            let a = ($0["createdAt"] as? Double) ?? 0
            let b = ($1["createdAt"] as? Double) ?? 0
            return a > b
        }
        return all
    }

    func createNote(courId: String, payload: [String: Any]) -> [String: Any] {
        let noteId = "note-\(Int(Date().timeIntervalSince1970 * 1000))-\(Int.random(in: 100...999))"
        let timeSec = (payload["timeSec"] as? Double) ?? Double((payload["timeSec"] as? Int) ?? 0)
        let text = (payload["text"] as? String) ?? ""
        let slideTitle = payload["slideTitle"] as? String
        let courseName = payload["courseName"] as? String
        let teclId = payload["teclId"] as? String
        let teacherName = payload["teacherName"] as? String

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
        if let cn = courseName, !cn.isEmpty { note["courseName"] = cn }
        if let tid = teclId, !tid.isEmpty { note["teclId"] = tid }
        if let tn = teacherName, !tn.isEmpty { note["teacherName"] = tn }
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

    func updateNote(courId: String, noteId: String, text: String) -> [String: Any]? {
        ioLock.lock()
        defer { ioLock.unlock() }
        let file = notesFile(for: courId)
        guard let d = try? Data(contentsOf: file),
              var arr = try? JSONSerialization.jsonObject(with: d) as? [[String: Any]] else {
            return nil
        }
        guard let idx = arr.firstIndex(where: { ($0["id"] as? String) == noteId }) else {
            return nil
        }
        arr[idx]["text"] = text
        arr[idx]["updatedAt"] = Date().timeIntervalSince1970 * 1000
        let updated = arr[idx]
        if let out = try? JSONSerialization.data(withJSONObject: arr) {
            try? out.write(to: file, options: .atomic)
        }
        return updated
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
    func saveMarkdownBundleWithPanel(defaultName: String, content: String, imageNames: [String]) -> Bool {
        let validImages: [(safeName: String, url: URL)] = imageNames.compactMap { raw in
            let safe = URL(fileURLWithPath: raw).lastPathComponent
            guard let url = noteImageURL(fileName: safe) else { return nil }
            return (safe, url)
        }

        if validImages.isEmpty {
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

        // Strip .md extension so user chooses a clean bundle folder name
        let baseName = defaultName.lowercased().hasSuffix(".md")
            ? String(defaultName.dropLast(3))
            : defaultName
        let folderName = baseName.isEmpty ? "补天笔记导出" : baseName

        var saved = false
        let run = {
            let panel = NSSavePanel()
            panel.nameFieldStringValue = folderName
            panel.canCreateDirectories = true
            panel.title = "导出笔记文件夹（含截图）"
            panel.message = "将创建同名文件夹，内含 笔记.md 和 images/ 截图目录"
            if panel.runModal() == .OK, let dest = panel.url {
                let fm = FileManager.default
                let imagesDir = dest.appendingPathComponent("images", isDirectory: true)
                do {
                    try fm.createDirectory(at: imagesDir, withIntermediateDirectories: true)
                    let mdURL = dest.appendingPathComponent("笔记.md")
                    try Data(content.utf8).write(to: mdURL, options: .atomic)
                    for item in validImages {
                        let target = imagesDir.appendingPathComponent(item.safeName)
                        try? fm.removeItem(at: target)
                        try? fm.copyItem(at: item.url, to: target)
                    }
                    saved = true
                    DispatchQueue.main.async {
                        NSWorkspace.shared.activateFileViewerSelecting([mdURL])
                    }
                } catch {
                    saved = false
                }
            }
        }
        if Thread.isMainThread { run() } else { DispatchQueue.main.sync(execute: run) }
        return saved
    }

    private static func formatClock(_ seconds: Double) -> String {
        guard seconds.isFinite && seconds >= 0 else { return "00:00" }
        let total = Int(seconds.rounded(.down))
        let h = total / 3600
        let m = (total % 3600) / 60
        let s = total % 60
        return h > 0 ? String(format: "%d:%02d:%02d", h, m, s) : String(format: "%02d:%02d", m, s)
    }

    private static func escapeHTMLText(_ raw: String) -> String {
        return raw
            .replacingOccurrences(of: "&", with: "&amp;")
            .replacingOccurrences(of: "<", with: "&lt;")
            .replacingOccurrences(of: ">", with: "&gt;")
            .replacingOccurrences(of: "\"", with: "&quot;")
    }

    func saveTextFileWithPanel(defaultName: String, content: String, title: String) -> Bool {
        var saved = false
        let run = {
            let panel = NSSavePanel()
            panel.nameFieldStringValue = defaultName
            panel.canCreateDirectories = true
            panel.title = title
            if panel.runModal() == .OK, let dest = panel.url {
                do {
                    try Data(content.utf8).write(to: dest, options: .atomic)
                    saved = true
                    DispatchQueue.main.async {
                        NSWorkspace.shared.activateFileViewerSelecting([dest])
                    }
                } catch {
                    saved = false
                }
            }
        }
        if Thread.isMainThread { run() } else { DispatchQueue.main.sync(execute: run) }
        return saved
    }

    func saveTextFilesToFolderWithPanel(folderName: String, files: [(name: String, content: String)], title: String) -> Int {
        guard !files.isEmpty else { return 0 }
        let safeFolder = folderName
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: ":", with: "_")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let baseFolderName = safeFolder.isEmpty ? "字幕导出" : safeFolder

        var chosenParent: URL?
        let pick = {
            let panel = NSOpenPanel()
            panel.canChooseFiles = false
            panel.canChooseDirectories = true
            panel.canCreateDirectories = true
            panel.allowsMultipleSelection = false
            panel.prompt = "导出到此文件夹"
            panel.title = title
            panel.message = "将在此目录下新建「\(baseFolderName)」文件夹并保存 \(files.count) 个文件"
            if panel.runModal() == .OK {
                chosenParent = panel.url
            }
        }
        if Thread.isMainThread { pick() } else { DispatchQueue.main.sync(execute: pick) }
        guard let parentURL = chosenParent else { return 0 }

        let fm = FileManager.default
        let targetDir = parentURL.appendingPathComponent(baseFolderName, isDirectory: true)
        do {
            try fm.createDirectory(at: targetDir, withIntermediateDirectories: true)
        } catch {
            return 0
        }

        var written = 0
        for item in files {
            let safeName = URL(fileURLWithPath: item.name).lastPathComponent
            guard !safeName.isEmpty else { continue }
            let dest = targetDir.appendingPathComponent(safeName)
            if (try? Data(item.content.utf8).write(to: dest, options: .atomic)) != nil {
                written += 1
            }
        }
        if written > 0 {
            DispatchQueue.main.async {
                NSWorkspace.shared.activateFileViewerSelecting([targetDir])
            }
        }
        return written
    }

    func openOfflineFolder(fileName: String?) -> Bool {
        let fm = FileManager.default
        try? fm.createDirectory(at: offlineDir, withIntermediateDirectories: true)
        var ok = false
        let run = {
            if let name = fileName, !name.isEmpty, let fileURL = self.offlineVideoURL(fileName: name) {
                NSWorkspace.shared.activateFileViewerSelecting([fileURL])
                ok = true
            } else {
                ok = NSWorkspace.shared.open(self.offlineDir)
            }
        }
        if Thread.isMainThread { run() } else { DispatchQueue.main.sync(execute: run) }
        return ok
    }

    func exportNotesPDFWithPanel(
        defaultName: String,
        courseName: String,
        lectureTitle: String,
        teacherName: String,
        notes: [[String: Any]]
    ) -> Bool {
        let sorted = notes.sorted {
            let a = ($0["timeSec"] as? Double) ?? Double(($0["timeSec"] as? Int) ?? 0)
            let b = ($1["timeSec"] as? Double) ?? Double(($1["timeSec"] as? Int) ?? 0)
            return a < b
        }

        let pdfName = defaultName.lowercased().hasSuffix(".pdf") ? defaultName : "\(defaultName).pdf"
        var destURL: URL?
        let pickPanel = {
            let panel = NSSavePanel()
            panel.nameFieldStringValue = pdfName
            panel.canCreateDirectories = true
            panel.title = "导出 PDF 笔记（图文一体）"
            if panel.runModal() == .OK {
                destURL = panel.url
            }
        }
        if Thread.isMainThread { pickPanel() } else { DispatchQueue.main.sync(execute: pickPanel) }
        guard let dest = destURL else { return false }

        let pageW: CGFloat = 595.28 // A4 width in pt
        let pageH: CGFloat = 841.89 // A4 height in pt
        let marginX: CGFloat = 42
        let marginTop: CGFloat = 44
        let marginBottom: CGFloat = 46
        let contentW = pageW - marginX * 2
        let maxY = pageH - marginBottom

        var mediaBox = CGRect(x: 0, y: 0, width: pageW, height: pageH)
        guard let pdfCtx = CGContext(dest as CFURL, mediaBox: &mediaBox, nil) else {
            return false
        }

        let titleFont = NSFont.systemFont(ofSize: 19, weight: .semibold)
        let metaFont = NSFont.systemFont(ofSize: 10.5, weight: .regular)
        let badgeFont = NSFont.monospacedDigitSystemFont(ofSize: 9.5, weight: .semibold)
        let slideFont = NSFont.systemFont(ofSize: 10.5, weight: .medium)
        let bodyFont = NSFont.systemFont(ofSize: 11.5, weight: .regular)
        let footerFont = NSFont.systemFont(ofSize: 9, weight: .regular)

        let inkColor = NSColor(calibratedRed: 0.14, green: 0.15, blue: 0.19, alpha: 1.0)
        let mutedColor = NSColor(calibratedRed: 0.40, green: 0.42, blue: 0.48, alpha: 1.0)
        let accentColor = NSColor(calibratedRed: 0.32, green: 0.36, blue: 0.55, alpha: 1.0)
        let badgeBg = NSColor(calibratedRed: 0.90, green: 0.91, blue: 0.97, alpha: 1.0)
        let borderColor = NSColor(calibratedRed: 0.85, green: 0.86, blue: 0.90, alpha: 1.0)

        var pageNum = 0
        var y: CGFloat = marginTop

        func drawFooter() {
            let text = "第 \(pageNum) 页 · 补天云课堂笔记"
            let attrs: [NSAttributedString.Key: Any] = [.font: footerFont, .foregroundColor: mutedColor]
            let size = (text as NSString).size(withAttributes: attrs)
            let rect = CGRect(x: (pageW - size.width) / 2, y: pageH - 28, width: size.width, height: size.height)
            (text as NSString).draw(in: rect, withAttributes: attrs)
        }

        func beginPage() {
            pageNum += 1
            pdfCtx.beginPDFPage(nil)
            // White background in native bottom-left PDF coordinates
            pdfCtx.setFillColor(NSColor.white.cgColor)
            pdfCtx.fill(mediaBox)
            // Flip CTM to top-left origin so NSGraphicsContext(flipped: true) renders upright!
            pdfCtx.saveGState()
            pdfCtx.translateBy(x: 0, y: pageH)
            pdfCtx.scaleBy(x: 1, y: -1)
            let nsCtx = NSGraphicsContext(cgContext: pdfCtx, flipped: true)
            NSGraphicsContext.saveGraphicsState()
            NSGraphicsContext.current = nsCtx
            y = marginTop
        }

        func endPage() {
            drawFooter()
            NSGraphicsContext.restoreGraphicsState()
            pdfCtx.restoreGState()
            pdfCtx.endPDFPage()
        }

        // First page header
        beginPage()
        let titleAttr: [NSAttributedString.Key: Any] = [.font: titleFont, .foregroundColor: inkColor]
        let titleBox = (courseName as NSString).boundingRect(
            with: CGSize(width: contentW, height: 120),
            options: [.usesLineFragmentOrigin, .usesFontLeading],
            attributes: titleAttr
        )
        (courseName as NSString).draw(
            with: CGRect(x: marginX, y: y, width: contentW, height: ceil(titleBox.height) + 4),
            options: [.usesLineFragmentOrigin, .usesFontLeading],
            attributes: titleAttr
        )
        y += ceil(titleBox.height) + 6

        let df = DateFormatter()
        df.dateFormat = "yyyy-MM-dd HH:mm"
        var metaParts: [String] = []
        if !lectureTitle.isEmpty { metaParts.append(lectureTitle) }
        if !teacherName.isEmpty { metaParts.append("主讲：\(teacherName)") }
        metaParts.append("导出：\(df.string(from: Date()))")
        metaParts.append("共 \(sorted.count) 条")
        let metaLine = metaParts.joined(separator: "  ·  ")
        (metaLine as NSString).draw(
            in: CGRect(x: marginX, y: y, width: contentW, height: 18),
            withAttributes: [.font: metaFont, .foregroundColor: mutedColor]
        )
        y += 22

        borderColor.setStroke()
        let rule = NSBezierPath()
        rule.lineWidth = 0.75
        rule.move(to: CGPoint(x: marginX, y: y))
        rule.line(to: CGPoint(x: pageW - marginX, y: y))
        rule.stroke()
        y += 18

        // Render each note cleanly
        let paraStyle = NSMutableParagraphStyle()
        paraStyle.lineSpacing = 3.5

        for item in sorted {
            let timeSec = (item["timeSec"] as? Double) ?? Double((item["timeSec"] as? Int) ?? 0)
            let timeLabel = Self.formatClock(timeSec)
            let slideTitle = ((item["slideTitle"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let text = ((item["text"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)

            var loadedImg: NSImage?
            var imgDrawSize = CGSize.zero
            if let imgName = item["imageName"] as? String,
               let imgURL = noteImageURL(fileName: imgName),
               let img = NSImage(contentsOf: imgURL) {
                let rawW = max(1, img.size.width)
                let rawH = max(1, img.size.height)
                var w = contentW
                var h = w * (rawH / rawW)
                if h > 340 {
                    h = 340
                    w = h * (rawW / rawH)
                }
                loadedImg = img
                imgDrawSize = CGSize(width: w, height: h)
            }

            let headerH: CGFloat = 22
            let minNeeded = headerH + (loadedImg != nil ? min(imgDrawSize.height + 10, 220) : 24)
            if y + minNeeded > maxY && y > marginTop + 20 {
                endPage()
                beginPage()
            }

            // Timestamp pill
            let bAttrs: [NSAttributedString.Key: Any] = [.font: badgeFont, .foregroundColor: accentColor]
            let bSize = (timeLabel as NSString).size(withAttributes: bAttrs)
            let pillRect = CGRect(x: marginX, y: y, width: bSize.width + 14, height: 18)
            let pillPath = NSBezierPath(roundedRect: pillRect, xRadius: 9, yRadius: 9)
            badgeBg.setFill()
            pillPath.fill()
            (timeLabel as NSString).draw(
                at: CGPoint(x: pillRect.minX + 7, y: pillRect.minY + (18 - bSize.height) / 2),
                withAttributes: bAttrs
            )

            if !slideTitle.isEmpty {
                let sAttrs: [NSAttributedString.Key: Any] = [.font: slideFont, .foregroundColor: mutedColor]
                (slideTitle as NSString).draw(
                    in: CGRect(x: pillRect.maxX + 8, y: y + 2, width: contentW - pillRect.width - 8, height: 16),
                    withAttributes: sAttrs
                )
            }
            y += headerH + 6

            // Embedded screenshot image (scaled to aspect ratio)
            if let img = loadedImg {
                if y + imgDrawSize.height + 6 > maxY && y > marginTop + 30 {
                    endPage()
                    beginPage()
                }
                let imgX = marginX + (contentW - imgDrawSize.width) / 2
                let imgRect = CGRect(x: imgX, y: y, width: imgDrawSize.width, height: imgDrawSize.height)
                let framePath = NSBezierPath(roundedRect: imgRect, xRadius: 6, yRadius: 6)
                NSGraphicsContext.saveGraphicsState()
                framePath.addClip()
                img.draw(in: imgRect, from: .zero, operation: .sourceOver, fraction: 1.0, respectFlipped: true, hints: nil)
                NSGraphicsContext.restoreGraphicsState()
                borderColor.setStroke()
                framePath.lineWidth = 0.75
                framePath.stroke()
                y += imgDrawSize.height + 10
            }

            // Note body text
            if !text.isEmpty {
                let tAttrs: [NSAttributedString.Key: Any] = [
                    .font: bodyFont,
                    .foregroundColor: inkColor,
                    .paragraphStyle: paraStyle,
                ]
                let tBox = (text as NSString).boundingRect(
                    with: CGSize(width: contentW, height: .greatestFiniteMagnitude),
                    options: [.usesLineFragmentOrigin, .usesFontLeading],
                    attributes: tAttrs
                )
                let drawH = ceil(tBox.height) + 4
                if y + drawH > maxY && y > marginTop + 30 {
                    endPage()
                    beginPage()
                }
                (text as NSString).draw(
                    with: CGRect(x: marginX, y: y, width: contentW, height: drawH),
                    options: [.usesLineFragmentOrigin, .usesFontLeading],
                    attributes: tAttrs
                )
                y += drawH + 6
            }

            // Spacing & faint divider between notes
            y += 10
            if y < maxY - 20 {
                NSColor(calibratedRed: 0.91, green: 0.92, blue: 0.95, alpha: 1.0).setStroke()
                let sep = NSBezierPath()
                sep.lineWidth = 0.5
                sep.move(to: CGPoint(x: marginX, y: y))
                sep.line(to: CGPoint(x: pageW - marginX, y: y))
                sep.stroke()
                y += 16
            }
        }

        endPage()
        pdfCtx.closePDF()

        DispatchQueue.main.async {
            NSWorkspace.shared.activateFileViewerSelecting([dest])
        }
        return true
    }

    func exportNotesHTMLWithPanel(
        defaultName: String,
        courseName: String,
        lectureTitle: String,
        teacherName: String,
        notes: [[String: Any]]
    ) -> Bool {
        let sorted = notes.sorted {
            let a = ($0["timeSec"] as? Double) ?? Double(($0["timeSec"] as? Int) ?? 0)
            let b = ($1["timeSec"] as? Double) ?? Double(($1["timeSec"] as? Int) ?? 0)
            return a < b
        }

        let htmlName = defaultName.lowercased().hasSuffix(".html") ? defaultName : "\(defaultName).html"
        var destURL: URL?
        let pickPanel = {
            let panel = NSSavePanel()
            panel.nameFieldStringValue = htmlName
            panel.canCreateDirectories = true
            panel.title = "导出单文件网页笔记（图文一体）"
            if panel.runModal() == .OK {
                destURL = panel.url
            }
        }
        if Thread.isMainThread { pickPanel() } else { DispatchQueue.main.sync(execute: pickPanel) }
        guard let dest = destURL else { return false }

        let df = DateFormatter()
        df.dateFormat = "yyyy-MM-dd HH:mm"
        let esc = Self.escapeHTMLText

        var cards = ""
        for item in sorted {
            let timeSec = (item["timeSec"] as? Double) ?? Double((item["timeSec"] as? Int) ?? 0)
            let timeLabel = Self.formatClock(timeSec)
            let slideTitle = ((item["slideTitle"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let text = ((item["text"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)

            var imgTag = ""
            if let imgName = item["imageName"] as? String,
               let imgURL = noteImageURL(fileName: imgName),
               let pngData = try? Data(contentsOf: imgURL) {
                let b64 = pngData.base64EncodedString()
                imgTag = "<img src=\"data:image/png;base64,\(b64)\" alt=\"课堂截图 \(esc(timeLabel))\" />"
            }

            let textTag = text.isEmpty ? "" : "<p>\(esc(text).replacingOccurrences(of: "\n", with: "<br/>"))</p>"
            let slideTag = slideTitle.isEmpty ? "" : "<span class=\"slide\">\(esc(slideTitle))</span>"
            cards += """
            <article class="note">
              <div class="note-head"><span class="badge">\(esc(timeLabel))</span>\(slideTag)</div>
              \(imgTag)
              \(textTag)
            </article>
            """
        }

        let html = """
        <!doctype html>
        <html lang="zh-CN">
        <head>
          <meta charset="utf-8" />
          <meta name="viewport" content="width=device-width, initial-scale=1" />
          <title>\(esc(courseName)) · 课堂笔记</title>
          <style>
            :root { color-scheme: light dark; }
            body { font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif; margin: 0; padding: 36px 20px; background: #F7F7FA; color: #1E1F26; line-height: 1.65; }
            .wrap { max-width: 820px; margin: 0 auto; }
            header { margin-bottom: 28px; padding-bottom: 16px; border-bottom: 1px solid rgba(30,31,38,0.12); }
            h1 { margin: 0 0 8px; font-size: 26px; font-weight: 650; letter-spacing: -0.02em; }
            .meta { font-size: 13px; color: #646674; }
            .note { background: #FFFFFF; border-radius: 16px; padding: 20px; margin-bottom: 16px; box-shadow: 0 4px 16px rgba(30,31,38,0.05); border: 1px solid rgba(30,31,38,0.06); }
            .note-head { display: flex; align-items: center; gap: 10px; margin-bottom: 12px; }
            .badge { display: inline-block; padding: 2px 10px; border-radius: 999px; background: #DEE1F9; color: #3D497A; font-size: 12px; font-weight: 600; font-variant-numeric: tabular-nums; }
            .slide { font-size: 13px; color: #646674; }
            img { display: block; width: 100%; height: auto; border-radius: 10px; margin: 8px 0 12px; border: 1px solid rgba(30,31,38,0.08); }
            p { margin: 0; font-size: 14px; white-space: pre-wrap; }
            @media (prefers-color-scheme: dark) {
              body { background: #0D0E12; color: #E5E4F0; }
              header { border-bottom-color: rgba(229,228,240,0.12); }
              .meta, .slide { color: #9A9BA8; }
              .note { background: #181920; border-color: rgba(229,228,240,0.08); box-shadow: none; }
              .badge { background: #373A4D; color: #BDC5EE; }
              img { border-color: rgba(229,228,240,0.1); }
            }
            @media print {
              body { background: #fff; padding: 0; }
              .note { box-shadow: none; break-inside: avoid; border-color: #ddd; }
            }
          </style>
        </head>
        <body>
          <div class="wrap">
            <header>
              <h1>\(esc(courseName))</h1>
              <div class="meta">\(esc(lectureTitle))\(teacherName.isEmpty ? "" : " · 主讲：" + esc(teacherName)) · 导出：\(df.string(from: Date())) · 共 \(sorted.count) 条笔记</div>
            </header>
            \(cards)
          </div>
        </body>
        </html>
        """

        do {
            try Data(html.utf8).write(to: dest, options: .atomic)
            DispatchQueue.main.async {
                NSWorkspace.shared.activateFileViewerSelecting([dest])
            }
            return true
        } catch {
            return false
        }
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

    private func makeDownloadRequest(_ url: URL) -> URLRequest {
        var req = URLRequest(url: url)
        req.setValue("https://ft.nuaa.edu.cn/", forHTTPHeaderField: "Referer")
        if let cookie = CookieStore.shared.header(for: url) {
            req.setValue(cookie, forHTTPHeaderField: "Cookie")
        }
        return req
    }

    func startOfflineDownload(payload: [String: Any]) -> OfflineRecordModel? {
        guard let courId = payload["courId"] as? String else { return nil }
        let primaryUrlStr = (payload["primaryUrl"] as? String) ?? (payload["rawUrl"] as? String) ?? ""
        guard let primaryURL = URL(string: primaryUrlStr), Self.isAllowedNuaaURL(primaryURL) else {
            return nil
        }

        let viewMode = (payload["viewMode"] as? String) ?? "ppt"
        let quality = (payload["quality"] as? String) ?? "original"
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

        let tmpBase = offlineTmpDir.appendingPathComponent("tmp_\(baseToken)_\(Int(Date().timeIntervalSince1970))")
        let ctx = OfflineJobContext(
            courId: courId,
            viewMode: viewMode,
            quality: quality,
            primaryUrlStr: primaryURL.absoluteString,
            secondaryUrlStr: secondaryURL?.absoluteString,
            audioUrlStr: audioURL?.absoluteString,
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

        let pTask = downloadSession.downloadTask(with: makeDownloadRequest(primaryURL))
        ioLock.lock()
        offlineRecords[courId] = record
        jobContexts[courId] = ctx
        resumeDataMap.removeValue(forKey: courId)
        activeTasks[pTask.taskIdentifier] = OfflineJob(courId: courId, role: "primary")
        taskMap[pTask.taskIdentifier] = pTask
        saveOfflineIndex()
        ioLock.unlock()
        pTask.resume()

        if let sURL = secondaryURL {
            let sTask = downloadSession.downloadTask(with: makeDownloadRequest(sURL))
            ioLock.lock()
            activeTasks[sTask.taskIdentifier] = OfflineJob(courId: courId, role: "secondary")
            taskMap[sTask.taskIdentifier] = sTask
            ioLock.unlock()
            sTask.resume()
        }
        if let aURL = audioURL {
            let aTask = downloadSession.downloadTask(with: makeDownloadRequest(aURL))
            ioLock.lock()
            activeTasks[aTask.taskIdentifier] = OfflineJob(courId: courId, role: "audio")
            taskMap[aTask.taskIdentifier] = aTask
            ioLock.unlock()
            aTask.resume()
        }

        return record
    }

    func pauseOffline(courId: String) -> OfflineRecordModel? {
        var tasksToCancel: [(role: String, task: URLSessionDownloadTask)] = []
        var updatedRecord: OfflineRecordModel?

        ioLock.lock()
        guard let ctx = jobContexts[courId],
              var rec = offlineRecords[courId],
              rec.status == "downloading" else {
            ioLock.unlock()
            return nil
        }
        ctx.isPaused = true
        rec.status = "paused"
        rec.stage = "已暂停"
        rec.speedBytesPerSec = 0
        offlineRecords[courId] = rec
        updatedRecord = rec

        let matchingIds = activeTasks.compactMap { id, job in job.courId == courId ? id : nil }
        for id in matchingIds {
            if let job = activeTasks.removeValue(forKey: id),
               let task = taskMap.removeValue(forKey: id) {
                tasksToCancel.append((job.role, task))
            }
        }
        saveOfflineIndex()
        ioLock.unlock()

        for item in tasksToCancel {
            item.task.cancel { [weak self] data in
                guard let self = self, let d = data else { return }
                self.ioLock.lock()
                if self.jobContexts[courId]?.isPaused == true {
                    var roleMap = self.resumeDataMap[courId] ?? [:]
                    roleMap[item.role] = d
                    self.resumeDataMap[courId] = roleMap
                }
                self.ioLock.unlock()
            }
        }
        return updatedRecord
    }

    func resumeOffline(courId: String) -> OfflineRecordModel? {
        var tasksToStart: [URLSessionDownloadTask] = []
        var updatedRecord: OfflineRecordModel?

        ioLock.lock()
        guard let ctx = jobContexts[courId],
              var rec = offlineRecords[courId],
              rec.status == "paused" else {
            ioLock.unlock()
            return nil
        }
        ctx.isPaused = false
        ctx.lastSpeedSampleTime = CFAbsoluteTimeGetCurrent()
        ctx.lastSpeedSampleBytes = ctx.totalReceived
        ctx.smoothedSpeed = 0

        rec.status = "downloading"
        rec.stage = "下载中"
        rec.speedBytesPerSec = 0
        offlineRecords[courId] = rec
        updatedRecord = rec

        let savedResume = resumeDataMap.removeValue(forKey: courId) ?? [:]

        func enqueue(role: String, urlStr: String?) {
            let task: URLSessionDownloadTask
            if let rData = savedResume[role] {
                task = downloadSession.downloadTask(withResumeData: rData)
            } else if let s = urlStr, let u = URL(string: s), Self.isAllowedNuaaURL(u) {
                task = downloadSession.downloadTask(with: makeDownloadRequest(u))
            } else {
                return
            }
            activeTasks[task.taskIdentifier] = OfflineJob(courId: courId, role: role)
            taskMap[task.taskIdentifier] = task
            tasksToStart.append(task)
        }

        if ctx.needPrimary && !ctx.primaryDone {
            enqueue(role: "primary", urlStr: ctx.primaryUrlStr)
        }
        if ctx.needSecondary && !ctx.secondaryDone {
            enqueue(role: "secondary", urlStr: ctx.secondaryUrlStr)
        }
        if ctx.needAudio && !ctx.audioDone {
            enqueue(role: "audio", urlStr: ctx.audioUrlStr)
        }
        saveOfflineIndex()
        ioLock.unlock()

        for t in tasksToStart { t.resume() }
        return updatedRecord
    }

    func deleteOffline(courId: String) {
        var toCancel: [URLSessionDownloadTask] = []
        var tempFiles: [URL] = []

        ioLock.lock()
        let matchingIds = activeTasks.compactMap { id, job in job.courId == courId ? id : nil }
        for id in matchingIds {
            activeTasks.removeValue(forKey: id)
            if let task = taskMap.removeValue(forKey: id) {
                toCancel.append(task)
            }
        }
        resumeDataMap.removeValue(forKey: courId)
        if let ctx = jobContexts.removeValue(forKey: courId) {
            tempFiles.append(ctx.primaryTemp)
            if let st = ctx.secondaryTemp { tempFiles.append(st) }
            if let at = ctx.audioTemp { tempFiles.append(at) }
        }
        if let rec = offlineRecords.removeValue(forKey: courId) {
            let primaryName = URL(fileURLWithPath: rec.fileName).lastPathComponent
            try? FileManager.default.removeItem(at: offlineDir.appendingPathComponent(primaryName))
            try? FileManager.default.removeItem(at: offlineRootDir.appendingPathComponent(primaryName))
            if let sec = rec.secondaryFileName {
                let secName = URL(fileURLWithPath: sec).lastPathComponent
                try? FileManager.default.removeItem(at: offlineDir.appendingPathComponent(secName))
                try? FileManager.default.removeItem(at: offlineRootDir.appendingPathComponent(secName))
            }
            saveOfflineIndex()
        }
        ioLock.unlock()

        for t in toCancel { t.cancel() }
        for u in tempFiles { try? FileManager.default.removeItem(at: u) }
    }

    func offlineVideoURL(fileName: String) -> URL? {
        let safe = URL(fileURLWithPath: fileName).lastPathComponent
        guard !safe.isEmpty, safe.hasSuffix(".mp4") else { return nil }
        let url = offlineDir.appendingPathComponent(safe)
        if FileManager.default.fileExists(atPath: url.path) {
            return url
        }
        let legacyURL = offlineRootDir.appendingPathComponent(safe)
        return FileManager.default.fileExists(atPath: legacyURL.path) ? legacyURL : nil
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
        taskMap.removeValue(forKey: downloadTask.taskIdentifier)
        guard let job = activeTasks.removeValue(forKey: downloadTask.taskIdentifier),
              let ctx = jobContexts[job.courId],
              !ctx.isPaused else {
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
        let isCancelled = (error as NSError).code == NSURLErrorCancelled
        ioLock.lock()
        taskMap.removeValue(forKey: task.taskIdentifier)
        if let job = activeTasks.removeValue(forKey: task.taskIdentifier) {
            let paused = jobContexts[job.courId]?.isPaused == true
            if isCancelled || paused {
                ioLock.unlock()
                return
            }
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

    private func targetShortSide(for quality: String) -> Int? {
        switch quality {
        case "480p": return 480
        case "540p": return 540
        case "720p": return 720
        default: return nil
        }
    }

    private func targetVideoBitrate(for quality: String, sourceBitrate: Float) -> Int {
        let src = sourceBitrate > 0 ? Double(sourceBitrate) : 0
        switch quality {
        case "480p":
            let base = src > 0 ? Int(src * 0.45) : 400_000
            return min(400_000, max(220_000, base))
        case "540p":
            let base = src > 0 ? Int(src * 0.55) : 580_000
            return min(580_000, max(300_000, base))
        default: // 720p
            let base = src > 0 ? Int(src * 0.65) : 950_000
            return min(950_000, max(450_000, base))
        }
    }

    private func evenInt(_ value: Double) -> Int {
        let n = max(2, Int(value.rounded()))
        return n % 2 == 0 ? n : n - 1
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

        let wantsTranscode = targetShortSide(for: ctx.quality) != nil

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
            } else if wantsTranscode {
                updateOfflineStage(courId: ctx.courId, stage: "压缩转码中", progress: 0.66)
                primaryOK = exportAsset(sourceURL: ctx.primaryTemp, destURL: ctx.primaryDest, quality: ctx.quality, courId: ctx.courId, baseProgress: 0.66, progressSpan: ctx.needSecondary ? 0.17 : 0.32)
            } else {
                primaryOK = moveReplace(from: ctx.primaryTemp, to: ctx.primaryDest)
            }
        } else if wantsTranscode {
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
            if wantsTranscode {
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
        if quality == "original" || targetShortSide(for: quality) == nil {
            return runPassthroughExport(asset: asset, destURL: destURL, courId: courId, baseProgress: baseProgress, progressSpan: progressSpan)
        }
        if transcodeWithAssetWriter(asset: asset, destURL: destURL, quality: quality, courId: courId, baseProgress: baseProgress, progressSpan: progressSpan) {
            return true
        }
        // Safe fallback: passthrough (never inflate with AVAssetExportPreset1280x720!)
        return runPassthroughExport(asset: asset, destURL: destURL, courId: courId, baseProgress: baseProgress, progressSpan: progressSpan)
    }

    private func runPassthroughExport(asset: AVAsset, destURL: URL, courId: String, baseProgress: Double, progressSpan: Double) -> Bool {
        guard let session = AVAssetExportSession(asset: asset, presetName: AVAssetExportPresetPassthrough) else {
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
            updateOfflineStage(courId: courId, stage: "封装保存中", progress: baseProgress + Double(session.progress) * progressSpan)
        }
        return session.status == .completed
    }

    /// Hardware VideoToolbox H.264/AAC transcoder with tight target bitrates.
    /// Avoids macOS AVAssetExportPreset1280x720 inflating 1.5 Mbps lecture MP4s to 3 GB.
    private func transcodeWithAssetWriter(
        asset: AVAsset,
        destURL: URL,
        quality: String,
        courId: String,
        baseProgress: Double,
        progressSpan: Double
    ) -> Bool {
        guard let maxShort = targetShortSide(for: quality),
              let srcVideo = asset.tracks(withMediaType: .video).first else {
            return false
        }

        let natural = srcVideo.naturalSize
        let transformed = natural.applying(srcVideo.preferredTransform)
        let dispW = Double(abs(transformed.width))
        let dispH = Double(abs(transformed.height))
        guard dispW > 0, dispH > 0 else { return false }

        // Compute aspect-preserving target dimensions (never upscale!)
        let curShort = min(dispW, dispH)
        let scale = curShort > Double(maxShort) ? Double(maxShort) / curShort : 1.0
        // Note: AVAssetWriter videoSettings expect natural (unrotated) dimensions when `transform` is set
        let outW = evenInt(Double(abs(natural.width)) * scale)
        let outH = evenInt(Double(abs(natural.height)) * scale)
        let bitrate = targetVideoBitrate(for: quality, sourceBitrate: srcVideo.estimatedDataRate)
        let durationSec = max(1.0, CMTimeGetSeconds(asset.duration))

        try? FileManager.default.removeItem(at: destURL)
        guard let reader = try? AVAssetReader(asset: asset),
              let writer = try? AVAssetWriter(outputURL: destURL, fileType: .mp4) else {
            return false
        }
        writer.shouldOptimizeForNetworkUse = true

        // Video reader output + H.264 writer input
        let videoReadSettings: [String: Any] = [
            kCVPixelBufferPixelFormatTypeKey as String: Int(kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange),
        ]
        let videoOutput = AVAssetReaderTrackOutput(track: srcVideo, outputSettings: videoReadSettings)
        videoOutput.alwaysCopiesSampleData = false
        guard reader.canAdd(videoOutput) else { return false }
        reader.add(videoOutput)

        let videoWriteSettings: [String: Any] = [
            AVVideoCodecKey: AVVideoCodecType.h264,
            AVVideoWidthKey: outW,
            AVVideoHeightKey: outH,
            AVVideoCompressionPropertiesKey: [
                AVVideoAverageBitRateKey: bitrate,
                AVVideoProfileLevelKey: AVVideoProfileLevelH264HighAutoLevel,
                AVVideoMaxKeyFrameIntervalKey: 60,
                AVVideoAllowFrameReorderingKey: true,
            ],
        ]
        let videoInput = AVAssetWriterInput(mediaType: .video, outputSettings: videoWriteSettings)
        videoInput.expectsMediaDataInRealTime = false
        videoInput.transform = srcVideo.preferredTransform
        guard writer.canAdd(videoInput) else { return false }
        writer.add(videoInput)

        // Optional audio reader output + AAC writer input
        var audioOutput: AVAssetReaderTrackOutput?
        var audioInput: AVAssetWriterInput?
        if let srcAudio = asset.tracks(withMediaType: .audio).first {
            let audioReadSettings: [String: Any] = [
                AVFormatIDKey: kAudioFormatLinearPCM,
            ]
            let aOut = AVAssetReaderTrackOutput(track: srcAudio, outputSettings: audioReadSettings)
            aOut.alwaysCopiesSampleData = false

            let is720 = (quality == "720p")
            let audioWriteSettings: [String: Any] = [
                AVFormatIDKey: kAudioFormatMPEG4AAC,
                AVSampleRateKey: 44100,
                AVNumberOfChannelsKey: is720 ? 2 : 1,
                AVEncoderBitRateKey: is720 ? 96_000 : 64_000,
            ]
            let aIn = AVAssetWriterInput(mediaType: .audio, outputSettings: audioWriteSettings)
            aIn.expectsMediaDataInRealTime = false
            if reader.canAdd(aOut) && writer.canAdd(aIn) {
                reader.add(aOut)
                writer.add(aIn)
                audioOutput = aOut
                audioInput = aIn
            }
        }

        guard writer.startWriting(), reader.startReading() else {
            return false
        }
        writer.startSession(atSourceTime: .zero)

        let group = DispatchGroup()
        let videoQueue = DispatchQueue(label: "edu.nuaa.feitian.transcode.video")
        var lastProgressUpdate = CFAbsoluteTimeGetCurrent()
        let progressLock = NSLock()
        var cancelled = false
        let isCancelled: () -> Bool = {
            progressLock.lock()
            let v = cancelled
            progressLock.unlock()
            return v
        }
        let markCancelled: () -> Void = {
            progressLock.lock()
            cancelled = true
            progressLock.unlock()
        }

        group.enter()
        videoInput.requestMediaDataWhenReady(on: videoQueue) { [weak self] in
            while videoInput.isReadyForMoreMediaData {
                if isCancelled() || writer.status == .failed || reader.status == .failed {
                    videoInput.markAsFinished()
                    group.leave()
                    return
                }
                if let sample = videoOutput.copyNextSampleBuffer() {
                    if !videoInput.append(sample) {
                        markCancelled()
                        videoInput.markAsFinished()
                        group.leave()
                        return
                    }
                    let now = CFAbsoluteTimeGetCurrent()
                    progressLock.lock()
                    let shouldUpdate = now - lastProgressUpdate >= 0.4
                    if shouldUpdate { lastProgressUpdate = now }
                    progressLock.unlock()
                    if shouldUpdate {
                        let pts = CMTimeGetSeconds(CMSampleBufferGetPresentationTimeStamp(sample))
                        if pts.isFinite && pts >= 0 {
                            let ratio = min(1.0, pts / durationSec)
                            self?.updateOfflineStage(courId: courId, stage: "压缩转码中", progress: baseProgress + ratio * progressSpan)
                        }
                    }
                } else {
                    videoInput.markAsFinished()
                    group.leave()
                    return
                }
            }
        }

        if let aOut = audioOutput, let aIn = audioInput {
            let audioQueue = DispatchQueue(label: "edu.nuaa.feitian.transcode.audio")
            group.enter()
            aIn.requestMediaDataWhenReady(on: audioQueue) {
                while aIn.isReadyForMoreMediaData {
                    if isCancelled() || writer.status == .failed || reader.status == .failed {
                        aIn.markAsFinished()
                        group.leave()
                        return
                    }
                    if let sample = aOut.copyNextSampleBuffer() {
                        if !aIn.append(sample) {
                            markCancelled()
                            aIn.markAsFinished()
                            group.leave()
                            return
                        }
                    } else {
                        aIn.markAsFinished()
                        group.leave()
                        return
                    }
                }
            }
        }

        group.wait()

        if isCancelled() || reader.status == .failed || writer.status == .failed {
            writer.cancelWriting()
            reader.cancelReading()
            try? FileManager.default.removeItem(at: destURL)
            return false
        }

        let finishSem = DispatchSemaphore(value: 0)
        writer.finishWriting {
            finishSem.signal()
        }
        finishSem.wait()
        return writer.status == .completed
    }
}
