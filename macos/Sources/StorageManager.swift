import Foundation
import Cocoa
import AVFoundation
import CoreMedia
import CryptoKit
import CoreVideo
import Darwin

enum StoragePathHelper {
    static func resolveBaseDir() -> URL {
        if let envPath = ProcessInfo.processInfo.environment["FEITIAN_DATA_DIR"]?.trimmingCharacters(in: .whitespacesAndNewlines),
           !envPath.isEmpty {
            return URL(fileURLWithPath: envPath, isDirectory: true)
        }
        let appSupport = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first!
        return appSupport.appendingPathComponent("FeitianClassroom", isDirectory: true)
    }

    /// Reliable atomic file write using a unique temp file + fsync + rename.
    /// Returns nil on success, or an Error describing the failure.
    @discardableResult
    static func writeDataAtomically(_ data: Data, to url: URL) -> Error? {
        let fm = FileManager.default
        let dir = url.deletingLastPathComponent()
        do {
            try fm.createDirectory(at: dir, withIntermediateDirectories: true)
        } catch {
            return error
        }
        let tmpName = ".\(url.lastPathComponent).tmp.\(UUID().uuidString)"
        let tmpURL = dir.appendingPathComponent(tmpName)
        do {
            try data.write(to: tmpURL, options: [])
            let fd = Darwin.open(tmpURL.path, O_RDONLY)
            if fd >= 0 {
                _ = Darwin.fsync(fd)
                Darwin.close(fd)
            }
            if fm.fileExists(atPath: url.path) {
                var resultURL: NSURL?
                try fm.replaceItem(at: url, withItemAt: tmpURL, backupItemName: nil, options: [], resultingItemURL: &resultURL)
            } else {
                try fm.moveItem(at: tmpURL, to: url)
            }
            return nil
        } catch {
            try? fm.removeItem(at: tmpURL)
            return error
        }
    }

    static func sanitizeExportFilename(_ raw: String, fallback: String) -> String {
        let illegal = CharacterSet(charactersIn: "\\/:*?\"<>|\u{0000}\r\n\t")
        let cleaned = raw.unicodeScalars.map { illegal.contains($0) ? Character("_") : Character($0) }
        var s = String(cleaned).trimmingCharacters(in: CharacterSet(charactersIn: " ."))
        while s.contains("__") { s = s.replacingOccurrences(of: "__", with: "_") }
        if s.count > 120 { s = String(s.prefix(120)) }
        return s.isEmpty ? fallback : s
    }

    static func hasPngHeader(_ data: Data) -> Bool {
        let magic: [UInt8] = [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]
        guard data.count >= magic.count else { return false }
        return data.prefix(magic.count).elementsEqual(magic)
    }

    static func isTextOrHtmlHeader(_ data: Data) -> Bool {
        guard !data.isEmpty else { return false }
        let sample = data.prefix(512)
        guard let str = String(data: sample, encoding: .utf8)?
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased() else {
            return false
        }
        return str.hasPrefix("<!doctype html") ||
            str.hasPrefix("<html") ||
            str.hasPrefix("<?xml") ||
            str.hasPrefix("{") ||
            str.hasPrefix("[{\"") ||
            str.hasPrefix("<head") ||
            str.hasPrefix("<body") ||
            str.hasPrefix("#extm3u")
    }
}

final class CookieStore {
    static let shared = CookieStore()
    private let lock = NSLock()
    private var cookies: [HTTPCookie] = []
    private let persistURL: URL

    private init() {
        let dir = StoragePathHelper.resolveBaseDir()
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
            try? FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: persistURL.path)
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
    var stage: String? // "下载中" | "已暂停" | "合成音轨中" | "压缩转码中" | "校验中" | "已完成" | "失败" | "缓存异常"
    var progress: Double
    var status: String // "downloading" | "paused" | "done" | "error"
    var totalBytes: Int64
    var receivedBytes: Int64
    var error: String?
    var createdAt: Double
    // Extended metadata for offline playback & camera/audio selection (P1-03 / P1-04)
    var courBeginTime: String?
    var durationSec: Double?
    var primaryRole: String? // "ppt" | "teacher" | "room"
    var secondaryRole: String? // "teacher" | "ppt" | "room"
    var primaryHasAudio: Bool?
    var secondaryHasAudio: Bool?
    // Persisted download context for resume/retry across restarts (P2-01 / P1-05)
    var primaryUrl: String?
    var secondaryUrl: String?
    var audioUrl: String?
    var primaryPartName: String?
    var secondaryPartName: String?
    var audioPartName: String?
    var primaryDone: Bool?
    var secondaryDone: Bool?
    var audioDone: Bool?
    var storageDir: String?
}

struct StorageApiResult {
    var ok: Bool
    var statusCode: Int
    var errorCode: String?
    var errorMessage: String?
    var body: [String: Any]
}

struct VideoValidationResult {
    var valid: Bool
    var durationSec: Double
    var resolution: String
    var label: String
    var hasAudio: Bool
    var error: String?
}

private struct OfflineJob {
    var courId: String
    var role: String // "primary" | "secondary" | "audio"
    var generation: UInt64
}

private final class StreamTaskState {
    let courId: String
    let role: String
    let generation: UInt64
    let partURL: URL
    var existingOffset: Int64
    var writtenBytes: Int64
    var expectedTotalBytes: Int64 = 0
    var fileHandle: FileHandle?
    var lastPersistTime: CFAbsoluteTime = CFAbsoluteTimeGetCurrent()
    var alreadyCompleteFrom416 = false

    init(courId: String, role: String, generation: UInt64, partURL: URL, existingOffset: Int64) {
        self.courId = courId
        self.role = role
        self.generation = generation
        self.partURL = partURL
        self.existingOffset = existingOffset
        self.writtenBytes = existingOffset
    }

    func closeFile() {
        guard let fh = fileHandle else { return }
        fileHandle = nil
        try? fh.synchronize()
        try? fh.close()
    }
}

private final class OfflineJobContext {
    let courId: String
    let ownerUserId: String
    let generation: UInt64
    let viewMode: String
    let quality: String
    let primaryUrlStr: String
    let secondaryUrlStr: String?
    let audioUrlStr: String?
    let primaryTemp: URL
    var secondaryTemp: URL?
    var audioTemp: URL?
    let primaryResumeURL: URL
    let secondaryResumeURL: URL
    let audioResumeURL: URL
    var needPrimary: Bool = true
    var needSecondary: Bool = false
    var needAudio: Bool = false
    var isPaused: Bool = false
    var isCancelled: Bool = false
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
    let offlineTmpDir: URL
    let primaryStaging: URL
    let secondaryStaging: URL?
    let primaryRole: String
    let secondaryRole: String?
    var hadInvalidResponseError: String?

    init(
        courId: String,
        ownerUserId: String,
        generation: UInt64,
        viewMode: String,
        quality: String,
        primaryUrlStr: String,
        secondaryUrlStr: String?,
        audioUrlStr: String?,
        primaryTemp: URL,
        primaryDest: URL,
        secondaryDest: URL?,
        offlineTmpDir: URL,
        baseToken: String
    ) {
        self.courId = courId
        self.ownerUserId = ownerUserId
        self.generation = generation
        self.viewMode = viewMode
        self.quality = quality
        self.primaryUrlStr = primaryUrlStr
        self.secondaryUrlStr = secondaryUrlStr
        self.audioUrlStr = audioUrlStr
        self.primaryTemp = primaryTemp
        self.primaryDest = primaryDest
        self.secondaryDest = secondaryDest
        self.offlineTmpDir = offlineTmpDir
        self.primaryResumeURL = offlineTmpDir.appendingPathComponent("\(baseToken)_primary.resume")
        self.secondaryResumeURL = offlineTmpDir.appendingPathComponent("\(baseToken)_secondary.resume")
        self.audioResumeURL = offlineTmpDir.appendingPathComponent("\(baseToken)_audio.resume")
        self.primaryStaging = offlineTmpDir.appendingPathComponent("\(baseToken)_primary.staging.mp4")
        self.secondaryStaging = secondaryDest != nil ? offlineTmpDir.appendingPathComponent("\(baseToken)_secondary.staging.mp4") : nil
        self.primaryRole = (viewMode == "teacher") ? "teacher" : "ppt"
        self.secondaryRole = (viewMode == "dual") ? "teacher" : nil
    }

    func resumeURL(for role: String) -> URL {
        if role == "secondary" { return secondaryResumeURL }
        if role == "audio" { return audioResumeURL }
        return primaryResumeURL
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

final class StorageManager: NSObject, URLSessionDataDelegate {
    static let shared = StorageManager()

    static let sharedPrefKeys: Set<String> = [
        "theme", "defaultSpeed", "subtitleEnabled", "sidebarOpen",
        "layoutMode", "videoFit", "enhanceLevel", "audioEnhance",
        "autoCheckUpdate", "videoPreload", "onboardingCompleted"
    ]
    static let learningPrefKeys: Set<String> = [
        "favorites", "favoriteLectures", "courseRemarks", "watchProgress"
    ]

    let baseDir: URL
    let prefsURL: URL
    let usersDir: URL
    let legacyMigrationURL: URL
    let diagnosticsLogURL: URL

    private let ioLock = NSLock()
    private let diagLock = NSLock()
    private static let maxDiagLogBytes: Int = 512 * 1024
    private static let trimDiagKeepBytes: Int = 256 * 1024
    private var activeUserId: String? = nil
    private var customOfflineCacheDir: URL? = nil
    private var sessionId = UUID().uuidString
    private var legacyDismissed = false
    private var jobGenerationCounter: UInt64 = 0
    private var offlineRecords: [String: OfflineRecordModel] = [:]
    private var activeTasks: [Int: OfflineJob] = [:] // taskIdentifier -> job
    private var taskMap: [Int: URLSessionDataTask] = [:] // taskIdentifier -> live task
    private var taskStates: [Int: StreamTaskState] = [:] // taskIdentifier -> streaming .part state
    private var resumeDataMap: [String: [String: Data]] = [:] // courId -> [role: resumeData] (legacy cleanup only)
    private var jobContexts: [String: OfflineJobContext] = [:] // courId -> context
    private var pendingResumeWrites: [URL: UInt64] = [:] // Late cancellation callbacks must not recreate deleted files.
    private let processQueue = DispatchQueue(label: "edu.nuaa.feitian.offline-process")
    private lazy var downloadSession: URLSession = {
        let cfg = URLSessionConfiguration.default
        cfg.httpMaximumConnectionsPerHost = 2
        cfg.timeoutIntervalForRequest = 60
        cfg.timeoutIntervalForResource = 3600
        return URLSession(configuration: cfg, delegate: self, delegateQueue: nil)
    }()

    // Computed paths for the active user (or legacy root paths only for inspection/migration)
    private func userDir(for userId: String) -> URL {
        return usersDir.appendingPathComponent(Self.sanitizeToken(userId), isDirectory: true)
    }

    private func activeUserDir() -> URL? {
        guard let uid = activeUserId, !uid.isEmpty else { return nil }
        return userDir(for: uid)
    }

    var notesDir: URL {
        if let udir = activeUserDir() { return udir.appendingPathComponent("notes", isDirectory: true) }
        return baseDir.appendingPathComponent("notes", isDirectory: true)
    }

    var searchIndexDir: URL {
        if let udir = activeUserDir() { return udir.appendingPathComponent("search_index", isDirectory: true) }
        return baseDir.appendingPathComponent("search_index", isDirectory: true)
    }

    var offlineRootDir: URL {
        if let udir = activeUserDir() { return udir.appendingPathComponent("offline", isDirectory: true) }
        return baseDir.appendingPathComponent("offline", isDirectory: true)
    }

    var offlineDir: URL { offlineRootDir.appendingPathComponent("videos", isDirectory: true) }
    var offlineTmpDir: URL { offlineRootDir.appendingPathComponent("tmp", isDirectory: true) }
    var offlineIndexURL: URL { offlineRootDir.appendingPathComponent("index.json") }

    private func defaultOfflineDirs(for userId: String) -> (root: URL, videos: URL, tmp: URL, index: URL) {
        let root = userDir(for: userId).appendingPathComponent("offline", isDirectory: true)
        return (
            root,
            root.appendingPathComponent("videos", isDirectory: true),
            root.appendingPathComponent("tmp", isDirectory: true),
            root.appendingPathComponent("index.json")
        )
    }

    private func offlineDirs(for userId: String) -> (root: URL, videos: URL, tmp: URL, index: URL) {
        let def = defaultOfflineDirs(for: userId)
        if let customRoot = customOfflineCacheDir {
            let userCustom = customRoot.appendingPathComponent(Self.sanitizeToken(userId), isDirectory: true)
            return (
                def.root,
                userCustom.appendingPathComponent("videos", isDirectory: true),
                userCustom.appendingPathComponent("tmp", isDirectory: true),
                def.index
            )
        }
        return def
    }

    private func notesDir(for userId: String) -> URL {
        return userDir(for: userId).appendingPathComponent("notes", isDirectory: true)
    }

    private func searchIndexDir(for userId: String) -> URL {
        return userDir(for: userId).appendingPathComponent("search_index", isDirectory: true)
    }

    private func userPrefsURL(for userId: String) -> URL {
        return userDir(for: userId).appendingPathComponent("user_prefs.json")
    }

    override private init() {
        baseDir = StoragePathHelper.resolveBaseDir()
        prefsURL = baseDir.appendingPathComponent("prefs.json")
        usersDir = baseDir.appendingPathComponent("users", isDirectory: true)
        legacyMigrationURL = baseDir.appendingPathComponent("legacy_migration.json")
        diagnosticsLogURL = baseDir.appendingPathComponent("logs/diagnostics.log")
        super.init()

        let fm = FileManager.default
        try? fm.createDirectory(at: baseDir, withIntermediateDirectories: true)
        try? fm.createDirectory(at: usersDir, withIntermediateDirectories: true)
        try? fm.createDirectory(at: diagnosticsLogURL.deletingLastPathComponent(), withIntermediateDirectories: true)

        // Restore custom offline cache directory from shared prefs (if still present)
        let prefs = readSharedPrefsDictLocked()
        if let rawDir = (prefs["offlineCacheDir"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
           !rawDir.isEmpty {
            var isDir: ObjCBool = false
            if fm.fileExists(atPath: rawDir, isDirectory: &isDir), isDir.boolValue {
                customOfflineCacheDir = URL(fileURLWithPath: rawDir, isDirectory: true).standardizedFileURL
            }
        }
        // Do NOT auto-bind or delete legacy root data!
    }

    // MARK: - Privacy-Safe Diagnostic Logging
    private static let diagHeaderRegex = try! NSRegularExpression(
        pattern: "(?i)(authorization|cookie|set-cookie|x-feitian-token|x-feitian-account|x-feitian-session)\\s*:\\s*[^\\r\\n]+",
        options: []
    )
    private static let diagKvRegex = try! NSRegularExpression(
        pattern: "(?i)\\b(token|session|account|ticket|jsessionid|password|passwd)=([^&\\s\"'\\r\\n]+)",
        options: []
    )
    private static let diagJsonFieldRegex = try! NSRegularExpression(
        pattern: "(?i)\"(userId|userName|orgaName|studentId|学号)\"\\s*:\\s*\"[^\"]*\"",
        options: []
    )
    private static let diagMacPathRegex = try! NSRegularExpression(
        pattern: "/Users/[^/\\s\"'\\r\\n]+/",
        options: [.caseInsensitive]
    )
    private static let diagWinPathRegex = try! NSRegularExpression(
        pattern: "[A-Za-z]:\\\\Users\\\\[^\\\\\\s\"'\\r\\n]+\\\\",
        options: [.caseInsensitive]
    )

    static func redactDiagnosticText(_ raw: String, activeUserId: String? = nil) -> String {
        var text = raw
        if let uid = activeUserId, !uid.isEmpty {
            text = text.replacingOccurrences(of: uid, with: "<uid>")
        }
        func apply(_ regex: NSRegularExpression, _ template: String) {
            let range = NSRange(text.startIndex..<text.endIndex, in: text)
            text = regex.stringByReplacingMatches(in: text, options: [], range: range, withTemplate: template)
        }
        apply(Self.diagHeaderRegex, "$1: <redacted>")
        apply(Self.diagKvRegex, "$1=<redacted>")
        apply(Self.diagJsonFieldRegex, "\"$1\":\"<redacted>\"")
        apply(Self.diagMacPathRegex, "/Users/<user>/")
        apply(Self.diagWinPathRegex, "C:\\\\Users\\\\<user>\\\\")
        return text
    }

    func appendDiagnosticLog(level: String, category: String, message: String) {
        ioLock.lock()
        let uid = activeUserId
        ioLock.unlock()

        let sanitizedLevel = level.uppercased().prefix(8)
        let sanitizedCat = category
            .replacingOccurrences(of: "\n", with: " ")
            .replacingOccurrences(of: "\r", with: " ")
            .prefix(32)
        let cleanMsg = Self.redactDiagnosticText(message, activeUserId: uid)
            .replacingOccurrences(of: "\r\n", with: " ")
            .replacingOccurrences(of: "\n", with: " ")
            .replacingOccurrences(of: "\r", with: " ")
        let capped = cleanMsg.count > 1000 ? String(cleanMsg.prefix(1000)) + "…" : cleanMsg

        let fmt = ISO8601DateFormatter()
        let line = "[\(fmt.string(from: Date()))] [\(sanitizedLevel)] [\(sanitizedCat)] \(capped)\n"
        guard let lineData = line.data(using: .utf8) else { return }

        diagLock.lock()
        defer { diagLock.unlock() }
        let fm = FileManager.default
        let dir = diagnosticsLogURL.deletingLastPathComponent()
        try? fm.createDirectory(at: dir, withIntermediateDirectories: true)
        if !fm.fileExists(atPath: diagnosticsLogURL.path) {
            fm.createFile(atPath: diagnosticsLogURL.path, contents: nil)
        }
        if let fh = try? FileHandle(forWritingTo: diagnosticsLogURL) {
            _ = try? fh.seekToEnd()
            try? fh.write(contentsOf: lineData)
            try? fh.close()
        }
        if let attrs = try? fm.attributesOfItem(atPath: diagnosticsLogURL.path),
           let size = attrs[.size] as? Int,
           size > Self.maxDiagLogBytes,
           let allData = try? Data(contentsOf: diagnosticsLogURL) {
            let tailStart = max(0, allData.count - Self.trimDiagKeepBytes)
            var slice = allData.subdata(in: tailStart..<allData.count)
            if let nlIdx = slice.firstIndex(of: 0x0A) {
                slice = slice.subdata(in: (nlIdx + 1)..<slice.count)
            }
            let marker = Data("[... older logs trimmed ...]\n".utf8)
            _ = StoragePathHelper.writeDataAtomically(marker + slice, to: diagnosticsLogURL)
        }
    }

    func buildDiagnosticsReport(clientSummary: String, clientLogs: String) -> String {
        ioLock.lock()
        let uid = activeUserId
        let isCustomCache = customOfflineCacheDir != nil
        let cacheRootRaw = customOfflineCacheDir?.path ?? baseDir.path
        ioLock.unlock()

        let info = Bundle.main.infoDictionary
        let shortVer = (info?["CFBundleShortVersionString"] as? String) ?? "1.3.0"
        let buildVer = (info?["CFBundleVersion"] as? String) ?? "13"
        let osVer = ProcessInfo.processInfo.operatingSystemVersionString
        let fmt = ISO8601DateFormatter()

        var sections: [String] = []
        sections.append("""
        ========================================
        补天云课堂 诊断日志（已自动脱敏）
        ========================================
        导出时间: \(fmt.string(from: Date()))
        应用版本: \(shortVer) (build \(buildVer))
        系统环境: macOS \(osVer) (arm64)
        缓存模式: \(isCustomCache ? "自定义目录" : "默认目录")
        缓存根路径: \(Self.redactDiagnosticText(cacheRootRaw, activeUserId: uid))
        """)

        let cleanSummary = Self.redactDiagnosticText(clientSummary, activeUserId: uid).trimmingCharacters(in: .whitespacesAndNewlines)
        if !cleanSummary.isEmpty {
            sections.append("----- 前端环境摘要 -----\n\(cleanSummary)")
        }

        let cleanClientLogs = Self.redactDiagnosticText(clientLogs, activeUserId: uid).trimmingCharacters(in: .whitespacesAndNewlines)
        sections.append("----- 前端诊断日志 -----\n\(cleanClientLogs.isEmpty ? "(无)" : cleanClientLogs)")

        diagLock.lock()
        let nativeRaw = (try? String(contentsOf: diagnosticsLogURL, encoding: .utf8)) ?? ""
        diagLock.unlock()
        let cleanNativeLogs = Self.redactDiagnosticText(nativeRaw, activeUserId: uid).trimmingCharacters(in: .whitespacesAndNewlines)
        sections.append("----- 原生服务日志 -----\n\(cleanNativeLogs.isEmpty ? "(无)" : cleanNativeLogs)")

        return sections.joined(separator: "\n\n") + "\n"
    }

    func exportDiagnosticsWithPanel(clientSummary: String, clientLogs: String) -> StorageApiResult {
        let report = buildDiagnosticsReport(clientSummary: clientSummary, clientLogs: clientLogs)
        let df = DateFormatter()
        df.dateFormat = "yyyyMMdd-HHmmss"
        let defaultName = "补天云课堂-诊断日志-\(df.string(from: Date())).log"

        var saved = false
        var cancelled = true
        var writeErr: Error?
        let run = {
            let panel = NSSavePanel()
            panel.nameFieldStringValue = defaultName
            panel.canCreateDirectories = true
            panel.title = "导出脱敏诊断日志"
            if panel.runModal() == .OK, let dest = panel.url {
                cancelled = false
                if let err = StoragePathHelper.writeDataAtomically(Data(report.utf8), to: dest) {
                    writeErr = err
                } else {
                    saved = true
                    NSWorkspace.shared.activateFileViewerSelecting([dest])
                }
            }
        }
        if Thread.isMainThread { run() } else { DispatchQueue.main.sync(execute: run) }
        if let err = writeErr {
            return StorageApiResult(ok: false, statusCode: 500, errorCode: "write_failed", errorMessage: "导出诊断日志失败：\(err.localizedDescription)", body: [:])
        }
        return StorageApiResult(ok: true, statusCode: 200, errorCode: nil, errorMessage: nil, body: ["saved": saved, "cancelled": cancelled])
    }

    func clearDiagnosticLogs() -> StorageApiResult {
        diagLock.lock()
        defer { diagLock.unlock() }
        try? FileManager.default.removeItem(at: diagnosticsLogURL)
        return StorageApiResult(ok: true, statusCode: 200, errorCode: nil, errorMessage: nil, body: ["ok": true])
    }

    // MARK: - Custom Offline Cache Directory
    private func offlineCacheDirInfoLocked(for userId: String?) -> [String: Any] {
        let customPath = customOfflineCacheDir?.path
        if let uid = userId, !uid.isEmpty {
            let defDir = defaultOfflineDirs(for: uid).videos.path
            let effDir = offlineDirs(for: uid).videos.path
            return [
                "customDir": customPath as Any? ?? NSNull(),
                "effectiveDir": effDir,
                "defaultDir": defDir,
                "isCustom": customOfflineCacheDir != nil,
            ]
        }
        let defRoot = usersDir.path
        return [
            "customDir": customPath as Any? ?? NSNull(),
            "effectiveDir": customPath ?? defRoot,
            "defaultDir": defRoot,
            "isCustom": customOfflineCacheDir != nil,
        ]
    }

    func getOfflineCacheDirInfo(expectedUserId: String, expectedSessionId: String) -> StorageApiResult {
        ioLock.lock()
        defer { ioLock.unlock() }
        if let err = checkAccountLock(expectedUserId, expectedSessionId, actionLabel: "读取缓存目录设置") {
            return err
        }
        return StorageApiResult(ok: true, statusCode: 200, errorCode: nil, errorMessage: nil, body: offlineCacheDirInfoLocked(for: activeUserId))
    }

    private func hasActiveDownloadsLocked() -> Bool {
        if !activeTasks.isEmpty { return true }
        return offlineRecords.values.contains { $0.status == "downloading" }
    }

    func setCustomOfflineCacheDir(path: String?, expectedUserId: String, expectedSessionId: String) -> StorageApiResult {
        ioLock.lock()
        if let err = checkAccountLock(expectedUserId, expectedSessionId, actionLabel: "修改缓存目录") {
            ioLock.unlock()
            return err
        }
        if hasActiveDownloadsLocked() {
            ioLock.unlock()
            return StorageApiResult(
                ok: false,
                statusCode: 409,
                errorCode: "download_in_progress",
                errorMessage: "当前有正在进行的离线下载，请先暂停或等待完成后再更改缓存目录",
                body: [:]
            )
        }

        let fm = FileManager.default
        let trimmed = path?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        var resolvedURL: URL? = nil
        if !trimmed.isEmpty {
            let candidate = URL(fileURLWithPath: trimmed, isDirectory: true).standardizedFileURL
            do {
                try fm.createDirectory(at: candidate, withIntermediateDirectories: true)
                let probe = candidate.appendingPathComponent(".feitian_write_probe_\(UUID().uuidString)")
                try Data("ok".utf8).write(to: probe, options: .atomic)
                try? fm.removeItem(at: probe)
                resolvedURL = candidate
            } catch {
                ioLock.unlock()
                appendDiagnosticLog(level: "ERROR", category: "cache-dir", message: "Directory not writable: \(trimmed) (\(error.localizedDescription))")
                return StorageApiResult(
                    ok: false,
                    statusCode: 400,
                    errorCode: "dir_not_writable",
                    errorMessage: "所选目录不可写或无法创建，请换一个有写入权限的文件夹",
                    body: [:]
                )
            }
        }

        var prefs = readSharedPrefsDictLocked()
        if let u = resolvedURL {
            prefs["offlineCacheDir"] = u.path
        } else {
            prefs.removeValue(forKey: "offlineCacheDir")
        }
        if let err = writeSharedPrefsDictLocked(prefs) {
            ioLock.unlock()
            return StorageApiResult(ok: false, statusCode: 500, errorCode: "write_failed", errorMessage: "保存缓存目录设置失败：\(err.localizedDescription)", body: [:])
        }
        customOfflineCacheDir = resolvedURL
        let uid = activeUserId
        if let uid = uid {
            ensureUserDirectories(for: uid)
        }
        var body = offlineCacheDirInfoLocked(for: uid)
        body["changed"] = true
        body["cancelled"] = false
        ioLock.unlock()

        appendDiagnosticLog(level: "INFO", category: "cache-dir", message: resolvedURL != nil ? "Updated custom cache dir to \(resolvedURL!.path)" : "Reset cache dir to default")
        return StorageApiResult(ok: true, statusCode: 200, errorCode: nil, errorMessage: nil, body: body)
    }

    func pickCustomOfflineCacheDir(expectedUserId: String, expectedSessionId: String) -> StorageApiResult {
        ioLock.lock()
        if let err = checkAccountLock(expectedUserId, expectedSessionId, actionLabel: "修改缓存目录") {
            ioLock.unlock()
            return err
        }
        if hasActiveDownloadsLocked() {
            ioLock.unlock()
            return StorageApiResult(
                ok: false,
                statusCode: 409,
                errorCode: "download_in_progress",
                errorMessage: "当前有正在进行的离线下载，请先暂停或等待完成后再更改缓存目录",
                body: [:]
            )
        }
        let currentBody = offlineCacheDirInfoLocked(for: activeUserId)
        let currentEffective = (currentBody["effectiveDir"] as? String) ?? baseDir.path
        ioLock.unlock()

        var pickedURL: URL?
        let run = {
            let panel = NSOpenPanel()
            panel.title = "选择离线视频缓存目录"
            panel.message = "新下载的视频将保存到该目录下的账号专属子文件夹，原有缓存仍可正常播放"
            panel.prompt = "选择目录"
            panel.canChooseFiles = false
            panel.canChooseDirectories = true
            panel.canCreateDirectories = true
            panel.allowsMultipleSelection = false
            let hintURL = URL(fileURLWithPath: currentEffective, isDirectory: true)
            if FileManager.default.fileExists(atPath: hintURL.path) {
                panel.directoryURL = hintURL
            }
            if panel.runModal() == .OK {
                pickedURL = panel.url
            }
        }
        if Thread.isMainThread { run() } else { DispatchQueue.main.sync(execute: run) }

        guard let chosen = pickedURL else {
            var body = currentBody
            body["changed"] = false
            body["cancelled"] = true
            return StorageApiResult(ok: true, statusCode: 200, errorCode: nil, errorMessage: nil, body: body)
        }
        return setCustomOfflineCacheDir(path: chosen.path, expectedUserId: expectedUserId, expectedSessionId: expectedSessionId)
    }

    private func ensureUserDirectories(for userId: String) {
        let fm = FileManager.default
        let udir = userDir(for: userId)
        let odirs = offlineDirs(for: userId)
        try? fm.createDirectory(at: udir, withIntermediateDirectories: true)
        try? fm.createDirectory(at: notesDir(for: userId), withIntermediateDirectories: true)
        try? fm.createDirectory(at: searchIndexDir(for: userId), withIntermediateDirectories: true)
        try? fm.createDirectory(at: odirs.root, withIntermediateDirectories: true)
        try? fm.createDirectory(at: odirs.videos, withIntermediateDirectories: true)
        try? fm.createDirectory(at: odirs.tmp, withIntermediateDirectories: true)
    }

    private func migrateLegacyOfflineVideos(in root: URL, to videos: URL) {
        let fm = FileManager.default
        guard let items = try? fm.contentsOfDirectory(
            at: root,
            includingPropertiesForKeys: [.isRegularFileKey],
            options: []
        ) else {
            return
        }
        for url in items {
            let name = url.lastPathComponent
            if name.hasPrefix(".") { continue }
            guard url.pathExtension.lowercased() == "mp4" else { continue }
            let dest = videos.appendingPathComponent(name)
            if !fm.fileExists(atPath: dest.path) {
                try? fm.moveItem(at: url, to: dest)
            }
        }
    }

    // MARK: - Account Context & Legacy Data Migration (P1-01)
    private func checkedPrefsLocked(_ url: URL) -> [String: Any]? {
        do {
            return try JSONSerialization.jsonObject(with: Data(contentsOf: url)) as? [String: Any]
        } catch CocoaError.fileReadNoSuchFile {
            return [:]
        } catch {
            return nil
        }
    }

    private func readSharedPrefsDictLocked() -> [String: Any] {
        guard let data = try? Data(contentsOf: prefsURL),
              !data.isEmpty,
              let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            return [:]
        }
        return obj
    }

    private func writeSharedPrefsDictLocked(_ dict: [String: Any]) -> Error? {
        guard let data = try? JSONSerialization.data(withJSONObject: dict) else {
            return NSError(domain: "StorageManager", code: -1, userInfo: [NSLocalizedDescriptionKey: "JSON 序列化失败"])
        }
        return StoragePathHelper.writeDataAtomically(data, to: prefsURL)
    }

    // The server supplies both values, including empty strings for missing
    // headers. Only direct, in-process calls can omit the expected binding.
    private func checkAccountLock(_ expectedUserId: String?, _ expectedSessionId: String?, actionLabel: String) -> StorageApiResult? {
        guard let uid = activeUserId else {
            return StorageApiResult(ok: false, statusCode: 403, errorCode: "no_active_account", errorMessage: "未登录账号，禁止\(actionLabel)", body: [:])
        }
        if expectedUserId.map({ $0 != uid }) == true || expectedSessionId.map({ $0 != sessionId }) == true {
            return StorageApiResult(ok: false, statusCode: 409, errorCode: "account_mismatch", errorMessage: "当前账号已切换，请求已忽略", body: [:])
        }
        return nil
    }

    private func invalidateResumeWritesLocked(userId: String, courId: String) {
        let tmp = offlineDirs(for: userId).tmp
        for role in ["primary", "secondary", "audio"] {
            pendingResumeWrites.removeValue(forKey: tmp.appendingPathComponent("\(Self.sanitizeToken(courId))_\(role).resume"))
        }
    }

    private func saveResumeData(_ data: Data?, to url: URL, generation: UInt64, userId: String? = nil, courId: String, role: String) {
        ioLock.lock()
        defer { ioLock.unlock() }
        guard pendingResumeWrites[url] == generation else { return }
        pendingResumeWrites.removeValue(forKey: url)
        guard let data = data, !data.isEmpty else { return }
        _ = StoragePathHelper.writeDataAtomically(data, to: url)
        if let uid = userId, activeUserId == uid, let ctx = jobContexts[courId], ctx.generation == generation, ctx.isPaused {
            resumeDataMap[courId, default: [:]][role] = data
        }
    }

    private func legacyDataSummaryLocked() -> [String: Any] {
        let fm = FileManager.default
        let migObj: [String: Any]? = {
            guard let migData = try? Data(contentsOf: legacyMigrationURL) else { return nil }
            return try? JSONSerialization.jsonObject(with: migData) as? [String: Any]
        }()

        if legacyDismissed || (fm.fileExists(atPath: legacyMigrationURL.path) && migObj == nil) {
            return ["hasUnclaimed": false, "notesCount": 0, "offlineCount": 0,
                    "searchIndexCount": 0, "hasLearningPrefs": false]
        }
        var isSupplement = false
        var previousIncomplete = false
        var failedItems: [String] = []

        if let mig = migObj {
            if let claimedBy = mig["claimedBy"] as? String, !claimedBy.isEmpty {
                let completed = (mig["completed"] as? Bool) ?? false
                let schemaVer = (mig["schemaVersion"] as? Int) ?? 1
                failedItems = (mig["failedItems"] as? [String]) ?? []
                if claimedBy != activeUserId {
                    return [
                        "hasUnclaimed": false,
                        "claimedBy": claimedBy,
                        "notesCount": 0,
                        "offlineCount": 0,
                        "searchIndexCount": 0,
                        "hasLearningPrefs": false,
                    ]
                }
                // Original claiming account: allow safe supplement if v1 marker or previous incomplete
                if completed && schemaVer >= 2 && failedItems.isEmpty {
                    return [
                        "hasUnclaimed": false,
                        "claimedBy": claimedBy,
                        "notesCount": 0,
                        "offlineCount": 0,
                        "searchIndexCount": 0,
                        "hasLearningPrefs": false,
                    ]
                }
                isSupplement = true
                previousIncomplete = !completed || !failedItems.isEmpty
            }
        }

        let rootNotes = baseDir.appendingPathComponent("notes", isDirectory: true)
        let rootIdx = baseDir.appendingPathComponent("search_index", isDirectory: true)
        let rootOff = baseDir.appendingPathComponent("offline", isDirectory: true)
        let rootOffVideos = rootOff.appendingPathComponent("videos", isDirectory: true)

        let notesCount = ((try? fm.contentsOfDirectory(at: rootNotes, includingPropertiesForKeys: nil)) ?? [])
            .filter { $0.pathExtension.lowercased() == "json" }.count
        let searchIndexCount = ((try? fm.contentsOfDirectory(at: rootIdx, includingPropertiesForKeys: nil)) ?? [])
            .filter { $0.pathExtension.lowercased() == "json" }.count
        var offlineCount = 0
        if let d = try? Data(contentsOf: rootOff.appendingPathComponent("index.json")),
           let arr = try? JSONSerialization.jsonObject(with: d) as? [[String: Any]] {
            offlineCount = arr.count
        }
        if offlineCount == 0 {
            let v1 = ((try? fm.contentsOfDirectory(at: rootOffVideos, includingPropertiesForKeys: nil)) ?? [])
                .filter { $0.pathExtension.lowercased() == "mp4" }.count
            let v2 = ((try? fm.contentsOfDirectory(at: rootOff, includingPropertiesForKeys: nil)) ?? [])
                .filter { $0.pathExtension.lowercased() == "mp4" }.count
            offlineCount = v1 + v2
        }

        let shared = readSharedPrefsDictLocked()
        var hasLearningPrefs = false
        for key in Self.learningPrefKeys {
            if let arr = shared[key] as? [Any], !arr.isEmpty { hasLearningPrefs = true; break }
            if let dict = shared[key] as? [String: Any], !dict.isEmpty { hasLearningPrefs = true; break }
        }

        let hasUnclaimed = notesCount > 0 || searchIndexCount > 0 || offlineCount > 0 || hasLearningPrefs
        var summary: [String: Any] = [
            "hasUnclaimed": hasUnclaimed,
            "notesCount": notesCount,
            "offlineCount": offlineCount,
            "searchIndexCount": searchIndexCount,
            "hasLearningPrefs": hasLearningPrefs,
        ]
        if isSupplement {
            summary["canSupplement"] = hasUnclaimed
            summary["previousIncomplete"] = previousIncomplete
        }
        if !failedItems.isEmpty {
            summary["failedItems"] = failedItems
        }
        return summary
    }

    func getAccountState() -> [String: Any] {
        ioLock.lock()
        defer { ioLock.unlock() }
        let shared = readSharedPrefsDictLocked()
        let lastActive = shared["lastActiveAccount"] ?? NSNull()
        let known = shared["knownAccounts"] ?? []
        return [
            "activeUserId": activeUserId ?? NSNull(),
            "lastActiveAccount": lastActive,
            "knownAccounts": known,
            "legacyData": legacyDataSummaryLocked(),
        ]
    }

    func setActiveAccount(userId: String?, userName: String?, orgaName: String?, persistLastActive: Bool, clearLastActive: Bool) -> [String: Any] {
        let normalized = userId?.trimmingCharacters(in: .whitespacesAndNewlines)
        let targetUser = (normalized?.isEmpty == false) ? normalized : nil

        var tasksToPause: [(task: URLSessionDataTask, state: StreamTaskState?)] = []
        ioLock.lock()
        // Update shared lastActiveAccount & knownAccounts metadata
        guard var shared = checkedPrefsLocked(prefsURL) else {
            ioLock.unlock()
            return ["error": "本地设置读取失败，原文件已保留", "errorCode": "read_failed"]
        }
        if clearLastActive {
            shared.removeValue(forKey: "lastActiveAccount")
        } else if let uid = targetUser, persistLastActive {
            let entry: [String: Any] = [
                "id": uid,
                "userName": (userName ?? ""),
                "orgaName": (orgaName ?? ""),
                "updatedAt": Date().timeIntervalSince1970 * 1000,
            ]
            shared["lastActiveAccount"] = entry
            var known = (shared["knownAccounts"] as? [[String: Any]]) ?? []
            known.removeAll { ($0["id"] as? String) == uid }
            known.insert(entry, at: 0)
            if known.count > 10 { known = Array(known.prefix(10)) }
            shared["knownAccounts"] = known
        }
        if (clearLastActive || (persistLastActive && targetUser != nil)), let err = writeSharedPrefsDictLocked(shared) {
            ioLock.unlock()
            return ["error": "本地账号设置保存失败：\(err.localizedDescription)", "errorCode": "write_failed"]
        }

        sessionId = UUID().uuidString
        legacyDismissed = false
        let oldUser = activeUserId
        if oldUser != targetUser {
            // Pause any active downloads belonging to the previous account before switching context
            if let prevUid = oldUser {
                let activeIds = Array(activeTasks.keys)
                for id in activeIds {
                    _ = activeTasks.removeValue(forKey: id)
                    let state = taskStates.removeValue(forKey: id)
                    if let task = taskMap.removeValue(forKey: id) {
                        tasksToPause.append((task, state))
                    } else {
                        state?.closeFile()
                    }
                }
                for (cid, var rec) in offlineRecords where rec.status == "downloading" {
                    rec.status = "paused"
                    rec.stage = "已暂停"
                    rec.speedBytesPerSec = 0
                    offlineRecords[cid] = rec
                    if let ctx = jobContexts[cid] {
                        ctx.isPaused = true
                    }
                }
                saveOfflineIndexLocked(for: prevUid)
            }
            offlineRecords.removeAll()
            jobContexts.removeAll()
            resumeDataMap.removeAll()
            activeUserId = targetUser
            if let uid = targetUser {
                ensureUserDirectories(for: uid)
                let odirs = offlineDirs(for: uid)
                migrateLegacyOfflineVideos(in: odirs.root, to: odirs.videos)
                loadOfflineIndexLocked(for: uid)
            }
        }

        let result: [String: Any] = [
            "activeUserId": activeUserId ?? NSNull(),
            "sessionId": sessionId,
            "lastActiveAccount": shared["lastActiveAccount"] ?? NSNull(),
            "knownAccounts": shared["knownAccounts"] ?? [],
            "legacyData": legacyDataSummaryLocked(),
        ]
        ioLock.unlock()

        for item in tasksToPause {
            item.task.cancel()
            item.state?.closeFile()
        }
        return result
    }

    func claimLegacyData(expectedUserId: String? = nil, expectedSessionId: String? = nil) -> StorageApiResult {
        ioLock.lock()
        defer { ioLock.unlock() }
        if let errRes = checkAccountLock(expectedUserId, expectedSessionId, actionLabel: "导入旧版数据") {
            return errRes
        }
        let uid = activeUserId!

        let fm = FileManager.default
        if fm.fileExists(atPath: legacyMigrationURL.path) {
            guard let marker = checkedPrefsLocked(legacyMigrationURL) else {
                return StorageApiResult(ok: false, statusCode: 500, errorCode: "migration_failed", errorMessage: "旧版迁移记录损坏，无法核实原认领账号", body: [:])
            }
            if let claimedBy = marker["claimedBy"] as? String, !claimedBy.isEmpty, claimedBy != uid {
                return StorageApiResult(ok: false, statusCode: 409, errorCode: "already_claimed_by_other", errorMessage: "旧版数据已由其他账号认领，无法重复导入", body: [:])
            }
        }

        let summary = legacyDataSummaryLocked()
        if (summary["hasUnclaimed"] as? Bool) != true {
            return StorageApiResult(ok: true, statusCode: 200, errorCode: nil, errorMessage: nil, body: [
                "claimed": false,
                "message": "没有待导入的旧版数据",
                "legacyData": summary,
            ])
        }

        let backupName = "legacy_backup_\(UUID().uuidString)"
        let backupDir = baseDir.appendingPathComponent(backupName, isDirectory: true)
        var failures: [String] = []
        var importedNotes = 0
        var importedImages = 0
        var importedIndices = 0
        var importedOffline = 0
        var mergedFavorites = 0
        var mergedFavLectures = 0

        // Reserve the owner before touching any account files. An interrupted import
        // can then be resumed only by that same account.
        var marker: [String: Any] = [
            "claimedBy": uid, "completed": false, "schemaVersion": 2,
            "claimedAt": Date().timeIntervalSince1970 * 1000, "backupDir": backupName,
        ]
        guard let pending = try? JSONSerialization.data(withJSONObject: marker),
              StoragePathHelper.writeDataAtomically(pending, to: legacyMigrationURL) == nil else {
            return StorageApiResult(ok: false, statusCode: 500, errorCode: "migration_failed", errorMessage: "无法保存迁移记录，已停止导入", body: [:])
        }

        var backupItem = backupName
        do {
            try fm.createDirectory(at: backupDir, withIntermediateDirectories: false)
            for name in ["prefs.json", "notes", "search_index", "offline"] {
                backupItem = name
                let src = baseDir.appendingPathComponent(name)
                if fm.fileExists(atPath: src.path) {
                    try fm.copyItem(at: src, to: backupDir.appendingPathComponent(name))
                }
            }
        } catch {
            let message = "备份 \(backupItem) 失败：\(error.localizedDescription)。尚未合并，请用原账号重试。"
            return StorageApiResult(ok: false, statusCode: 500, errorCode: "backup_failed", errorMessage: message, body: ["claimed": false, "failedItems": [message]])
        }
        ensureUserDirectories(for: uid)

        func legacyItems(_ dir: URL) -> [URL] {
            do { return try fm.contentsOfDirectory(at: dir, includingPropertiesForKeys: nil) }
            catch {
                failures.append("读取 \(dir.lastPathComponent) 目录失败：\(error.localizedDescription)")
                return []
            }
        }

        // Only merge valid learning settings, preserving all unrelated preferences.
        let upURL = userPrefsURL(for: uid)
        func loadPrefs(_ url: URL) -> [String: Any]? {
            guard let prefs = checkedPrefsLocked(url),
                  prefs["favorites"] == nil || prefs["favorites"] is [String],
                  prefs["favoriteLectures"] == nil || prefs["favoriteLectures"] is [[String: Any]],
                  prefs["courseRemarks"] == nil || prefs["courseRemarks"] is [String: String],
                  prefs["watchProgress"] == nil || prefs["watchProgress"] is [String: [String: Any]] else {
                failures.append("读取 \(url.lastPathComponent) 失败或格式损坏，已跳过合并")
                return nil
            }
            return prefs
        }
        if let rootShared = loadPrefs(prefsURL), var userPrefs = loadPrefs(upURL) {
            // favorites: string[] union preserving existing order
            if let legFavs = rootShared["favorites"] as? [Any], !legFavs.isEmpty {
                var merged = (userPrefs["favorites"] as? [String]) ?? []
                var seen = Set(merged)
                for item in legFavs {
                    if let s = item as? String, !s.isEmpty, !seen.contains(s) {
                        seen.insert(s)
                        merged.append(s)
                        mergedFavorites += 1
                    }
                }
                userPrefs["favorites"] = merged
            }
            // favoriteLectures: dedup by courId, preserve existing entry and backfill empty remark
            if let legFavLecs = rootShared["favoriteLectures"] as? [[String: Any]], !legFavLecs.isEmpty {
                var merged = (userPrefs["favoriteLectures"] as? [[String: Any]]) ?? []
                var idxByCourId: [String: Int] = [:]
                for (i, entry) in merged.enumerated() {
                    if let cid = entry["courId"] as? String, !cid.isEmpty { idxByCourId[cid] = i }
                }
                for entry in legFavLecs {
                    guard let cid = entry["courId"] as? String, !cid.isEmpty else { continue }
                    if let existingIdx = idxByCourId[cid] {
                        let existingRemark = (merged[existingIdx]["remark"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                        let legRemark = (entry["remark"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                        if existingRemark.isEmpty && !legRemark.isEmpty {
                            merged[existingIdx]["remark"] = entry["remark"]
                        }
                    } else {
                        idxByCourId[cid] = merged.count
                        merged.append(entry)
                        mergedFavLectures += 1
                    }
                }
                userPrefs["favoriteLectures"] = merged
            }
            // courseRemarks: preserve existing non-empty value, fill missing/empty
            if let legRemarks = rootShared["courseRemarks"] as? [String: Any], !legRemarks.isEmpty {
                var merged = (userPrefs["courseRemarks"] as? [String: Any]) ?? [:]
                for (k, v) in legRemarks {
                    let cur = (merged[k] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                    let lv = (v as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                    if cur.isEmpty && !lv.isEmpty { merged[k] = v }
                }
                userPrefs["courseRemarks"] = merged
            }
            // watchProgress: keep newer updatedAt per courId
            if let legWp = rootShared["watchProgress"] as? [String: Any], !legWp.isEmpty {
                var merged = (userPrefs["watchProgress"] as? [String: Any]) ?? [:]
                for (k, v) in legWp {
                    guard let legObj = v as? [String: Any] else { continue }
                    if let curObj = merged[k] as? [String: Any] {
                        let curTs = (curObj["updatedAt"] as? Double) ?? 0
                        let legTs = (legObj["updatedAt"] as? Double) ?? 0
                        if legTs > curTs { merged[k] = legObj }
                    } else {
                        merged[k] = legObj
                    }
                }
                userPrefs["watchProgress"] = merged
            }
            if let upData = try? JSONSerialization.data(withJSONObject: userPrefs) {
                if let err = StoragePathHelper.writeDataAtomically(upData, to: upURL) {
                    failures.append("保存 user_prefs.json 失败：\(err.localizedDescription)")
                }
            } else {
                failures.append("序列化 user_prefs.json 失败")
            }
        }

        // 2. Merge notes and remap conflicting screenshots.
        let rootNotes = baseDir.appendingPathComponent("notes", isDirectory: true)
        if fm.fileExists(atPath: rootNotes.path) {
            let dstNotes = notesDir(for: uid)
            let noteItems = legacyItems(rootNotes)

            // 2a. Copy PNGs first, recording any conflict remap (origName -> targetName)
            var imageRemap: [String: String] = [:]
            for item in noteItems where item.pathExtension.lowercased() == "png" {
                let origName = item.lastPathComponent
                let dst = dstNotes.appendingPathComponent(origName)
                if fm.fileExists(atPath: dst.path) {
                    let srcBytes = try? Data(contentsOf: item)
                    let dstBytes = try? Data(contentsOf: dst)
                    if srcBytes != nil && srcBytes == dstBytes {
                        imageRemap[origName] = origName
                        continue
                    }
                    // Conflict with different content -> save under legacy_<name> (with suffix if needed)
                    let base = item.deletingPathExtension().lastPathComponent
                    var cand = "legacy_\(base).png"
                    var suffix = 2
                    while fm.fileExists(atPath: dstNotes.appendingPathComponent(cand).path) {
                        let existingCand = try? Data(contentsOf: dstNotes.appendingPathComponent(cand))
                        if srcBytes != nil && srcBytes == existingCand { break }
                        cand = "legacy_\(base)_\(suffix).png"
                        suffix += 1
                    }
                    let altDst = dstNotes.appendingPathComponent(cand)
                    if !fm.fileExists(atPath: altDst.path) {
                        do {
                            try fm.copyItem(at: item, to: altDst)
                            importedImages += 1
                        } catch {
                            failures.append("复制截图 \(origName) 失败：\(error.localizedDescription)")
                            continue
                        }
                    }
                    imageRemap[origName] = cand
                } else {
                    do {
                        try fm.copyItem(at: item, to: dst)
                        imageRemap[origName] = origName
                        importedImages += 1
                    } catch {
                        failures.append("复制截图 \(origName) 失败：\(error.localizedDescription)")
                    }
                }
            }

            // 2b. Merge every .json notes file by stable id
            for item in noteItems where item.pathExtension.lowercased() == "json" {
                let fname = item.lastPathComponent
                let legArr: [[String: Any]]
                do {
                    let d = try Data(contentsOf: item)
                    guard let arr = try JSONSerialization.jsonObject(with: d) as? [[String: Any]] else {
                        failures.append("旧版笔记 \(fname) 格式无效，已保留原件")
                        continue
                    }
                    legArr = arr
                } catch {
                    failures.append("解析旧版笔记 \(fname) 失败：\(error.localizedDescription)")
                    continue
                }

                let dstFile = dstNotes.appendingPathComponent(fname)
                var merged: [[String: Any]] = []
                switch readNotesFileStrictLocked(dstFile) {
                case .notFound:
                    merged = []
                case .ok(let existingArr):
                    merged = existingArr
                case .readFailed(let err):
                    failures.append("读取目标笔记 \(fname) 失败：\(err.localizedDescription)")
                    continue
                case .corrupt(let bak):
                    failures.append("目标笔记 \(fname) 已损坏（备份：\(bak ?? "无")），已跳过以免覆盖")
                    continue
                }

                let stableIdFor: ([String: Any]) -> String = { n in
                    if let id = n["id"] as? String, !id.isEmpty { return id }
                    // Swift hashValue is randomized per process. Missing legacy IDs
                    // must still compare equal after an interrupted import and restart.
                    let key: [Any] = [n["timeSec"] ?? 0, n["createdAt"] ?? 0, n["text"] ?? "", n["imageName"] ?? ""]
                    let bytes = (try? JSONSerialization.data(withJSONObject: key, options: [.sortedKeys])) ?? Data()
                    return "legacy-" + SHA256.hash(data: bytes).map { String(format: "%02x", $0) }.joined()
                }
                var seenIds = Set(merged.map(stableIdFor))
                var fileAdded = 0
                for var n in legArr {
                    let sid = stableIdFor(n)
                    if seenIds.contains(sid) { continue }
                    n["id"] = sid
                    if let imgName = n["imageName"] as? String, !imgName.isEmpty {
                        guard let mapped = imageRemap[imgName] else {
                            failures.append("旧版笔记 \(fname) 对应截图 \(imgName) 缺失或复制失败")
                            continue
                        }
                        n["imageName"] = mapped
                        n["imageUrl"] = "/local/note-image/\(mapped)"
                    }
                    seenIds.insert(sid)
                    merged.append(n)
                    fileAdded += 1
                }
                if fileAdded > 0 || !fm.fileExists(atPath: dstFile.path) {
                    merged.sort { (($0["timeSec"] as? Double) ?? 0) < (($1["timeSec"] as? Double) ?? 0) }
                    guard let out = try? JSONSerialization.data(withJSONObject: merged) else {
                        failures.append("序列化笔记 \(fname) 失败")
                        continue
                    }
                    if let err = StoragePathHelper.writeDataAtomically(out, to: dstFile) {
                        failures.append("写入笔记 \(fname) 失败：\(err.localizedDescription)")
                    } else {
                        importedNotes += fileAdded
                    }
                }
            }
        }

        // 3. Merge search_index/
        let rootIdx = baseDir.appendingPathComponent("search_index", isDirectory: true)
        if fm.fileExists(atPath: rootIdx.path) {
            let dstIdx = searchIndexDir(for: uid)
            for item in legacyItems(rootIdx) where item.pathExtension.lowercased() == "json" {
                let fname = item.lastPathComponent
                let dst = dstIdx.appendingPathComponent(fname)
                guard let legData = try? Data(contentsOf: item),
                      let legObj = try? JSONSerialization.jsonObject(with: legData) as? [String: Any],
                      let legLecs = legObj["lectures"] as? [String: Any] else {
                    failures.append("解析旧版索引 \(fname) 失败")
                    continue
                }
                if !fm.fileExists(atPath: dst.path) {
                    do {
                        try fm.copyItem(at: item, to: dst)
                        importedIndices += 1
                    } catch {
                        failures.append("复制索引 \(fname) 失败：\(error.localizedDescription)")
                    }
                    continue
                }
                guard let dstData = try? Data(contentsOf: dst),
                      var dstObj = try? JSONSerialization.jsonObject(with: dstData) as? [String: Any],
                      var lectures = dstObj["lectures"] as? [String: Any] else {
                    failures.append("目标索引 \(fname) 已损坏，已跳过合并")
                    continue
                }
                let originalCount = lectures.count
                for (cid, lval) in legLecs where lectures[cid] == nil { lectures[cid] = lval }
                if originalCount != lectures.count {
                    dstObj["lectures"] = lectures
                    guard let out = try? JSONSerialization.data(withJSONObject: dstObj),
                          StoragePathHelper.writeDataAtomically(out, to: dst) == nil else {
                        failures.append("合并索引 \(fname) 失败")
                        continue
                    }
                    importedIndices += 1
                }
            }
        }

        // 4. Merge offline/
        let rootOff = baseDir.appendingPathComponent("offline", isDirectory: true)
        if fm.fileExists(atPath: rootOff.path) {
            let dstDirs = offlineDirs(for: uid)
            let rootVideos = rootOff.appendingPathComponent("videos", isDirectory: true)
            for srcDir in [rootVideos, rootOff] where fm.fileExists(atPath: srcDir.path) {
                for item in legacyItems(srcDir) {
                    guard item.pathExtension.lowercased() == "mp4" else { continue }
                    let dst = dstDirs.videos.appendingPathComponent(item.lastPathComponent)
                    if !fm.fileExists(atPath: dst.path) {
                        do {
                            try fm.copyItem(at: item, to: dst)
                        } catch {
                            failures.append("复制缓存视频 \(item.lastPathComponent) 失败：\(error.localizedDescription)")
                        }
                    }
                }
            }
            let rootIndexURL = rootOff.appendingPathComponent("index.json")
            if fm.fileExists(atPath: rootIndexURL.path) {
                if let d = try? Data(contentsOf: rootIndexURL),
                   let oldRecs = try? JSONDecoder().decode([OfflineRecordModel].self, from: d) {
                    let previous = offlineRecords
                    for var r in oldRecs {
                        if offlineRecords[r.courId] == nil {
                            if r.status == "done" {
                                let names = [r.fileName, r.secondaryFileName].compactMap { $0 }
                                guard names.allSatisfy({ name in
                                    !name.isEmpty && URL(fileURLWithPath: name).lastPathComponent == name &&
                                    fm.fileExists(atPath: dstDirs.videos.appendingPathComponent(name).path)
                                }) else {
                                    failures.append("课次 \(r.courId) 的缓存视频缺失，未导入完成记录")
                                    continue
                                }
                            }
                            if r.status == "downloading" {
                                r.status = "paused"
                                r.stage = "已暂停"
                            }
                            offlineRecords[r.courId] = r
                            importedOffline += 1
                        }
                    }
                    if importedOffline > 0 && !saveOfflineIndexLocked(for: uid) {
                        offlineRecords = previous
                        importedOffline = 0
                        failures.append("保存账号 offline/index.json 失败")
                    }
                } else {
                    failures.append("解析旧版 offline/index.json 失败")
                }
            }
        }

        let completed = failures.isEmpty
        marker["completed"] = completed
        if !failures.isEmpty {
            marker["failedItems"] = failures
        }
        guard let markerData = try? JSONSerialization.data(withJSONObject: marker) else {
            return StorageApiResult(ok: false, statusCode: 500, errorCode: "migration_failed", errorMessage: "序列化迁移记录失败", body: [:])
        }
        if let err = StoragePathHelper.writeDataAtomically(markerData, to: legacyMigrationURL) {
            return StorageApiResult(ok: false, statusCode: 500, errorCode: "migration_failed", errorMessage: "保存迁移记录失败：\(err.localizedDescription)", body: [:])
        }

        let importedInfo: [String: Any] = [
            "notes": importedNotes,
            "images": importedImages,
            "indices": importedIndices,
            "offline": importedOffline,
            "favorites": mergedFavorites,
            "favoriteLectures": mergedFavLectures,
        ]
        if !completed {
            return StorageApiResult(
                ok: false,
                statusCode: 500,
                errorCode: "partial_migration_failed",
                errorMessage: "部分旧版数据导入失败（共 \(failures.count) 项）：\(failures.first ?? "")。原文件已保留，可重试补导。",
                body: [
                    "claimed": false,
                    "partial": true,
                    "backupDir": backupName,
                    "failedItems": failures,
                    "imported": importedInfo,
                    "legacyData": legacyDataSummaryLocked(),
                ]
            )
        }

        return StorageApiResult(ok: true, statusCode: 200, errorCode: nil, errorMessage: nil, body: [
            "claimed": true,
            "backupDir": backupName,
            "imported": importedInfo,
            "legacyData": [
                "hasUnclaimed": false,
                "claimedBy": uid,
                "notesCount": 0,
                "offlineCount": 0,
                "searchIndexCount": 0,
                "hasLearningPrefs": false,
            ],
        ])
    }

    func dismissLegacyData(expectedUserId: String, expectedSessionId: String) -> StorageApiResult {
        ioLock.lock()
        defer { ioLock.unlock() }
        if let failure = checkAccountLock(expectedUserId, expectedSessionId, actionLabel: "暂不导入") { return failure }
        // Dismissing a banner must never overwrite an ownership marker.
        legacyDismissed = true
        return StorageApiResult(ok: true, statusCode: 200, errorCode: nil, errorMessage: nil, body: ["ok": true])
    }

    static func sanitizeToken(_ raw: String) -> String {
        let allowed = CharacterSet.alphanumerics.union(CharacterSet(charactersIn: "-_"))
        let cleaned = raw.unicodeScalars.map { allowed.contains($0) ? Character($0) : "_" }
        let s = String(cleaned)
        return s.isEmpty ? "item" : String(s.prefix(80))
    }

    private static func readableFilePart(_ raw: String, fallback: String, maxLength: Int = 48) -> String {
        let invalid = CharacterSet(charactersIn: "/\\:*?\"<>|\n\r\t")
        let replaced = raw.unicodeScalars.map { invalid.contains($0) ? Character("_") : Character($0) }
        let compact = String(replaced).split(whereSeparator: { $0.isWhitespace }).joined(separator: " ").trimmingCharacters(in: .whitespacesAndNewlines)
        let value = compact.isEmpty ? fallback : compact
        return String(value.prefix(maxLength)).trimmingCharacters(in: CharacterSet(charactersIn: ". "))
    }

    private static func offlineVideoFileName(courseName: String, lectureTitle: String, courId: String, viewMode: String, qualityLabel: String, teacherStream: Bool = false) -> String {
        let course = readableFilePart(courseName, fallback: "课程")
        let lecture = readableFilePart(lectureTitle, fallback: "课程回放")
        let stream = teacherStream ? "教师画面" : (viewMode == "dual" ? "双屏PPT" : (viewMode == "teacher" ? "教师画面" : "仅PPT"))
        let id = readableFilePart(String(sanitizeToken(courId).suffix(8)), fallback: "未知")
        return "\(course)_\(lecture)_\(stream)_\(qualityLabel)_课次\(id).mp4"
    }

    static func isAllowedNuaaURL(_ url: URL) -> Bool {
        guard let scheme = url.scheme?.lowercased(), scheme == "https" || scheme == "http" else { return false }
        guard let host = url.host?.lowercased() else { return false }
        return host == "nuaa.edu.cn" || host.hasSuffix(".nuaa.edu.cn")
    }

    // MARK: - Prefs (Shared preferences + isolated per-user learning data)
    func readPrefs(sharedOnly: Bool = false) -> Data {
        let result = prefsSnapshot(sharedOnly: sharedOnly)
        return (try? JSONSerialization.data(withJSONObject: result.body)) ?? Data("{}".utf8)
    }

    func prefsSnapshot(sharedOnly: Bool, expectedUserId: String? = nil, expectedSessionId: String? = nil) -> StorageApiResult {
        ioLock.lock()
        defer { ioLock.unlock() }
        if !sharedOnly, let failure = checkAccountLock(expectedUserId, expectedSessionId, actionLabel: "读取偏好") {
            return failure
        }
        guard let shared = checkedPrefsLocked(prefsURL) else {
            return StorageApiResult(ok: false, statusCode: 500, errorCode: "read_failed", errorMessage: "公共设置读取失败", body: [:])
        }
        var prefs = shared.filter { Self.sharedPrefKeys.contains($0.key) }
        if !sharedOnly, let uid = activeUserId {
            guard let obj = checkedPrefsLocked(userPrefsURL(for: uid)) else {
                return StorageApiResult(ok: false, statusCode: 500, errorCode: "read_failed", errorMessage: "本地学习设置读取失败", body: [:])
            }
            for k in Self.learningPrefKeys { prefs[k] = obj[k] }
        }
        return StorageApiResult(ok: true, statusCode: 200, errorCode: nil, errorMessage: nil, body: prefs)
    }

    func writePrefs(_ data: Data, expectedUserId: String? = nil, expectedSessionId: String? = nil) -> StorageApiResult {
        guard let incoming = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else {
            return StorageApiResult(ok: false, statusCode: 400, errorCode: "invalid_json", errorMessage: "偏好数据格式无效", body: [:])
        }
        ioLock.lock()
        defer { ioLock.unlock() }

        let hasLearning = Self.learningPrefKeys.contains { incoming[$0] != nil }
        if hasLearning {
            if let errRes = checkAccountLock(expectedUserId, expectedSessionId, actionLabel: "保存学习数据") {
                return errRes
            }
        }

        guard var shared = checkedPrefsLocked(prefsURL) else {
            return StorageApiResult(ok: false, statusCode: 500, errorCode: "read_failed", errorMessage: "无法读取公共设置，原文件已保留", body: [:])
        }
        for k in Self.sharedPrefKeys {
            if let v = incoming[k] { shared[k] = v }
        }
        if let err = writeSharedPrefsDictLocked(shared) {
            return StorageApiResult(ok: false, statusCode: 500, errorCode: "write_failed", errorMessage: "保存偏好失败：\(err.localizedDescription)", body: [:])
        }

        if hasLearning, let uid = activeUserId {
            ensureUserDirectories(for: uid)
            let upURL = userPrefsURL(for: uid)
            guard var userObj = checkedPrefsLocked(upURL) else {
                return StorageApiResult(ok: false, statusCode: 500, errorCode: "read_failed", errorMessage: "无法读取学习设置，原文件已保留", body: [:])
            }
            for k in Self.learningPrefKeys {
                if let v = incoming[k] { userObj[k] = v }
            }
            guard let out = try? JSONSerialization.data(withJSONObject: userObj) else {
                return StorageApiResult(ok: false, statusCode: 500, errorCode: "encode_failed", errorMessage: "序列化学习数据失败", body: [:])
            }
            if let err = StoragePathHelper.writeDataAtomically(out, to: upURL) {
                return StorageApiResult(ok: false, statusCode: 500, errorCode: "write_failed", errorMessage: "保存学习数据失败：\(err.localizedDescription)", body: [:])
            }
        }
        return StorageApiResult(ok: true, statusCode: 200, errorCode: nil, errorMessage: nil, body: ["ok": true])
    }

    func readUserData(expectedUserId: String? = nil, expectedSessionId: String? = nil) -> StorageApiResult {
        ioLock.lock()
        defer { ioLock.unlock() }
        if let failure = checkAccountLock(expectedUserId, expectedSessionId, actionLabel: "读取学习数据") { return failure }
        let uid = activeUserId!
        let upURL = userPrefsURL(for: uid)
        if !FileManager.default.fileExists(atPath: upURL.path) {
            return StorageApiResult(ok: true, statusCode: 200, errorCode: nil, errorMessage: nil, body: [
                "favorites": [],
                "favoriteLectures": [],
                "courseRemarks": [:],
                "watchProgress": [:],
            ])
        }
        guard let d = try? Data(contentsOf: upURL),
              let obj = try? JSONSerialization.jsonObject(with: d) as? [String: Any] else {
            return StorageApiResult(ok: false, statusCode: 500, errorCode: "read_failed", errorMessage: "读取用户学习数据失败", body: [:])
        }
        return StorageApiResult(ok: true, statusCode: 200, errorCode: nil, errorMessage: nil, body: obj)
    }

    func writeUserData(_ data: Data, expectedUserId: String? = nil, expectedSessionId: String? = nil) -> StorageApiResult {
        guard let incoming = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else {
            return StorageApiResult(ok: false, statusCode: 400, errorCode: "invalid_json", errorMessage: "学习数据格式无效", body: [:])
        }
        ioLock.lock()
        defer { ioLock.unlock() }
        if let errRes = checkAccountLock(expectedUserId, expectedSessionId, actionLabel: "写入学习数据") {
            return errRes
        }
        let uid = activeUserId!
        ensureUserDirectories(for: uid)
        var userObj: [String: Any] = [:]
        for k in Self.learningPrefKeys {
            if let v = incoming[k] { userObj[k] = v }
        }
        guard let out = try? JSONSerialization.data(withJSONObject: userObj) else {
            return StorageApiResult(ok: false, statusCode: 500, errorCode: "encode_failed", errorMessage: "序列化学习数据失败", body: [:])
        }
        if let err = StoragePathHelper.writeDataAtomically(out, to: userPrefsURL(for: uid)) {
            return StorageApiResult(ok: false, statusCode: 500, errorCode: "write_failed", errorMessage: "保存学习数据失败：\(err.localizedDescription)", body: [:])
        }
        return StorageApiResult(ok: true, statusCode: 200, errorCode: nil, errorMessage: nil, body: ["ok": true])
    }

    // MARK: - Knowledge Search Index (per-account isolated)
    private func searchIndexFile(for teclId: String, userId: String) -> URL {
        return searchIndexDir(for: userId).appendingPathComponent("\(Self.sanitizeToken(teclId)).json")
    }

    enum Collection { case notes, offline, searchIndex }

    // Check the request binding and take the snapshot under the same lock.
    func readCollection(_ collection: Collection, expectedUserId: String, expectedSessionId: String) -> StorageApiResult {
        ioLock.lock()
        defer { ioLock.unlock() }
        if let failure = checkAccountLock(expectedUserId, expectedSessionId, actionLabel: "读取本地数据") { return failure }
        let data: Data?
        switch collection {
        case .notes:
            return StorageApiResult(ok: true, statusCode: 200, errorCode: nil, errorMessage: nil, body: ["notes": listAllNotesLocked()])
        case .offline:
            data = try? JSONEncoder().encode(["records": listOfflineLocked()])
        case .searchIndex:
            data = readAllSearchIndicesLocked()
        }
        guard let data, let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            return StorageApiResult(ok: false, statusCode: 500, errorCode: "encode_failed", errorMessage: "本地数据读取失败", body: [:])
        }
        return StorageApiResult(ok: true, statusCode: 200, errorCode: nil, errorMessage: nil, body: obj)
    }

    func readAllSearchIndices() -> Data {
        ioLock.lock()
        defer { ioLock.unlock() }
        return readAllSearchIndicesLocked()
    }

    private func readAllSearchIndicesLocked() -> Data {
        guard let uid = activeUserId else {
            return Data("{\"courses\":{}}".utf8)
        }
        let dir = searchIndexDir(for: uid)
        let fm = FileManager.default
        guard let files = try? fm.contentsOfDirectory(at: dir, includingPropertiesForKeys: nil) else {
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

    func writeSearchIndex(teclId: String, data: Data, expectedUserId: String? = nil, expectedSessionId: String? = nil) -> StorageApiResult {
        let trimmed = teclId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty,
              let parsed = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            return StorageApiResult(ok: false, statusCode: 400, errorCode: "invalid_json", errorMessage: "索引数据格式无效", body: [:])
        }
        ioLock.lock()
        defer { ioLock.unlock() }
        if let errRes = checkAccountLock(expectedUserId, expectedSessionId, actionLabel: "写入索引") {
            return errRes
        }
        let uid = activeUserId!
        ensureUserDirectories(for: uid)
        var obj = parsed
        obj["teclId"] = trimmed
        guard let out = try? JSONSerialization.data(withJSONObject: obj) else {
            return StorageApiResult(ok: false, statusCode: 500, errorCode: "encode_failed", errorMessage: "索引序列化失败", body: [:])
        }
        if let err = StoragePathHelper.writeDataAtomically(out, to: searchIndexFile(for: trimmed, userId: uid)) {
            return StorageApiResult(ok: false, statusCode: 500, errorCode: "write_failed", errorMessage: "写入索引失败：\(err.localizedDescription)", body: [:])
        }
        return StorageApiResult(ok: true, statusCode: 200, errorCode: nil, errorMessage: nil, body: ["ok": true])
    }

    func clearAllSearchIndices(expectedUserId: String? = nil, expectedSessionId: String? = nil) -> StorageApiResult {
        ioLock.lock()
        defer { ioLock.unlock() }
        if let errRes = checkAccountLock(expectedUserId, expectedSessionId, actionLabel: "清空索引") {
            return errRes
        }
        let uid = activeUserId!
        let dir = searchIndexDir(for: uid)
        let fm = FileManager.default
        guard let files = try? fm.contentsOfDirectory(at: dir, includingPropertiesForKeys: nil) else {
            return StorageApiResult(ok: true, statusCode: 200, errorCode: nil, errorMessage: nil, body: ["ok": true])
        }
        var firstErr: Error?
        for file in files where file.pathExtension.lowercased() == "json" {
            do {
                try fm.removeItem(at: file)
            } catch {
                if firstErr == nil { firstErr = error }
            }
        }
        if let err = firstErr {
            return StorageApiResult(ok: false, statusCode: 500, errorCode: "delete_failed", errorMessage: "清空索引失败：\(err.localizedDescription)", body: [:])
        }
        return StorageApiResult(ok: true, statusCode: 200, errorCode: nil, errorMessage: nil, body: ["ok": true])
    }

    // MARK: - Notes (P1-01 isolated + P1-02 strict error handling & corruption protection)
    private func notesFile(for courId: String, userId: String) -> URL {
        return notesDir(for: userId).appendingPathComponent("\(Self.sanitizeToken(courId)).json")
    }

    private enum ReadNotesOutcome {
        case notFound
        case ok([[String: Any]])
        case readFailed(Error)
        case corrupt(backupPath: String?)
    }

    private func backupCorruptNotesFileLocked(_ url: URL) -> String? {
        let fm = FileManager.default
        let ts = Int(Date().timeIntervalSince1970)
        let backupURL = url.deletingLastPathComponent()
            .appendingPathComponent("\(url.lastPathComponent).corrupt.\(ts).bak")
        if fm.fileExists(atPath: backupURL.path) { return backupURL.lastPathComponent }
        do {
            try fm.copyItem(at: url, to: backupURL)
            return backupURL.lastPathComponent
        } catch {
            return nil
        }
    }

    private func readNotesFileStrictLocked(_ url: URL) -> ReadNotesOutcome {
        let fm = FileManager.default
        if !fm.fileExists(atPath: url.path) {
            return .notFound
        }
        let data: Data
        do {
            data = try Data(contentsOf: url)
        } catch {
            return .readFailed(error)
        }
        if data.isEmpty {
            let bak = backupCorruptNotesFileLocked(url)
            return .corrupt(backupPath: bak)
        }
        guard let parsed = try? JSONSerialization.jsonObject(with: data),
              let arr = parsed as? [[String: Any]] else {
            let bak = backupCorruptNotesFileLocked(url)
            return .corrupt(backupPath: bak)
        }
        return .ok(arr)
    }

    func listNotes(courId: String, expectedUserId: String? = nil, expectedSessionId: String? = nil) -> StorageApiResult {
        ioLock.lock()
        defer { ioLock.unlock() }
        if let failure = checkAccountLock(expectedUserId, expectedSessionId, actionLabel: "读取笔记") { return failure }
        guard let uid = activeUserId else {
            return StorageApiResult(ok: true, statusCode: 200, errorCode: nil, errorMessage: nil, body: ["notes": []])
        }
        let url = notesFile(for: courId, userId: uid)
        switch readNotesFileStrictLocked(url) {
        case .notFound:
            return StorageApiResult(ok: true, statusCode: 200, errorCode: nil, errorMessage: nil, body: ["notes": []])
        case .ok(let arr):
            return StorageApiResult(ok: true, statusCode: 200, errorCode: nil, errorMessage: nil, body: ["notes": arr])
        case .readFailed(let err):
            return StorageApiResult(ok: false, statusCode: 500, errorCode: "read_failed", errorMessage: "读取笔记文件失败：\(err.localizedDescription)", body: [:])
        case .corrupt(let bak):
            return StorageApiResult(ok: false, statusCode: 409, errorCode: "corrupt_notes_file", errorMessage: "笔记文件已损坏，已保留原文件\(bak != nil ? "并备份为 \(bak!)" : "")", body: [:])
        }
    }

    func listAllNotes() -> [[String: Any]] {
        ioLock.lock()
        defer { ioLock.unlock() }
        return listAllNotesLocked()
    }

    private func listAllNotesLocked() -> [[String: Any]] {
        guard let uid = activeUserId else { return [] }
        let dir = notesDir(for: uid)
        let fm = FileManager.default
        guard let files = try? fm.contentsOfDirectory(at: dir, includingPropertiesForKeys: nil) else {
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

    func createNote(courId: String, payload: [String: Any], expectedUserId: String? = nil, expectedSessionId: String? = nil) -> StorageApiResult {
        ioLock.lock()
        if let errRes = checkAccountLock(expectedUserId, expectedSessionId, actionLabel: "保存笔记") {
            ioLock.unlock()
            return errRes
        }
        let uid = activeUserId!
        let uNotesDir = notesDir(for: uid)
        let ownerSession = sessionId
        let file = notesFile(for: courId, userId: uid)
        ioLock.unlock()

        let noteId = "note-\(UUID().uuidString)"
        let timeSec = (payload["timeSec"] as? Double) ?? Double((payload["timeSec"] as? Int) ?? 0)
        let text = (payload["text"] as? String) ?? ""
        let slideTitle = payload["slideTitle"] as? String
        let courseName = payload["courseName"] as? String
        let teclId = payload["teclId"] as? String
        let teacherName = payload["teacherName"] as? String

        var imageName: String?
        var imageUrl: String?
        var writtenImageURL: URL?

        if let dataUrl = payload["imageDataUrl"] as? String, !dataUrl.isEmpty {
            let prefix = "data:image/png;base64,"
            guard dataUrl.hasPrefix(prefix) else {
                return StorageApiResult(ok: false, statusCode: 400, errorCode: "invalid_image", errorMessage: "截图格式无效（仅支持 PNG）", body: [:])
            }
            let b64 = String(dataUrl.dropFirst(prefix.count))
            guard let pngData = Data(base64Encoded: b64), StoragePathHelper.hasPngHeader(pngData) else {
                return StorageApiResult(ok: false, statusCode: 400, errorCode: "invalid_image", errorMessage: "截图数据损坏，无法保存", body: [:])
            }
            let fname = "\(Self.sanitizeToken(courId))_\(noteId).png"
            let imgPath = uNotesDir.appendingPathComponent(fname)
            if let err = StoragePathHelper.writeDataAtomically(pngData, to: imgPath) {
                return StorageApiResult(ok: false, statusCode: 500, errorCode: "image_write_failed", errorMessage: "保存截图失败：\(err.localizedDescription)", body: [:])
            }
            imageName = fname
            imageUrl = "/local/note-image/\(fname)"
            writtenImageURL = imgPath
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

        let rollbackImage: () -> Void = {
            if let imgURL = writtenImageURL {
                try? FileManager.default.removeItem(at: imgURL)
            }
        }

        ioLock.lock()
        defer { ioLock.unlock() }
        // Re-check account hasn't switched mid-flight
        guard activeUserId == uid && ownerSession == sessionId else {
            rollbackImage()
            return StorageApiResult(ok: false, statusCode: 409, errorCode: "account_changed", errorMessage: "账号已切换，已取消保存笔记", body: [:])
        }

        var existing: [[String: Any]] = []
        switch readNotesFileStrictLocked(file) {
        case .notFound:
            existing = []
        case .ok(let arr):
            existing = arr
        case .readFailed(let err):
            rollbackImage()
            return StorageApiResult(ok: false, statusCode: 500, errorCode: "read_failed", errorMessage: "读取现有笔记失败：\(err.localizedDescription)", body: [:])
        case .corrupt(let bak):
            rollbackImage()
            return StorageApiResult(ok: false, statusCode: 409, errorCode: "corrupt_notes_file", errorMessage: "现有笔记文件已损坏，已保护原文件未被覆盖\(bak != nil ? "（备份：\(bak!)）" : "")", body: [:])
        }

        existing.insert(note, at: 0)
        guard let out = try? JSONSerialization.data(withJSONObject: existing) else {
            rollbackImage()
            return StorageApiResult(ok: false, statusCode: 500, errorCode: "encode_failed", errorMessage: "笔记序列化失败", body: [:])
        }
        if let err = StoragePathHelper.writeDataAtomically(out, to: file) {
            rollbackImage()
            return StorageApiResult(ok: false, statusCode: 500, errorCode: "write_failed", errorMessage: "写入笔记文件失败：\(err.localizedDescription)", body: [:])
        }
        return StorageApiResult(ok: true, statusCode: 200, errorCode: nil, errorMessage: nil, body: ["note": note])
    }

    func updateNote(courId: String, noteId: String, text: String, expectedUserId: String? = nil, expectedSessionId: String? = nil) -> StorageApiResult {
        ioLock.lock()
        defer { ioLock.unlock() }
        if let errRes = checkAccountLock(expectedUserId, expectedSessionId, actionLabel: "编辑笔记") {
            return errRes
        }
        let uid = activeUserId!
        let file = notesFile(for: courId, userId: uid)
        var arr: [[String: Any]]
        switch readNotesFileStrictLocked(file) {
        case .notFound:
            return StorageApiResult(ok: false, statusCode: 404, errorCode: "not_found", errorMessage: "笔记文件不存在", body: [:])
        case .readFailed(let err):
            return StorageApiResult(ok: false, statusCode: 500, errorCode: "read_failed", errorMessage: "读取笔记失败：\(err.localizedDescription)", body: [:])
        case .corrupt(let bak):
            return StorageApiResult(ok: false, statusCode: 409, errorCode: "corrupt_notes_file", errorMessage: "笔记文件已损坏，已保留原文件\(bak != nil ? "（备份：\(bak!)）" : "")", body: [:])
        case .ok(let list):
            arr = list
        }
        guard let idx = arr.firstIndex(where: { ($0["id"] as? String) == noteId }) else {
            return StorageApiResult(ok: false, statusCode: 404, errorCode: "not_found", errorMessage: "未找到该条笔记", body: [:])
        }
        arr[idx]["text"] = text
        arr[idx]["updatedAt"] = Date().timeIntervalSince1970 * 1000
        let updated = arr[idx]
        guard let out = try? JSONSerialization.data(withJSONObject: arr) else {
            return StorageApiResult(ok: false, statusCode: 500, errorCode: "encode_failed", errorMessage: "笔记序列化失败", body: [:])
        }
        if let err = StoragePathHelper.writeDataAtomically(out, to: file) {
            return StorageApiResult(ok: false, statusCode: 500, errorCode: "write_failed", errorMessage: "保存笔记修改失败：\(err.localizedDescription)", body: [:])
        }
        return StorageApiResult(ok: true, statusCode: 200, errorCode: nil, errorMessage: nil, body: ["note": updated])
    }

    func deleteNote(courId: String, noteId: String, expectedUserId: String? = nil, expectedSessionId: String? = nil) -> StorageApiResult {
        ioLock.lock()
        defer { ioLock.unlock() }
        if let errRes = checkAccountLock(expectedUserId, expectedSessionId, actionLabel: "删除笔记") {
            return errRes
        }
        let uid = activeUserId!
        let uNotesDir = notesDir(for: uid)
        let file = notesFile(for: courId, userId: uid)
        let arr: [[String: Any]]
        switch readNotesFileStrictLocked(file) {
        case .notFound:
            return StorageApiResult(ok: false, statusCode: 404, errorCode: "not_found", errorMessage: "未找到该条笔记", body: [:])
        case .readFailed(let err):
            return StorageApiResult(ok: false, statusCode: 500, errorCode: "read_failed", errorMessage: "读取笔记失败：\(err.localizedDescription)", body: [:])
        case .corrupt(let bak):
            return StorageApiResult(ok: false, statusCode: 409, errorCode: "corrupt_notes_file", errorMessage: "笔记文件已损坏，已保留原文件\(bak != nil ? "（备份：\(bak!)）" : "")", body: [:])
        case .ok(let list):
            arr = list
        }
        var kept: [[String: Any]] = []
        var imagesToRemove: [String] = []
        var found = false
        for item in arr {
            if (item["id"] as? String) == noteId {
                found = true
                if let img = item["imageName"] as? String, !img.isEmpty {
                    imagesToRemove.append(URL(fileURLWithPath: img).lastPathComponent)
                }
            } else {
                kept.append(item)
            }
        }
        if !found {
            return StorageApiResult(ok: false, statusCode: 404, errorCode: "not_found", errorMessage: "未找到该条笔记", body: [:])
        }
        guard let out = try? JSONSerialization.data(withJSONObject: kept) else {
            return StorageApiResult(ok: false, statusCode: 500, errorCode: "encode_failed", errorMessage: "笔记序列化失败", body: [:])
        }
        // Write updated JSON BEFORE removing image files so write failure never orphans/loses screenshots
        if let err = StoragePathHelper.writeDataAtomically(out, to: file) {
            return StorageApiResult(ok: false, statusCode: 500, errorCode: "write_failed", errorMessage: "删除笔记失败：\(err.localizedDescription)", body: [:])
        }
        for safe in imagesToRemove {
            try? FileManager.default.removeItem(at: uNotesDir.appendingPathComponent(safe))
        }
        return StorageApiResult(ok: true, statusCode: 200, errorCode: nil, errorMessage: nil, body: ["ok": true])
    }

    func noteImageURL(fileName: String, expectedUserId: String, expectedSessionId: String) -> (url: URL?, error: StorageApiResult?) {
        ioLock.lock()
        defer { ioLock.unlock() }
        if let err = checkAccountLock(expectedUserId, expectedSessionId, actionLabel: "读取笔记截图") {
            return (nil, err)
        }
        guard let uid = activeUserId else { return (nil, nil) }
        let safe = URL(fileURLWithPath: fileName).lastPathComponent
        guard !safe.isEmpty, safe.hasSuffix(".png") else { return (nil, nil) }
        let url = notesDir(for: uid).appendingPathComponent(safe)
        return (FileManager.default.fileExists(atPath: url.path) ? url : nil, nil)
    }

    private func noteImageURL(fileName: String, in dir: URL?) -> URL? {
        guard let dir = dir else { return nil }
        let safe = URL(fileURLWithPath: fileName).lastPathComponent
        guard !safe.isEmpty, safe.hasSuffix(".png") else { return nil }
        let url = dir.appendingPathComponent(safe)
        return FileManager.default.fileExists(atPath: url.path) ? url : nil
    }

    private func resolveExportNotesDir(
        expectedUserId: String,
        expectedSessionId: String,
        needsImages: Bool
    ) -> (dir: URL?, error: StorageApiResult?) {
        ioLock.lock()
        defer { ioLock.unlock() }
        let hasBindingHeaders = !expectedUserId.isEmpty || !expectedSessionId.isEmpty
        if hasBindingHeaders || needsImages {
            if let failure = checkAccountLock(expectedUserId, expectedSessionId, actionLabel: "导出笔记") {
                return (nil, failure)
            }
            return (notesDir(for: activeUserId!), nil)
        }
        return (nil, nil)
    }

    // MARK: - Save Panels (P3-01 Markdown export with images/ + cancellation & error distinction)
    func saveMarkdownBundleWithPanel(
        defaultName: String,
        content: String,
        imageNames: [String],
        expectedUserId: String,
        expectedSessionId: String
    ) -> StorageApiResult {
        let resolved = resolveExportNotesDir(
            expectedUserId: expectedUserId,
            expectedSessionId: expectedSessionId,
            needsImages: !imageNames.isEmpty
        )
        if let err = resolved.error { return err }

        let validImages: [(safeName: String, url: URL)] = imageNames.compactMap { raw in
            let safe = URL(fileURLWithPath: raw).lastPathComponent
            guard let url = noteImageURL(fileName: safe, in: resolved.dir) else { return nil }
            return (safe, url)
        }

        let rawBase = defaultName.lowercased().hasSuffix(".md")
            ? String(defaultName.dropLast(3))
            : defaultName
        let cleanBase = StoragePathHelper.sanitizeExportFilename(rawBase, fallback: "补天笔记导出")

        if validImages.isEmpty {
            var res: [String: Any] = ["saved": false, "cancelled": true]
            let run = {
                let panel = NSSavePanel()
                panel.nameFieldStringValue = "\(cleanBase).md"
                panel.canCreateDirectories = true
                panel.title = "导出 Markdown 笔记"
                if panel.runModal() == .OK, let dest = panel.url {
                    if let err = StoragePathHelper.writeDataAtomically(Data(content.utf8), to: dest) {
                        res = ["saved": false, "cancelled": false, "error": "写入 Markdown 失败：\(err.localizedDescription)"]
                    } else {
                        res = ["saved": true, "cancelled": false]
                        DispatchQueue.main.async {
                            NSWorkspace.shared.activateFileViewerSelecting([dest])
                        }
                    }
                }
            }
            if Thread.isMainThread { run() } else { DispatchQueue.main.sync(execute: run) }
            let ok = (res["saved"] as? Bool) == true || (res["cancelled"] as? Bool) == true
            return StorageApiResult(
                ok: ok,
                statusCode: ok ? 200 : 500,
                errorCode: ok ? nil : "export_failed",
                errorMessage: ok ? nil : (res["error"] as? String),
                body: res
            )
        }

        var res: [String: Any] = ["saved": false, "cancelled": true]
        let run = {
            let panel = NSSavePanel()
            panel.nameFieldStringValue = cleanBase
            panel.canCreateDirectories = true
            panel.title = "导出笔记文件夹（含 images 截图）"
            panel.message = "将创建文件夹，内含 \(cleanBase).md 和 images/ 截图目录"
            if panel.runModal() == .OK, let rawDest = panel.url {
                let fm = FileManager.default
                var dest = rawDest
                // Avoid silently overwriting an unrelated existing folder unless it matches
                if fm.fileExists(atPath: dest.path) {
                    var idx = 2
                    let parent = dest.deletingLastPathComponent()
                    let name = dest.lastPathComponent
                    while fm.fileExists(atPath: parent.appendingPathComponent("\(name)_\(idx)").path) {
                        idx += 1
                    }
                    dest = parent.appendingPathComponent("\(name)_\(idx)", isDirectory: true)
                }
                let imagesDir = dest.appendingPathComponent("images", isDirectory: true)
                do {
                    try fm.createDirectory(at: imagesDir, withIntermediateDirectories: true)
                    let mdName = "\(StoragePathHelper.sanitizeExportFilename(dest.lastPathComponent, fallback: "笔记")).md"
                    let mdURL = dest.appendingPathComponent(mdName)
                    if let err = StoragePathHelper.writeDataAtomically(Data(content.utf8), to: mdURL) {
                        throw err
                    }
                    var copiedCount = 0
                    for item in validImages {
                        let target = imagesDir.appendingPathComponent(item.safeName)
                        if fm.fileExists(atPath: target.path) {
                            try fm.removeItem(at: target)
                        }
                        try fm.copyItem(at: item.url, to: target)
                        copiedCount += 1
                    }
                    res = ["saved": true, "cancelled": false, "imagesCopied": copiedCount]
                    DispatchQueue.main.async {
                        NSWorkspace.shared.activateFileViewerSelecting([mdURL])
                    }
                } catch {
                    res = ["saved": false, "cancelled": false, "error": "导出 Markdown 失败：\(error.localizedDescription)"]
                }
            }
        }
        if Thread.isMainThread { run() } else { DispatchQueue.main.sync(execute: run) }
        let ok = (res["saved"] as? Bool) == true || (res["cancelled"] as? Bool) == true
        return StorageApiResult(
            ok: ok,
            statusCode: ok ? 200 : 500,
            errorCode: ok ? nil : "export_failed",
            errorMessage: ok ? nil : (res["error"] as? String),
            body: res
        )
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

    private func candidateOfflineVideoDirsLocked(for uid: String, fileName: String) -> [URL] {
        var dirs: [URL] = []
        let safe = URL(fileURLWithPath: fileName).lastPathComponent
        if let match = offlineRecords.values.first(where: {
            URL(fileURLWithPath: $0.fileName).lastPathComponent == safe ||
            ($0.secondaryFileName.map { URL(fileURLWithPath: $0).lastPathComponent == safe } ?? false)
        }), let sd = match.storageDir, !sd.isEmpty {
            dirs.append(URL(fileURLWithPath: sd, isDirectory: true))
        }
        let current = offlineDirs(for: uid)
        let def = defaultOfflineDirs(for: uid)
        dirs.append(current.videos)
        dirs.append(def.videos)
        dirs.append(def.root)
        var seen = Set<String>()
        return dirs.filter { seen.insert($0.standardizedFileURL.path).inserted }
    }

    func openOfflineFolder(fileName: String?, expectedUserId: String, expectedSessionId: String) -> StorageApiResult {
        ioLock.lock()
        if let failure = checkAccountLock(expectedUserId, expectedSessionId, actionLabel: "打开下载目录") {
            ioLock.unlock()
            return failure
        }
        let dir = offlineDirs(for: expectedUserId).videos
        let revealCandidates = fileName.map { candidateOfflineVideoDirsLocked(for: expectedUserId, fileName: $0) } ?? []
        ioLock.unlock()
        let fm = FileManager.default
        try? fm.createDirectory(at: dir, withIntermediateDirectories: true)
        var ok = false
        let run = {
            if let name = fileName, name.hasSuffix(".mp4") {
                let safe = URL(fileURLWithPath: name).lastPathComponent
                for candDir in revealCandidates {
                    let file = candDir.appendingPathComponent(safe)
                    if fm.fileExists(atPath: file.path) {
                        NSWorkspace.shared.activateFileViewerSelecting([file])
                        ok = true
                        return
                    }
                }
            }
            ok = NSWorkspace.shared.open(dir)
        }
        if Thread.isMainThread { run() } else { DispatchQueue.main.sync(execute: run) }
        return StorageApiResult(ok: true, statusCode: 200, errorCode: nil, errorMessage: nil, body: ["ok": ok])
    }

    func exportNotesPDFWithPanel(
        defaultName: String,
        courseName: String,
        lectureTitle: String,
        teacherName: String,
        notes: [[String: Any]],
        expectedUserId: String,
        expectedSessionId: String
    ) -> StorageApiResult {
        let needsImages = notes.contains { (($0["imageName"] as? String) ?? "").isEmpty == false }
        let resolved = resolveExportNotesDir(
            expectedUserId: expectedUserId,
            expectedSessionId: expectedSessionId,
            needsImages: needsImages
        )
        if let err = resolved.error { return err }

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
        guard let dest = destURL else {
            return StorageApiResult(ok: true, statusCode: 200, errorCode: nil, errorMessage: nil, body: ["saved": false])
        }

        let pageW: CGFloat = 595.28 // A4 width in pt
        let pageH: CGFloat = 841.89 // A4 height in pt
        let marginX: CGFloat = 42
        let marginTop: CGFloat = 44
        let marginBottom: CGFloat = 46
        let contentW = pageW - marginX * 2
        let maxY = pageH - marginBottom

        var mediaBox = CGRect(x: 0, y: 0, width: pageW, height: pageH)
        guard let pdfCtx = CGContext(dest as CFURL, mediaBox: &mediaBox, nil) else {
            return StorageApiResult(ok: false, statusCode: 500, errorCode: "pdf_write_failed", errorMessage: "无法创建 PDF 文件，请检查保存路径权限", body: [:])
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
               let imgURL = noteImageURL(fileName: imgName, in: resolved.dir),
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
        return StorageApiResult(ok: true, statusCode: 200, errorCode: nil, errorMessage: nil, body: ["saved": true])
    }

    func exportNotesHTMLWithPanel(
        defaultName: String,
        courseName: String,
        lectureTitle: String,
        teacherName: String,
        notes: [[String: Any]],
        expectedUserId: String,
        expectedSessionId: String
    ) -> StorageApiResult {
        let needsImages = notes.contains { (($0["imageName"] as? String) ?? "").isEmpty == false }
        let resolved = resolveExportNotesDir(
            expectedUserId: expectedUserId,
            expectedSessionId: expectedSessionId,
            needsImages: needsImages
        )
        if let err = resolved.error { return err }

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
        guard let dest = destURL else {
            return StorageApiResult(ok: true, statusCode: 200, errorCode: nil, errorMessage: nil, body: ["saved": false])
        }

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
               let imgURL = noteImageURL(fileName: imgName, in: resolved.dir),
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
            return StorageApiResult(ok: true, statusCode: 200, errorCode: nil, errorMessage: nil, body: ["saved": true])
        } catch {
            return StorageApiResult(ok: true, statusCode: 200, errorCode: nil, errorMessage: nil, body: ["saved": false])
        }
    }

    private final class NoRedirectCoursewareDelegate: NSObject, URLSessionTaskDelegate {
        func urlSession(
            _ session: URLSession,
            task: URLSessionTask,
            willPerformHTTPRedirection response: HTTPURLResponse,
            newRequest request: URLRequest,
            completionHandler: @escaping (URLRequest?) -> Void
        ) {
            completionHandler(nil)
        }
    }

    static func validateCoursewareDownloadResponse(
        statusCode: Int,
        finalURL: URL?,
        locationHeader: String?,
        contentType: String?,
        data: Data,
        expectPDF: Bool
    ) -> String? {
        if statusCode == 401 || statusCode == 403 {
            return "登录已失效或无权限下载课件，请重新登录后重试"
        }
        if (300...399).contains(statusCode) {
            let loc = (locationHeader ?? "").lowercased()
            if loc.contains("authserver") || loc.contains("/login") {
                return "登录已失效，服务器跳转到登录页面"
            }
            return "课件下载被重定向（HTTP \(statusCode)），请重新登录后重试"
        }
        if let finalStr = finalURL?.absoluteString.lowercased(),
           finalStr.contains("authserver") || finalStr.contains("/login") {
            return "登录已失效，服务器跳转到登录页面"
        }
        if statusCode != 200 {
            return "课件下载失败：服务器返回 HTTP \(statusCode)"
        }
        if data.isEmpty {
            return "下载到的课件内容为空"
        }
        let ct = (contentType ?? "").lowercased()
        if ct.contains("text/html") || ct.contains("application/xhtml") ||
            ct.contains("application/json") || ct.contains("text/xml") || ct.contains("application/xml") {
            return "下载内容不是有效课件（Content-Type: \(ct)），可能登录已失效"
        }
        var startIdx = data.startIndex
        if data.count >= 3,
           data[startIdx] == 0xEF,
           data[data.index(startIdx, offsetBy: 1)] == 0xBB,
           data[data.index(startIdx, offsetBy: 2)] == 0xBF {
            startIdx = data.index(startIdx, offsetBy: 3)
        }
        let endIdx = data.index(startIdx, offsetBy: min(512, data.distance(from: startIdx, to: data.endIndex)))
        let head = String(decoding: data[startIdx..<endIdx], as: UTF8.self)
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased()
        if head.hasPrefix("<!doctype html") || head.hasPrefix("<html") || head.hasPrefix("<head") ||
            head.hasPrefix("<body") || head.hasPrefix("<script") || head.hasPrefix("<?xml") ||
            head.hasPrefix("{") || head.hasPrefix("[{\"") {
            return "下载内容疑似网页或错误响应，已阻止保存为课件，请重新登录后重试"
        }
        if expectPDF {
            if !ct.contains("application/pdf") {
                return "服务器返回的不是 PDF 文件（Content-Type: \(ct.isEmpty ? "缺失" : ct)），已阻止保存"
            }
            if !data.starts(with: Data("%PDF-".utf8)) {
                return "文件内容缺少有效 PDF 文件头，可能登录已失效或文件已损坏"
            }
        }
        return nil
    }

    func downloadAndSavePDF(
        urlString: String,
        defaultName: String,
        expectedUserId: String,
        expectedSessionId: String
    ) -> StorageApiResult {
        ioLock.lock()
        let preCheck = checkAccountLock(expectedUserId, expectedSessionId, actionLabel: "下载课程资料")
        ioLock.unlock()
        if let err = preCheck { return err }

        let targetURL: URL?
        if urlString.hasPrefix("/api/") {
            let suffix = String(urlString.dropFirst("/api".count))
            targetURL = URL(string: "https://ft.nuaa.edu.cn/jy-application-resourcemanage\(suffix)")
        } else {
            targetURL = URL(string: urlString)
        }
        guard let url = targetURL, Self.isAllowedNuaaURL(url) else {
            return StorageApiResult(ok: false, statusCode: 400, errorCode: "invalid_url", errorMessage: "无效或不受支持的课件地址", body: [:])
        }

        let expectPDF = defaultName.lowercased().hasSuffix(".pdf")
            || url.path.lowercased().hasSuffix(".pdf")
            || urlString.lowercased().contains("/download/pdf")

        var req = URLRequest(url: url)
        req.setValue("https://ft.nuaa.edu.cn/jy-application-resourcemanage-ui/", forHTTPHeaderField: "Referer")
        if let cookieHeader = CookieStore.shared.header(for: url) {
            req.setValue(cookieHeader, forHTTPHeaderField: "Cookie")
        }

        let cfg = URLSessionConfiguration.ephemeral
        cfg.timeoutIntervalForRequest = 30
        cfg.waitsForConnectivity = false
        let delegate = NoRedirectCoursewareDelegate()
        let session = URLSession(configuration: cfg, delegate: delegate, delegateQueue: nil)
        defer { session.invalidateAndCancel() }

        let sem = DispatchSemaphore(value: 0)
        let resLock = NSLock()
        var outData = Data()
        var outResp: HTTPURLResponse?
        var outErr: Error?
        let task = session.dataTask(with: req) { data, resp, err in
            let safeData = (data?.count ?? 0) <= 200 * 1024 * 1024 ? (data ?? Data()) : Data()
            resLock.lock()
            outData = safeData
            outResp = resp as? HTTPURLResponse
            outErr = (data?.count ?? 0) > 200 * 1024 * 1024
                ? NSError(domain: "FeitianCourseware", code: 413, userInfo: [NSLocalizedDescriptionKey: "课件超过 200 MB 大小限制"])
                : err
            resLock.unlock()
            sem.signal()
        }
        task.resume()
        guard sem.wait(timeout: .now() + 30) == .success else {
            task.cancel()
            return StorageApiResult(ok: false, statusCode: 504, errorCode: "download_timeout", errorMessage: "课件下载超时，请重试", body: [:])
        }
        resLock.lock()
        let finalData = outData
        let finalResp = outResp
        let finalErr = outErr
        resLock.unlock()

        if let err = finalErr {
            return StorageApiResult(ok: false, statusCode: 502, errorCode: "download_failed", errorMessage: "课件下载失败：\(err.localizedDescription)", body: [:])
        }
        guard let http = finalResp else {
            return StorageApiResult(ok: false, statusCode: 502, errorCode: "download_failed", errorMessage: "未收到有效的 HTTP 响应", body: [:])
        }

        if let errMsg = Self.validateCoursewareDownloadResponse(
            statusCode: http.statusCode,
            finalURL: http.url,
            locationHeader: http.value(forHTTPHeaderField: "Location"),
            contentType: http.value(forHTTPHeaderField: "Content-Type"),
            data: finalData,
            expectPDF: expectPDF
        ) {
            let status = (http.statusCode == 401 || http.statusCode == 403 || errMsg.contains("登录已失效")) ? 401 : 422
            return StorageApiResult(ok: false, statusCode: status, errorCode: "invalid_courseware_file", errorMessage: errMsg, body: [:])
        }

        ioLock.lock()
        let postCheck = checkAccountLock(expectedUserId, expectedSessionId, actionLabel: "保存课程资料")
        ioLock.unlock()
        if let err = postCheck { return err }

        var saved = false
        var cancelled = true
        var writeErr: Error?
        let run = {
            let panel = NSSavePanel()
            panel.nameFieldStringValue = defaultName
            panel.canCreateDirectories = true
            panel.title = "保存课程资料"
            if panel.runModal() == .OK, let dest = panel.url {
                cancelled = false
                if let err = StoragePathHelper.writeDataAtomically(outData, to: dest) {
                    writeErr = err
                } else {
                    saved = true
                }
            }
        }
        if Thread.isMainThread { run() } else { DispatchQueue.main.sync(execute: run) }
        if let err = writeErr {
            return StorageApiResult(ok: false, statusCode: 500, errorCode: "write_failed", errorMessage: "保存课件失败：\(err.localizedDescription)", body: [:])
        }
        return StorageApiResult(ok: true, statusCode: 200, errorCode: nil, errorMessage: nil, body: ["saved": saved, "cancelled": cancelled])
    }

    // MARK: - Offline Video Downloads (P1-01 isolated, P1-04 track probe, P1-05 validation & atomic replace, P2-01 resume across restarts)
    private func loadOfflineIndexLocked(for userId: String) {
        let odirs = offlineDirs(for: userId)
        guard let data = try? Data(contentsOf: odirs.index),
              let arr = try? JSONDecoder().decode([OfflineRecordModel].self, from: data) else {
            return
        }
        var dirty = false
        let fm = FileManager.default
        let reconcilePartFlag: ([URL], String?, Bool?, String) -> (Bool, Bool) = { tmpDirs, partName, flag, defaultName in
            guard flag == true else { return (false, false) }
            let candidates = tmpDirs.map { $0.appendingPathComponent(partName ?? defaultName) }
            guard let url = candidates.first(where: { fm.fileExists(atPath: $0.path) }) else {
                return (false, true)
            }
            if Self.validateDownloadedRawFile(url, expectedBytes: -1) != nil {
                try? fm.removeItem(at: url)
                return (false, true)
            }
            return (true, false)
        }
        for var rec in arr {
            var recordVideoDirs = [odirs.videos, defaultOfflineDirs(for: userId).videos, odirs.root]
            var recordTmpDirs = [odirs.tmp, defaultOfflineDirs(for: userId).tmp]
            if let stored = rec.storageDir, !stored.isEmpty {
                let storedVideos = URL(fileURLWithPath: stored, isDirectory: true).standardizedFileURL
                recordVideoDirs.insert(storedVideos, at: 0)
                recordTmpDirs.insert(storedVideos.deletingLastPathComponent().appendingPathComponent("tmp", isDirectory: true), at: 0)
            }
            var seenVideo = Set<String>()
            recordVideoDirs = recordVideoDirs.filter { seenVideo.insert($0.standardizedFileURL.path).inserted }
            var seenTmp = Set<String>()
            recordTmpDirs = recordTmpDirs.filter { seenTmp.insert($0.standardizedFileURL.path).inserted }
            if rec.status == "downloading" || rec.status == "paused" || rec.status == "error" {
                let tok = Self.sanitizeToken(rec.courId)
                let (pOk, pChg) = reconcilePartFlag(recordTmpDirs, rec.primaryPartName, rec.primaryDone, "\(tok)_primary.part")
                rec.primaryDone = pOk
                if pChg { dirty = true }
                if rec.secondaryUrl != nil && !(rec.secondaryUrl!.isEmpty) {
                    let (sOk, sChg) = reconcilePartFlag(recordTmpDirs, rec.secondaryPartName, rec.secondaryDone, "\(tok)_secondary.part")
                    rec.secondaryDone = sOk
                    if sChg { dirty = true }
                }
                if rec.audioUrl != nil && !(rec.audioUrl!.isEmpty) {
                    let (aOk, aChg) = reconcilePartFlag(recordTmpDirs, rec.audioPartName, rec.audioDone, "\(tok)_audio.part")
                    rec.audioDone = aOk
                    if aChg { dirty = true }
                }
                let sumPartSize: () -> Int64 = {
                    var total: Int64 = 0
                    let names: [String] = [
                        rec.primaryPartName ?? "\(tok)_primary.part",
                        rec.secondaryUrl != nil && !rec.secondaryUrl!.isEmpty ? (rec.secondaryPartName ?? "\(tok)_secondary.part") : "",
                        rec.audioUrl != nil && !rec.audioUrl!.isEmpty ? (rec.audioPartName ?? "\(tok)_audio.part") : "",
                    ].filter { !$0.isEmpty }
                    for name in names {
                        if let u = recordTmpDirs.map({ $0.appendingPathComponent(name) }).first(where: { fm.fileExists(atPath: $0.path) }) {
                            total += Self.validPartialBytes(at: u)
                        }
                    }
                    return total
                }
                let diskBytes = sumPartSize()
                if diskBytes > rec.receivedBytes {
                    rec.receivedBytes = diskBytes
                    if rec.totalBytes > 0 {
                        rec.progress = max(rec.progress, min(0.95, Double(diskBytes) / Double(rec.totalBytes)))
                    }
                    dirty = true
                }
            }
            if rec.status == "downloading" {
                let allReady = (rec.primaryDone == true) &&
                    ((rec.secondaryUrl ?? "").isEmpty || rec.secondaryDone == true) &&
                    ((rec.audioUrl ?? "").isEmpty || rec.audioDone == true)
                if allReady || !(rec.primaryUrl ?? "").isEmpty {
                    rec.status = "paused"
                    rec.stage = allReady ? "待校验封装" : "已暂停"
                } else {
                    rec.status = "error"
                    rec.stage = "需重新下载"
                    rec.error = "上次下载已中断且缺少续传信息，请重新下载"
                }
                rec.speedBytesPerSec = 0
                dirty = true
            } else if rec.status == "done" {
                // Validate existing done records without breaking valid legacy caches
                let safePrimary = URL(fileURLWithPath: rec.fileName).lastPathComponent
                let actualPrimary = recordVideoDirs.map { $0.appendingPathComponent(safePrimary) }.first { fm.fileExists(atPath: $0.path) }
                guard let validP = actualPrimary else {
                    rec.status = "error"
                    rec.stage = "缓存异常"
                    rec.error = "缓存视频文件缺失，请重新下载"
                    dirty = true
                    offlineRecords[rec.courId] = rec
                    continue
                }
                // Check if we need to validate or backfill legacy metadata (durationSec / hasAudio / role)
                let needsProbe = rec.durationSec == nil || rec.primaryHasAudio == nil || rec.primaryRole == nil
                let fSize = ((try? fm.attributesOfItem(atPath: validP.path)[.size]) as? Int64) ?? 0
                let peekHeadIsText: () -> Bool = {
                    guard let handle = try? FileHandle(forReadingFrom: validP) else { return false }
                    defer { try? handle.close() }
                    let headData = (try? handle.read(upToCount: 512)) ?? Data()
                    return StoragePathHelper.isTextOrHtmlHeader(headData)
                }
                if fSize < 4096 {
                    rec.status = "error"
                    rec.stage = "缓存异常"
                    rec.error = "缓存文件无效或已损坏（文件过小），请重新下载"
                    dirty = true
                } else if peekHeadIsText() {
                    rec.status = "error"
                    rec.stage = "缓存异常"
                    rec.error = "缓存文件不是有效视频（检测到网页/错误内容），请重新下载"
                    dirty = true
                } else if needsProbe {
                    let vInfo = validatePlayableVideoFile(validP)
                    if !vInfo.valid {
                        rec.status = "error"
                        rec.stage = "缓存异常"
                        rec.error = vInfo.error ?? "缓存视频无法读取，请重新下载"
                        dirty = true
                    } else {
                        rec.durationSec = vInfo.durationSec
                        rec.primaryHasAudio = vInfo.hasAudio
                        if rec.primaryRole == nil {
                            rec.primaryRole = (rec.viewMode == "teacher") ? "teacher" : "ppt"
                        }
                        if !vInfo.resolution.isEmpty {
                            rec.actualResolution = vInfo.resolution
                        }
                        dirty = true
                    }
                }
                // Also probe/verify secondary file if dual mode
                if rec.status == "done", let secName = rec.secondaryFileName, !secName.isEmpty {
                    let safeSecondary = URL(fileURLWithPath: secName).lastPathComponent
                    let actualSec = recordVideoDirs.map { $0.appendingPathComponent(safeSecondary) }.first { fm.fileExists(atPath: $0.path) }
                    if let validS = actualSec {
                        if rec.secondaryHasAudio == nil || rec.secondaryRole == nil {
                            let sInfo = validatePlayableVideoFile(validS)
                            if !sInfo.valid {
                                rec.status = "error"
                                rec.stage = "缓存异常"
                                rec.error = "双屏副视频损坏或无效，请重新下载"
                                dirty = true
                            } else {
                                rec.secondaryHasAudio = sInfo.hasAudio
                                rec.secondaryRole = "teacher"
                                dirty = true
                            }
                        }
                    } else {
                        rec.status = "error"
                        rec.stage = "缓存异常"
                        rec.error = "双屏副视频文件缺失，请重新下载"
                        dirty = true
                    }
                }
            }
            offlineRecords[rec.courId] = rec
        }
        if dirty {
            saveOfflineIndexLocked(for: userId)
        }
    }

    @discardableResult
    private func saveOfflineIndexLocked(for userId: String) -> Bool {
        let odirs = offlineDirs(for: userId)
        let list = Array(offlineRecords.values).sorted { $0.createdAt > $1.createdAt }
        guard let data = try? JSONEncoder().encode(list) else { return false }
        return StoragePathHelper.writeDataAtomically(data, to: odirs.index) == nil
    }

    func listOffline() -> [OfflineRecordModel] {
        ioLock.lock()
        defer { ioLock.unlock() }
        return listOfflineLocked()
    }

    private func listOfflineLocked() -> [OfflineRecordModel] {
        guard activeUserId != nil else { return [] }
        return Array(offlineRecords.values).sorted { $0.createdAt > $1.createdAt }
    }

    static func parseContentRange(_ header: String?, expectedStart: Int64, contentLength: Int64) -> Int64? {
        guard let raw = header?.trimmingCharacters(in: .whitespacesAndNewlines),
              raw.lowercased().hasPrefix("bytes ") else {
            return nil
        }
        let body = raw.dropFirst(6).trimmingCharacters(in: .whitespaces)
        let slashParts = body.split(separator: "/", maxSplits: 1)
        guard slashParts.count == 2,
              let total = Int64(slashParts[1]),
              total > 0 else {
            return nil
        }
        let dashParts = slashParts[0].split(separator: "-", maxSplits: 1)
        guard dashParts.count == 2,
              let start = Int64(dashParts[0]),
              let end = Int64(dashParts[1]),
              start == expectedStart,
              end >= start,
              total > end else {
            return nil
        }
        if contentLength > 0 && (end - start + 1) != contentLength {
            return nil
        }
        return total
    }

    static func is416Satisfied(contentRange: String?, existingBytes: Int64) -> Bool {
        guard existingBytes >= 1024,
              let raw = contentRange?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() else {
            return false
        }
        let normalized = raw.split(whereSeparator: { $0.isWhitespace }).joined(separator: " ")
        return normalized == "bytes */\(existingBytes)"
    }

    static func validPartialBytes(at url: URL) -> Int64 {
        let fm = FileManager.default
        guard fm.fileExists(atPath: url.path),
              let attrs = try? fm.attributesOfItem(atPath: url.path),
              let size = attrs[.size] as? Int64,
              size > 0 else {
            return 0
        }
        if let handle = try? FileHandle(forReadingFrom: url) {
            let head = (try? handle.read(upToCount: 512)) ?? Data()
            try? handle.close()
            if StoragePathHelper.isTextOrHtmlHeader(head) {
                try? fm.removeItem(at: url)
                return 0
            }
        }
        return size
    }

    private func makeDownloadRequest(_ url: URL, rangeStart: Int64 = 0) -> URLRequest {
        var req = URLRequest(url: url)
        req.setValue("https://ft.nuaa.edu.cn/", forHTTPHeaderField: "Referer")
        if let cookie = CookieStore.shared.header(for: url) {
            req.setValue(cookie, forHTTPHeaderField: "Cookie")
        }
        if rangeStart > 0 {
            req.setValue("bytes=\(rangeStart)-", forHTTPHeaderField: "Range")
        }
        return req
    }

    private func buildJobContext(
        from record: OfflineRecordModel,
        userId: String,
        generation: UInt64
    ) -> OfflineJobContext? {
        guard let pUrlStr = record.primaryUrl, !pUrlStr.isEmpty else { return nil }
        let baseDirs = offlineDirs(for: userId)
        let odirs: (root: URL, videos: URL, tmp: URL, index: URL)
        if let recDir = record.storageDir, !recDir.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            let videosURL = URL(fileURLWithPath: recDir, isDirectory: true)
            let rootURL = videosURL.deletingLastPathComponent()
            let tmpURL = rootURL.appendingPathComponent("tmp", isDirectory: true)
            try? FileManager.default.createDirectory(at: videosURL, withIntermediateDirectories: true)
            try? FileManager.default.createDirectory(at: tmpURL, withIntermediateDirectories: true)
            odirs = (rootURL, videosURL, tmpURL, baseDirs.index)
        } else {
            odirs = baseDirs
        }
        let baseToken = Self.sanitizeToken(record.courId)
        let viewMode = record.viewMode ?? "ppt"
        let quality = record.quality ?? "original"
        let pPartName = record.primaryPartName ?? "\(baseToken)_primary.part"
        let sPartName = record.secondaryPartName ?? "\(baseToken)_secondary.part"
        let aPartName = record.audioPartName ?? "\(baseToken)_audio.part"
        let pDest = odirs.videos.appendingPathComponent(URL(fileURLWithPath: record.fileName).lastPathComponent)
        let sDest = record.secondaryFileName.map { odirs.videos.appendingPathComponent(URL(fileURLWithPath: $0).lastPathComponent) }

        let ctx = OfflineJobContext(
            courId: record.courId,
            ownerUserId: userId,
            generation: generation,
            viewMode: viewMode,
            quality: quality,
            primaryUrlStr: pUrlStr,
            secondaryUrlStr: record.secondaryUrl,
            audioUrlStr: record.audioUrl,
            primaryTemp: odirs.tmp.appendingPathComponent(pPartName),
            primaryDest: pDest,
            secondaryDest: sDest,
            offlineTmpDir: odirs.tmp,
            baseToken: baseToken
        )
        let fm = FileManager.default
        let checkPartReady: (Bool?, URL) -> Bool = { flag, url in
            guard flag == true, fm.fileExists(atPath: url.path) else { return false }
            return Self.validateDownloadedRawFile(url, expectedBytes: -1) == nil
        }
        ctx.primaryDone = checkPartReady(record.primaryDone, ctx.primaryTemp)
        if let sUrl = record.secondaryUrl, !sUrl.isEmpty, sDest != nil {
            ctx.needSecondary = true
            ctx.secondaryTemp = odirs.tmp.appendingPathComponent(sPartName)
            ctx.secondaryDone = checkPartReady(record.secondaryDone, ctx.secondaryTemp!)
        }
        if let aUrl = record.audioUrl, !aUrl.isEmpty {
            ctx.needAudio = true
            ctx.audioTemp = odirs.tmp.appendingPathComponent(aPartName)
            ctx.audioDone = checkPartReady(record.audioDone, ctx.audioTemp!)
        }
        return ctx
    }

    private func partURL(for ctx: OfflineJobContext, role: String) -> URL? {
        if role == "secondary" { return ctx.secondaryTemp }
        if role == "audio" { return ctx.audioTemp }
        return ctx.primaryTemp
    }

    private func setRoleBytes(ctx: OfflineJobContext, role: String, received: Int64, expected: Int64? = nil) {
        if role == "primary" {
            ctx.primaryBytes = received
            if let expected = expected { ctx.primaryTotal = max(0, expected) }
        } else if role == "secondary" {
            ctx.secondaryBytes = received
            if let expected = expected { ctx.secondaryTotal = max(0, expected) }
        } else {
            ctx.audioBytes = received
            if let expected = expected { ctx.audioTotal = max(0, expected) }
        }
    }

    private func setRoleDone(ctx: OfflineJobContext, role: String, done: Bool) {
        if role == "primary" { ctx.primaryDone = done }
        else if role == "secondary" { ctx.secondaryDone = done }
        else if role == "audio" { ctx.audioDone = done }
    }

    private func enqueueTaskLocked(ctx: OfflineJobContext, role: String, urlStr: String?) -> URLSessionDataTask? {
        guard let s = urlStr,
              let u = URL(string: s),
              Self.isAllowedNuaaURL(u),
              let part = partURL(for: ctx, role: role) else {
            return nil
        }
        let existingOffset = Self.validPartialBytes(at: part)
        setRoleBytes(ctx: ctx, role: role, received: existingOffset)
        let req = makeDownloadRequest(u, rangeStart: existingOffset)
        let task = downloadSession.dataTask(with: req)
        activeTasks[task.taskIdentifier] = OfflineJob(courId: ctx.courId, role: role, generation: ctx.generation)
        taskMap[task.taskIdentifier] = task
        taskStates[task.taskIdentifier] = StreamTaskState(
            courId: ctx.courId,
            role: role,
            generation: ctx.generation,
            partURL: part,
            existingOffset: existingOffset
        )
        return task
    }

    func startOfflineDownload(payload: [String: Any], expectedUserId: String? = nil, expectedSessionId: String? = nil) -> StorageApiResult {
        guard let courId = payload["courId"] as? String, !courId.isEmpty else {
            return StorageApiResult(ok: false, statusCode: 400, errorCode: "invalid_payload", errorMessage: "缺少课次 ID", body: [:])
        }
        let expUid = expectedUserId ?? (payload["accountUserId"] as? String)
        let primaryUrlStr = (payload["primaryUrl"] as? String) ?? (payload["rawUrl"] as? String) ?? ""
        guard let primaryURL = URL(string: primaryUrlStr), Self.isAllowedNuaaURL(primaryURL) else {
            return StorageApiResult(ok: false, statusCode: 400, errorCode: "invalid_url", errorMessage: "无效或不受支持的视频地址", body: [:])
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

        let courseName = (payload["courseName"] as? String) ?? "课程回放"
        let lectureTitle = (payload["lectureTitle"] as? String) ?? ""
        let baseToken = Self.sanitizeToken(courId)
        let fileName = Self.offlineVideoFileName(courseName: courseName, lectureTitle: lectureTitle, courId: courId, viewMode: viewMode, qualityLabel: qualityLabel)

        var secondaryFileName: String?
        var secondaryLocalUrl: String?
        var secondaryURL: URL?
        if viewMode == "dual",
           let secStr = payload["secondaryUrl"] as? String,
           let sURL = URL(string: secStr),
           Self.isAllowedNuaaURL(sURL) {
            let sName = Self.offlineVideoFileName(courseName: courseName, lectureTitle: lectureTitle, courId: courId, viewMode: viewMode, qualityLabel: qualityLabel, teacherStream: true)
            secondaryFileName = sName
            secondaryLocalUrl = "/local/offline-video/\(sName)"
            secondaryURL = sURL
        }

        var audioURL: URL?
        if viewMode == "ppt",
           let aStr = payload["teacherAudioUrl"] as? String,
           let aURL = URL(string: aStr),
           aURL.absoluteString != primaryURL.absoluteString,
           Self.isAllowedNuaaURL(aURL) {
            audioURL = aURL
        }

        var toCancel: [(task: URLSessionDataTask, state: StreamTaskState?)] = []
        var toStart: [URLSessionDataTask] = []

        ioLock.lock()
        if let errRes = checkAccountLock(expUid, expectedSessionId, actionLabel: "开始下载") {
            ioLock.unlock()
            return errRes
        }
        let uid = activeUserId!
        ensureUserDirectories(for: uid)
        let odirs = offlineDirs(for: uid)

        invalidateResumeWritesLocked(userId: uid, courId: courId)
        // Cancel any previous in-flight tasks for this courId
        let oldIds = activeTasks.compactMap { id, job in job.courId == courId ? id : nil }
        for id in oldIds {
            activeTasks.removeValue(forKey: id)
            let state = taskStates.removeValue(forKey: id)
            if let oldTask = taskMap.removeValue(forKey: id) {
                toCancel.append((oldTask, state))
            } else {
                state?.closeFile()
            }
        }
        if let oldCtx = jobContexts.removeValue(forKey: courId) {
            oldCtx.isCancelled = true
        }
        resumeDataMap.removeValue(forKey: courId)

        jobGenerationCounter += 1
        let gen = jobGenerationCounter

        let pPartName = "\(baseToken)_primary.part"
        let sPartName = secondaryURL != nil ? "\(baseToken)_secondary.part" : nil
        let aPartName = audioURL != nil ? "\(baseToken)_audio.part" : nil

        // Clean stale temp/resume files for a fresh download (do NOT touch existing final videos!)
        let fm = FileManager.default
        try? fm.removeItem(at: odirs.tmp.appendingPathComponent(pPartName))
        if let sp = sPartName { try? fm.removeItem(at: odirs.tmp.appendingPathComponent(sp)) }
        if let ap = aPartName { try? fm.removeItem(at: odirs.tmp.appendingPathComponent(ap)) }
        try? fm.removeItem(at: odirs.tmp.appendingPathComponent("\(baseToken)_primary.resume"))
        try? fm.removeItem(at: odirs.tmp.appendingPathComponent("\(baseToken)_secondary.resume"))
        try? fm.removeItem(at: odirs.tmp.appendingPathComponent("\(baseToken)_audio.resume"))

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
            createdAt: Date().timeIntervalSince1970 * 1000,
            courBeginTime: payload["courBeginTime"] as? String,
            durationSec: (payload["durationSec"] as? Double),
            primaryRole: (viewMode == "teacher") ? "teacher" : "ppt",
            secondaryRole: (secondaryURL != nil) ? "teacher" : nil,
            primaryHasAudio: nil,
            secondaryHasAudio: nil,
            primaryUrl: primaryURL.absoluteString,
            secondaryUrl: secondaryURL?.absoluteString,
            audioUrl: audioURL?.absoluteString,
            primaryPartName: pPartName,
            secondaryPartName: sPartName,
            audioPartName: aPartName,
            primaryDone: false,
            secondaryDone: false,
            audioDone: false,
            storageDir: odirs.videos.path
        )

        guard let ctx = buildJobContext(from: record, userId: uid, generation: gen) else {
            ioLock.unlock()
            return StorageApiResult(ok: false, statusCode: 500, errorCode: "context_failed", errorMessage: "创建下载任务失败", body: [:])
        }

        offlineRecords[courId] = record
        jobContexts[courId] = ctx

        let isPrimaryHls = primaryURL.path.lowercased().hasSuffix(".m3u8")
        if !isPrimaryHls {
            if let t = enqueueTaskLocked(ctx: ctx, role: "primary", urlStr: ctx.primaryUrlStr) {
                toStart.append(t)
            }
            if ctx.needSecondary, let sUrl = ctx.secondaryUrlStr, !sUrl.lowercased().contains(".m3u8") {
                if let t = enqueueTaskLocked(ctx: ctx, role: "secondary", urlStr: sUrl) {
                    toStart.append(t)
                }
            }
            if ctx.needAudio, let aUrl = ctx.audioUrlStr, !aUrl.lowercased().contains(".m3u8") {
                if let t = enqueueTaskLocked(ctx: ctx, role: "audio", urlStr: aUrl) {
                    toStart.append(t)
                }
            }
        }
        saveOfflineIndexLocked(for: uid)
        ioLock.unlock()

        for item in toCancel {
            item.task.cancel()
            item.state?.closeFile()
        }
        if isPrimaryHls {
            processQueue.async { [weak self] in
                self?.runHlsDownloadAndFinalize(ctx)
            }
        } else {
            for t in toStart { t.resume() }
        }

        appendDiagnosticLog(level: "INFO", category: "offline-download", message: "started courId=\(courId) quality=\(quality) view=\(viewMode) streams=\(toStart.count)")

        let recObj = (try? JSONSerialization.jsonObject(with: JSONEncoder().encode(record))) ?? [:]
        return StorageApiResult(ok: true, statusCode: 200, errorCode: nil, errorMessage: nil, body: ["record": recObj])
    }

    func pauseOffline(courId: String, expectedUserId: String? = nil, expectedSessionId: String? = nil) -> StorageApiResult {
        var tasksToCancel: [(task: URLSessionDataTask, state: StreamTaskState?)] = []
        var updatedRecord: OfflineRecordModel?

        ioLock.lock()
        if let errRes = checkAccountLock(expectedUserId, expectedSessionId, actionLabel: "暂停下载") {
            ioLock.unlock()
            return errRes
        }
        let uid = activeUserId!
        guard var rec = offlineRecords[courId], rec.status == "downloading" else {
            ioLock.unlock()
            return StorageApiResult(ok: false, statusCode: 404, errorCode: "not_downloading", errorMessage: "该任务当前未在下载中", body: [:])
        }
        let ctx = jobContexts[courId]
        ctx?.isPaused = true
        rec.status = "paused"
        rec.stage = "已暂停"
        rec.speedBytesPerSec = 0
        offlineRecords[courId] = rec
        updatedRecord = rec

        let matchingIds = activeTasks.compactMap { id, job in job.courId == courId ? id : nil }
        for id in matchingIds {
            activeTasks.removeValue(forKey: id)
            let state = taskStates.removeValue(forKey: id)
            if let task = taskMap.removeValue(forKey: id) {
                tasksToCancel.append((task, state))
            } else {
                state?.closeFile()
            }
        }
        saveOfflineIndexLocked(for: uid)
        ioLock.unlock()

        for item in tasksToCancel {
            item.task.cancel()
            item.state?.closeFile()
        }
        let recObj = updatedRecord.flatMap { try? JSONSerialization.jsonObject(with: JSONEncoder().encode($0)) } ?? [:]
        return StorageApiResult(ok: true, statusCode: 200, errorCode: nil, errorMessage: nil, body: ["record": recObj])
    }

    private func resumeOrRetry(
        courId: String,
        allowedStatuses: Set<String>,
        primaryUrl: String?,
        secondaryUrl: String?,
        audioUrl: String?,
        expectedUserId: String?,
        expectedSessionId: String?,
        actionLabel: String
    ) -> StorageApiResult {
        var tasksToStart: [URLSessionDataTask] = []
        var updatedRecord: OfflineRecordModel?
        var runHls = false
        var shouldFinalizeNow = false
        var activeCtx: OfflineJobContext?

        ioLock.lock()
        if let errRes = checkAccountLock(expectedUserId, expectedSessionId, actionLabel: actionLabel) {
            ioLock.unlock()
            return errRes
        }
        let uid = activeUserId!
        guard var rec = offlineRecords[courId], allowedStatuses.contains(rec.status) else {
            ioLock.unlock()
            if allowedStatuses == ["paused"] {
                return StorageApiResult(ok: false, statusCode: 404, errorCode: "not_paused", errorMessage: "没有可恢复的暂停任务", body: [:])
            }
            return StorageApiResult(ok: false, statusCode: 404, errorCode: "not_found", errorMessage: "未找到可重试的离线任务", body: [:])
        }

        // Apply optional refreshed signed URLs when valid
        let applyOverride: (String?, String?) -> String? = { overrideStr, existing in
            if let s = overrideStr?.trimmingCharacters(in: .whitespacesAndNewlines),
               !s.isEmpty,
               let u = URL(string: s),
               Self.isAllowedNuaaURL(u) {
                return u.absoluteString
            }
            return existing
        }
        let cleanCorruptParts = (rec.stage == "缓存异常")
        if cleanCorruptParts {
            let odirs = offlineDirs(for: uid)
            let tok = Self.sanitizeToken(courId)
            for name in [
                rec.primaryPartName ?? "\(tok)_primary.part",
                rec.secondaryPartName ?? "\(tok)_secondary.part",
                rec.audioPartName ?? "\(tok)_audio.part",
            ] {
                try? FileManager.default.removeItem(at: odirs.tmp.appendingPathComponent(name))
            }
            rec.primaryDone = false
            rec.secondaryDone = false
            rec.audioDone = false
            rec.receivedBytes = 0
            rec.progress = 0
            jobContexts.removeValue(forKey: courId)
        }
        rec.primaryUrl = applyOverride(primaryUrl, rec.primaryUrl)
        rec.secondaryUrl = applyOverride(secondaryUrl, rec.secondaryUrl)
        rec.audioUrl = applyOverride(audioUrl, rec.audioUrl)

        invalidateResumeWritesLocked(userId: uid, courId: courId)
        resumeDataMap.removeValue(forKey: courId)
        jobGenerationCounter += 1
        let gen = jobGenerationCounter
        let ctx: OfflineJobContext
        if let existing = jobContexts[courId], !existing.isCancelled, !cleanCorruptParts {
            ctx = OfflineJobContext(
                courId: existing.courId,
                ownerUserId: uid,
                generation: gen,
                viewMode: existing.viewMode,
                quality: existing.quality,
                primaryUrlStr: rec.primaryUrl ?? existing.primaryUrlStr,
                secondaryUrlStr: rec.secondaryUrl ?? existing.secondaryUrlStr,
                audioUrlStr: rec.audioUrl ?? existing.audioUrlStr,
                primaryTemp: existing.primaryTemp,
                primaryDest: existing.primaryDest,
                secondaryDest: existing.secondaryDest,
                offlineTmpDir: existing.offlineTmpDir,
                baseToken: Self.sanitizeToken(courId)
            )
            ctx.needSecondary = existing.needSecondary
            ctx.secondaryTemp = existing.secondaryTemp
            ctx.needAudio = existing.needAudio
            ctx.audioTemp = existing.audioTemp
            let fm = FileManager.default
            ctx.primaryDone = existing.primaryDone && fm.fileExists(atPath: existing.primaryTemp.path) && Self.validateDownloadedRawFile(existing.primaryTemp, expectedBytes: -1) == nil
            ctx.secondaryDone = existing.secondaryDone && (existing.secondaryTemp.map { fm.fileExists(atPath: $0.path) && Self.validateDownloadedRawFile($0, expectedBytes: -1) == nil } ?? false)
            ctx.audioDone = existing.audioDone && (existing.audioTemp.map { fm.fileExists(atPath: $0.path) && Self.validateDownloadedRawFile($0, expectedBytes: -1) == nil } ?? false)
            ctx.primaryBytes = existing.primaryBytes
            ctx.secondaryBytes = existing.secondaryBytes
            ctx.audioBytes = existing.audioBytes
            ctx.primaryTotal = existing.primaryTotal
            ctx.secondaryTotal = existing.secondaryTotal
            ctx.audioTotal = existing.audioTotal
        } else if let rebuilt = buildJobContext(from: rec, userId: uid, generation: gen) {
            ctx = rebuilt
        } else {
            rec.status = "error"
            rec.stage = "需重新下载"
            rec.error = "缺少续传地址，请重新下载"
            offlineRecords[courId] = rec
            saveOfflineIndexLocked(for: uid)
            ioLock.unlock()
            return StorageApiResult(ok: false, statusCode: 409, errorCode: "cannot_resume", errorMessage: "缺少续传地址，请重新下载", body: [:])
        }

        ctx.isPaused = false
        ctx.lastSpeedSampleTime = CFAbsoluteTimeGetCurrent()
        ctx.lastSpeedSampleBytes = ctx.totalReceived
        ctx.smoothedSpeed = 0
        jobContexts[courId] = ctx

        if ctx.allDownloadsFinished {
            shouldFinalizeNow = true
            activeCtx = ctx
            rec.status = "downloading"
            rec.stage = "校验封装中"
            rec.speedBytesPerSec = 0
            rec.error = nil
            offlineRecords[courId] = rec
            updatedRecord = rec
        } else if ctx.primaryUrlStr.lowercased().contains(".m3u8") {
            runHls = true
            activeCtx = ctx
            rec.status = "downloading"
            rec.stage = "下载中"
            rec.speedBytesPerSec = 0
            rec.error = nil
            offlineRecords[courId] = rec
            updatedRecord = rec
        } else {
            var missingEnqueue = false
            if ctx.needPrimary && !ctx.primaryDone {
                if let t = enqueueTaskLocked(ctx: ctx, role: "primary", urlStr: ctx.primaryUrlStr) {
                    tasksToStart.append(t)
                } else {
                    missingEnqueue = true
                }
            }
            if !missingEnqueue && ctx.needSecondary && !ctx.secondaryDone {
                if let t = enqueueTaskLocked(ctx: ctx, role: "secondary", urlStr: ctx.secondaryUrlStr) {
                    tasksToStart.append(t)
                } else {
                    missingEnqueue = true
                }
            }
            if !missingEnqueue && ctx.needAudio && !ctx.audioDone {
                if let t = enqueueTaskLocked(ctx: ctx, role: "audio", urlStr: ctx.audioUrlStr) {
                    tasksToStart.append(t)
                } else {
                    missingEnqueue = true
                }
            }
            if missingEnqueue || tasksToStart.isEmpty {
                for t in tasksToStart {
                    activeTasks.removeValue(forKey: t.taskIdentifier)
                    taskMap.removeValue(forKey: t.taskIdentifier)
                    taskStates.removeValue(forKey: t.taskIdentifier)?.closeFile()
                    t.cancel()
                }
                jobContexts.removeValue(forKey: courId)
                rec.status = "error"
                rec.stage = "需重新下载"
                rec.error = "无法恢复下载任务（地址无效或缺失），请重新下载"
                rec.speedBytesPerSec = 0
                offlineRecords[courId] = rec
                saveOfflineIndexLocked(for: uid)
                ioLock.unlock()
                return StorageApiResult(ok: false, statusCode: 409, errorCode: "cannot_resume", errorMessage: rec.error, body: [:])
            }
            rec.receivedBytes = max(rec.receivedBytes, ctx.totalReceived)
            rec.status = "downloading"
            rec.stage = "下载中"
            rec.speedBytesPerSec = 0
            rec.error = nil
            offlineRecords[courId] = rec
            updatedRecord = rec
        }
        saveOfflineIndexLocked(for: uid)
        ioLock.unlock()

        if shouldFinalizeNow, let finCtx = activeCtx {
            processQueue.async { [weak self] in
                self?.finalizeOfflineJob(finCtx)
            }
        } else if runHls, let hlsCtx = activeCtx {
            processQueue.async { [weak self] in
                self?.runHlsDownloadAndFinalize(hlsCtx)
            }
        } else {
            for t in tasksToStart { t.resume() }
        }
        let recObj = updatedRecord.flatMap { try? JSONSerialization.jsonObject(with: JSONEncoder().encode($0)) } ?? [:]
        return StorageApiResult(ok: true, statusCode: 200, errorCode: nil, errorMessage: nil, body: ["record": recObj])
    }

    func resumeOffline(
        courId: String,
        primaryUrl: String? = nil,
        secondaryUrl: String? = nil,
        audioUrl: String? = nil,
        expectedUserId: String? = nil,
        expectedSessionId: String? = nil
    ) -> StorageApiResult {
        return resumeOrRetry(
            courId: courId,
            allowedStatuses: ["paused"],
            primaryUrl: primaryUrl,
            secondaryUrl: secondaryUrl,
            audioUrl: audioUrl,
            expectedUserId: expectedUserId,
            expectedSessionId: expectedSessionId,
            actionLabel: "恢复下载"
        )
    }

    func retryOffline(
        courId: String,
        primaryUrl: String? = nil,
        secondaryUrl: String? = nil,
        audioUrl: String? = nil,
        expectedUserId: String? = nil,
        expectedSessionId: String? = nil
    ) -> StorageApiResult {
        ioLock.lock()
        if let errRes = checkAccountLock(expectedUserId, expectedSessionId, actionLabel: "重试下载") {
            ioLock.unlock()
            return errRes
        }
        let uid = activeUserId!
        guard let rec = offlineRecords[courId] else {
            ioLock.unlock()
            return StorageApiResult(ok: false, statusCode: 404, errorCode: "not_found", errorMessage: "未找到该离线任务", body: [:])
        }
        let status = rec.status
        let effPrimary = (primaryUrl?.isEmpty == false ? primaryUrl : nil) ?? rec.primaryUrl
        guard let pUrl = effPrimary, !pUrl.isEmpty else {
            ioLock.unlock()
            return StorageApiResult(ok: false, statusCode: 409, errorCode: "missing_url", errorMessage: "缺少原始下载地址，请从课程页面重新下载", body: [:])
        }
        var payload: [String: Any] = [
            "courId": rec.courId,
            "teclId": rec.teclId,
            "courseName": rec.courseName,
            "lectureTitle": rec.lectureTitle,
            "teacherName": rec.teacherName,
            "primaryUrl": pUrl,
            "viewMode": rec.viewMode ?? "ppt",
            "quality": rec.quality ?? "original",
        ]
        if let s = (secondaryUrl?.isEmpty == false ? secondaryUrl : nil) ?? rec.secondaryUrl, !s.isEmpty {
            payload["secondaryUrl"] = s
        }
        if let a = (audioUrl?.isEmpty == false ? audioUrl : nil) ?? rec.audioUrl, !a.isEmpty {
            payload["teacherAudioUrl"] = a
        }
        if let b = rec.courBeginTime, !b.isEmpty { payload["courBeginTime"] = b }
        if let d = rec.durationSec { payload["durationSec"] = d }
        ioLock.unlock()

        if status == "error" || status == "paused" {
            return resumeOrRetry(
                courId: courId,
                allowedStatuses: ["error", "paused"],
                primaryUrl: primaryUrl,
                secondaryUrl: secondaryUrl,
                audioUrl: audioUrl,
                expectedUserId: uid,
                expectedSessionId: expectedSessionId,
                actionLabel: "重试下载"
            )
        }
        return startOfflineDownload(payload: payload, expectedUserId: uid, expectedSessionId: expectedSessionId)
    }

    func deleteOffline(courId: String, expectedUserId: String? = nil, expectedSessionId: String? = nil) -> StorageApiResult {
        var toCancel: [(task: URLSessionDataTask, state: StreamTaskState?)] = []
        var tempFiles: [URL] = []

        ioLock.lock()
        if let errRes = checkAccountLock(expectedUserId, expectedSessionId, actionLabel: "删除缓存") {
            ioLock.unlock()
            return errRes
        }
        let uid = activeUserId!
        let odirs = offlineDirs(for: uid)
        let baseToken = Self.sanitizeToken(courId)
        invalidateResumeWritesLocked(userId: uid, courId: courId)
        let matchingIds = activeTasks.compactMap { id, job in job.courId == courId ? id : nil }
        for id in matchingIds {
            activeTasks.removeValue(forKey: id)
            let state = taskStates.removeValue(forKey: id)
            if let task = taskMap.removeValue(forKey: id) {
                toCancel.append((task, state))
            } else {
                state?.closeFile()
            }
        }
        resumeDataMap.removeValue(forKey: courId)
        if let ctx = jobContexts.removeValue(forKey: courId) {
            ctx.isCancelled = true
            tempFiles.append(ctx.primaryTemp)
            if let st = ctx.secondaryTemp { tempFiles.append(st) }
            if let at = ctx.audioTemp { tempFiles.append(at) }
            tempFiles.append(ctx.primaryResumeURL)
            tempFiles.append(ctx.secondaryResumeURL)
            tempFiles.append(ctx.audioResumeURL)
            tempFiles.append(ctx.primaryStaging)
            if let ss = ctx.secondaryStaging { tempFiles.append(ss) }
        }
        // After restart there may be no in-memory context for a paused job.
        for role in ["primary", "secondary", "audio"] {
            tempFiles.append(odirs.tmp.appendingPathComponent("\(baseToken)_\(role).part"))
            tempFiles.append(odirs.tmp.appendingPathComponent("\(baseToken)_\(role).resume"))
        }
        tempFiles.append(odirs.tmp.appendingPathComponent("\(baseToken)_primary.staging.mp4"))
        tempFiles.append(odirs.tmp.appendingPathComponent("\(baseToken)_secondary.staging.mp4"))
        if let rec = offlineRecords.removeValue(forKey: courId) {
            if let pPart = rec.primaryPartName, !pPart.isEmpty {
                tempFiles.append(odirs.tmp.appendingPathComponent(URL(fileURLWithPath: pPart).lastPathComponent))
            }
            if let sPart = rec.secondaryPartName, !sPart.isEmpty {
                tempFiles.append(odirs.tmp.appendingPathComponent(URL(fileURLWithPath: sPart).lastPathComponent))
            }
            if let aPart = rec.audioPartName, !aPart.isEmpty {
                tempFiles.append(odirs.tmp.appendingPathComponent(URL(fileURLWithPath: aPart).lastPathComponent))
            }
            let primaryName = URL(fileURLWithPath: rec.fileName).lastPathComponent
            let defDirs = defaultOfflineDirs(for: uid)
            var delDirs: [URL] = [odirs.videos, defDirs.videos, defDirs.root]
            if let sd = rec.storageDir, !sd.isEmpty {
                delDirs.insert(URL(fileURLWithPath: sd, isDirectory: true), at: 0)
            }
            for d in delDirs {
                try? FileManager.default.removeItem(at: d.appendingPathComponent(primaryName))
                if let sec = rec.secondaryFileName {
                    let secName = URL(fileURLWithPath: sec).lastPathComponent
                    try? FileManager.default.removeItem(at: d.appendingPathComponent(secName))
                }
            }
            saveOfflineIndexLocked(for: uid)
        }
        for u in Set(tempFiles) { try? FileManager.default.removeItem(at: u) }
        ioLock.unlock()

        for item in toCancel {
            item.task.cancel()
            item.state?.closeFile()
        }
        return StorageApiResult(ok: true, statusCode: 200, errorCode: nil, errorMessage: nil, body: ["ok": true])
    }

    func offlineVideoURL(fileName: String, expectedUserId: String, expectedSessionId: String) -> (url: URL?, error: StorageApiResult?) {
        ioLock.lock()
        defer { ioLock.unlock() }
        if let err = checkAccountLock(expectedUserId, expectedSessionId, actionLabel: "读取离线视频") {
            return (nil, err)
        }
        guard let uid = activeUserId else { return (nil, nil) }
        let safe = URL(fileURLWithPath: fileName).lastPathComponent
        guard !safe.isEmpty, safe.hasSuffix(".mp4") else { return (nil, nil) }
        for dir in candidateOfflineVideoDirsLocked(for: uid, fileName: safe) {
            let url = dir.appendingPathComponent(safe)
            if FileManager.default.fileExists(atPath: url.path) {
                return (url, nil)
            }
        }
        return (nil, nil)
    }

    // Helper: validate HTTP response metadata (status + Content-Type + auth redirect)
    static func validateDownloadHTTPResponse(_ response: URLResponse?) -> String? {
        guard let http = response as? HTTPURLResponse else {
            return "未收到有效的 HTTP 响应"
        }
        if http.statusCode == 401 || http.statusCode == 403 {
            return "登录已失效或无权限访问，请重新登录后重试"
        }
        if let finalUrl = http.url?.absoluteString.lowercased(),
           (finalUrl.contains("authserver") || finalUrl.contains("/login")) {
            return "登录已失效，服务器跳转到登录页面"
        }
        if http.statusCode != 200 && http.statusCode != 206 {
            return "下载失败：服务器返回 HTTP \(http.statusCode)"
        }
        let ct = (http.value(forHTTPHeaderField: "Content-Type") ?? "").lowercased()
        if ct.contains("text/html") || ct.contains("application/json") || ct.contains("text/plain") || ct.contains("application/xml") || ct.contains("text/xml") {
            return "下载内容不是有效视频（Content-Type: \(ct)），可能登录已失效或地址异常"
        }
        return nil
    }

    // Helper: validate downloaded raw file before muxing/transcoding
    static func validateDownloadedRawFile(_ url: URL, expectedBytes: Int64) -> String? {
        let fm = FileManager.default
        guard let attrs = try? fm.attributesOfItem(atPath: url.path),
              let size = attrs[.size] as? Int64 else {
            return "下载文件不存在或无法读取"
        }
        if size < 1024 {
            return "下载文件过小（\(size) 字节），不是有效视频"
        }
        if expectedBytes > 0 && size != expectedBytes {
            return "文件下载不完整（已收到 \(size)/\(expectedBytes) 字节）"
        }
        if let handle = try? FileHandle(forReadingFrom: url) {
            let head = (try? handle.read(upToCount: 512)) ?? Data()
            try? handle.close()
            if StoragePathHelper.isTextOrHtmlHeader(head) {
                return "下载内容为网页或错误文本，而非有效视频"
            }
        }
        return nil
    }

    // AVFoundation may not infer the container from the intermediate .part extension.
    // Keep the track, duration and frame checks for the actual bytes.
    private func mediaAsset(_ url: URL) -> AVURLAsset {
        if #available(macOS 14.0, *), url.pathExtension.lowercased() == "part" {
            return AVURLAsset(url: url, options: [AVURLAssetOverrideMIMETypeKey: "video/mp4"])
        }
        return AVURLAsset(url: url)
    }

    #if STORAGE_TESTS
    var testReadVideoFrame: ((AVAsset, AVAssetTrack) -> Bool)?
    #endif

    private func frameReadFailure(_ asset: AVAsset, _ videoTrack: AVAssetTrack) -> VideoValidationResult? {
        #if STORAGE_TESTS
        if let read = testReadVideoFrame {
            return read(asset, videoTrack) ? nil : VideoValidationResult(valid: false, durationSec: 0, resolution: "", label: "", hasAudio: false, error: "未能读取到有效视频帧")
        }
        #endif
        // Actually read at least 1 video sample to confirm the file is readable/decodable
        do {
            let reader = try AVAssetReader(asset: asset)
            let out = AVAssetReaderTrackOutput(track: videoTrack, outputSettings: [
                kCVPixelBufferPixelFormatTypeKey as String: Int(kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange)
            ])
            guard reader.canAdd(out) else {
                return VideoValidationResult(valid: false, durationSec: 0, resolution: "", label: "", hasAudio: false, error: "无法创建视频轨道读取器")
            }
            reader.add(out)
            guard reader.startReading() else {
                return VideoValidationResult(valid: false, durationSec: 0, resolution: "", label: "", hasAudio: false, error: "视频文件损坏，无法开始读取")
            }
            let sample = out.copyNextSampleBuffer()
            reader.cancelReading()
            if sample == nil {
                return VideoValidationResult(valid: false, durationSec: 0, resolution: "", label: "", hasAudio: false, error: "未能读取到有效视频帧")
            }
        } catch {
            return VideoValidationResult(valid: false, durationSec: 0, resolution: "", label: "", hasAudio: false, error: "视频校验失败：\(error.localizedDescription)")
        }
        return nil
    }

    // Helper: verify final MP4 actually contains a readable video track (+ duration, res, hasAudio)
    func validatePlayableVideoFile(_ fileURL: URL) -> VideoValidationResult {
        let fm = FileManager.default
        guard let attrs = try? fm.attributesOfItem(atPath: fileURL.path),
              let fileSize = attrs[.size] as? Int64, fileSize >= 4096 else {
            return VideoValidationResult(valid: false, durationSec: 0, resolution: "", label: "", hasAudio: false, error: "视频文件为空或过小，无法播放")
        }
        if let handle = try? FileHandle(forReadingFrom: fileURL) {
            let head = (try? handle.read(upToCount: 512)) ?? Data()
            try? handle.close()
            if StoragePathHelper.isTextOrHtmlHeader(head) {
                return VideoValidationResult(valid: false, durationSec: 0, resolution: "", label: "", hasAudio: false, error: "文件内容为网页或错误响应，不是有效视频")
            }
        }

        let asset = mediaAsset(fileURL)
        guard let videoTrack = asset.tracks(withMediaType: .video).first else {
            return VideoValidationResult(valid: false, durationSec: 0, resolution: "", label: "", hasAudio: false, error: "视频文件中未检测到有效视频轨道")
        }
        let durationSec = CMTimeGetSeconds(asset.duration)
        if !durationSec.isFinite || durationSec <= 0.5 {
            return VideoValidationResult(valid: false, durationSec: 0, resolution: "", label: "", hasAudio: false, error: "视频时长异常（\(String(format: "%.2f", durationSec))s）")
        }
        let transformed = videoTrack.naturalSize.applying(videoTrack.preferredTransform)
        let w = Int(abs(transformed.width).rounded())
        let h = Int(abs(transformed.height).rounded())
        if w <= 0 || h <= 0 {
            return VideoValidationResult(valid: false, durationSec: 0, resolution: "", label: "", hasAudio: false, error: "视频分辨率元数据异常")
        }
        if let failure = frameReadFailure(asset, videoTrack) { return failure }

        let hasAudio = !asset.tracks(withMediaType: .audio).isEmpty
        let shortSide = min(w, h)
        let label = shortSide >= 1000 ? "1080P" : shortSide >= 700 ? "720P" : shortSide >= 500 ? "540P" : "\(shortSide)P"
        return VideoValidationResult(valid: true, durationSec: durationSec, resolution: "\(w)×\(h)", label: label, hasAudio: hasAudio, error: nil)
    }

    // URLSessionDataDelegate (True HTTP Range .part streaming for breakpoint resume)
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        guard let redirectURL = request.url else {
            completionHandler(nil)
            return
        }
        let lower = redirectURL.absoluteString.lowercased()
        if lower.contains("authserver") || lower.contains("/login") || !Self.isAllowedNuaaURL(redirectURL) {
            completionHandler(nil)
            return
        }
        var mutable = request
        mutable.setValue("https://ft.nuaa.edu.cn/", forHTTPHeaderField: "Referer")
        if let origRange = task.originalRequest?.value(forHTTPHeaderField: "Range") {
            mutable.setValue(origRange, forHTTPHeaderField: "Range")
        }
        if let cookie = CookieStore.shared.header(for: redirectURL) {
            mutable.setValue(cookie, forHTTPHeaderField: "Cookie")
        }
        completionHandler(mutable)
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse, completionHandler: @escaping (URLSession.ResponseDisposition) -> Void) {
        ioLock.lock()
        guard let job = activeTasks[dataTask.taskIdentifier],
              let state = taskStates[dataTask.taskIdentifier],
              let ctx = jobContexts[job.courId],
              ctx.generation == job.generation,
              isCurrentJobLocked(ctx),
              var rec = offlineRecords[job.courId] else {
            ioLock.unlock()
            completionHandler(.cancel)
            return
        }
        guard let http = response as? HTTPURLResponse else {
            ioLock.unlock()
            completionHandler(.cancel)
            failJob(ctx, message: "未收到有效的 HTTP 响应")
            return
        }
        if http.statusCode == 416 {
            let contentRange = http.value(forHTTPHeaderField: "Content-Range")
            if Self.is416Satisfied(contentRange: contentRange, existingBytes: state.existingOffset),
               Self.validateDownloadedRawFile(state.partURL, expectedBytes: -1) == nil {
                state.alreadyCompleteFrom416 = true
                setRoleBytes(ctx: ctx, role: job.role, received: state.existingOffset, expected: state.existingOffset)
                setRoleDone(ctx: ctx, role: job.role, done: true)
                rec.receivedBytes = ctx.totalReceived
                rec.totalBytes = max(rec.totalBytes, ctx.totalExpected)
                rec.primaryDone = ctx.primaryDone
                rec.secondaryDone = ctx.secondaryDone
                rec.audioDone = ctx.audioDone
                offlineRecords[job.courId] = rec
                saveOfflineIndexLocked(for: ctx.ownerUserId)
                let ready = ctx.allDownloadsFinished
                ioLock.unlock()
                completionHandler(.cancel)
                if ready {
                    processQueue.async { [weak self] in
                        self?.finalizeOfflineJob(ctx)
                    }
                }
                return
            }
            try? FileManager.default.removeItem(at: state.partURL)
            ioLock.unlock()
            completionHandler(.cancel)
            failJob(ctx, message: "现有临时缓存无效，请重试")
            return
        }
        if let httpErr = Self.validateDownloadHTTPResponse(response) {
            ctx.hadInvalidResponseError = httpErr
            ioLock.unlock()
            completionHandler(.cancel)
            failJob(ctx, message: httpErr)
            return
        }

        let fm = FileManager.default
        if http.statusCode == 206 {
            let contentRange = http.value(forHTTPHeaderField: "Content-Range")
            let contentLen = max(0, http.expectedContentLength)
            guard state.existingOffset > 0,
                  let totalLen = Self.parseContentRange(contentRange, expectedStart: state.existingOffset, contentLength: contentLen) else {
                ioLock.unlock()
                completionHandler(.cancel)
                failJob(ctx, message: "续传范围与本地缓存不一致，请重试")
                return
            }
            do {
                let actualSize = ((try? fm.attributesOfItem(atPath: state.partURL.path)[.size]) as? Int64) ?? -1
                if actualSize < state.existingOffset {
                    throw NSError(domain: "FeitianOffline", code: 206, userInfo: [NSLocalizedDescriptionKey: "本地断点文件已被外部修改"])
                }
                let fh = try FileHandle(forUpdating: state.partURL)
                if actualSize > state.existingOffset {
                    try fh.truncate(atOffset: UInt64(state.existingOffset))
                }
                try fh.seekToEnd()
                state.fileHandle = fh
                state.writtenBytes = state.existingOffset
                state.expectedTotalBytes = totalLen
                setRoleBytes(ctx: ctx, role: job.role, received: state.existingOffset, expected: totalLen)
                rec.receivedBytes = ctx.totalReceived
                rec.totalBytes = ctx.totalExpected
                rec.stage = "下载中"
                offlineRecords[job.courId] = rec
                ioLock.unlock()
                completionHandler(.allow)
                return
            } catch {
                ioLock.unlock()
                completionHandler(.cancel)
                failJob(ctx, message: "打开续传缓存文件失败：\(error.localizedDescription)")
                return
            }
        }

        // HTTP 200: start fresh from byte 0
        try? fm.createDirectory(at: state.partURL.deletingLastPathComponent(), withIntermediateDirectories: true)
        fm.createFile(atPath: state.partURL.path, contents: nil)
        do {
            let fh = try FileHandle(forWritingTo: state.partURL)
            state.existingOffset = 0
            state.writtenBytes = 0
            state.expectedTotalBytes = max(0, http.expectedContentLength)
            state.fileHandle = fh
            setRoleBytes(ctx: ctx, role: job.role, received: 0, expected: state.expectedTotalBytes)
            rec.receivedBytes = ctx.totalReceived
            rec.totalBytes = ctx.totalExpected
            rec.stage = "下载中"
            offlineRecords[job.courId] = rec
            ioLock.unlock()
            completionHandler(.allow)
        } catch {
            ioLock.unlock()
            completionHandler(.cancel)
            failJob(ctx, message: "创建临时缓存文件失败：\(error.localizedDescription)")
        }
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        ioLock.lock()
        guard let job = activeTasks[dataTask.taskIdentifier],
              let state = taskStates[dataTask.taskIdentifier],
              let ctx = jobContexts[job.courId],
              ctx.generation == job.generation,
              isCurrentJobLocked(ctx),
              var rec = offlineRecords[job.courId],
              let fh = state.fileHandle else {
            ioLock.unlock()
            return
        }
        do {
            try fh.write(contentsOf: data)
        } catch {
            state.closeFile()
            ioLock.unlock()
            dataTask.cancel()
            failJob(ctx, message: "写入缓存文件失败：\(error.localizedDescription)")
            return
        }
        state.writtenBytes += Int64(data.count)
        setRoleBytes(ctx: ctx, role: job.role, received: state.writtenBytes)
        rec.receivedBytes = ctx.totalReceived
        rec.totalBytes = max(rec.totalBytes, ctx.totalExpected)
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
        let scaled = ctx.quality == "original" ? rawProg * 0.90 : rawProg * 0.65
        rec.progress = max(rec.progress, min(0.99, scaled))
        offlineRecords[job.courId] = rec
        if now - state.lastPersistTime >= 2.0 {
            state.lastPersistTime = now
            saveOfflineIndexLocked(for: ctx.ownerUserId)
        }
        ioLock.unlock()
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        ioLock.lock()
        taskMap.removeValue(forKey: task.taskIdentifier)
        let state = taskStates.removeValue(forKey: task.taskIdentifier)
        let job = activeTasks.removeValue(forKey: task.taskIdentifier)
        state?.closeFile()

        guard let job = job,
              let state = state,
              let ctx = jobContexts[job.courId],
              ctx.generation == job.generation else {
            ioLock.unlock()
            return
        }
        if state.alreadyCompleteFrom416 {
            ioLock.unlock()
            return
        }
        if let error = error {
            let isCancelled = (error as NSError).code == NSURLErrorCancelled
            if isCancelled || ctx.isPaused || ctx.isCancelled {
                ioLock.unlock()
                return
            }
            if activeUserId == ctx.ownerUserId, var rec = offlineRecords[ctx.courId] {
                rec.receivedBytes = max(rec.receivedBytes, ctx.totalReceived)
                rec.totalBytes = max(rec.totalBytes, ctx.totalExpected)
                offlineRecords[ctx.courId] = rec
                saveOfflineIndexLocked(for: ctx.ownerUserId)
            }
            ioLock.unlock()
            failJob(ctx, message: error.localizedDescription)
            return
        }
        guard isCurrentJobLocked(ctx) else {
            ioLock.unlock()
            return
        }
        ioLock.unlock()

        if let validationErr = Self.validateDownloadedRawFile(state.partURL, expectedBytes: state.expectedTotalBytes) {
            if let handle = try? FileHandle(forReadingFrom: state.partURL) {
                let head = (try? handle.read(upToCount: 512)) ?? Data()
                try? handle.close()
                if StoragePathHelper.isTextOrHtmlHeader(head) {
                    try? FileManager.default.removeItem(at: state.partURL)
                }
            }
            failJob(ctx, message: validationErr)
            return
        }

        ioLock.lock()
        guard isCurrentJobLocked(ctx) else {
            ioLock.unlock()
            return
        }
        setRoleDone(ctx: ctx, role: job.role, done: true)
        if activeUserId == ctx.ownerUserId, var rec = offlineRecords[ctx.courId] {
            rec.primaryDone = ctx.primaryDone
            rec.secondaryDone = ctx.secondaryDone
            rec.audioDone = ctx.audioDone
            rec.receivedBytes = max(rec.receivedBytes, ctx.totalReceived)
            rec.totalBytes = max(rec.totalBytes, ctx.totalExpected)
            offlineRecords[ctx.courId] = rec
            saveOfflineIndexLocked(for: ctx.ownerUserId)
        }
        let ready = ctx.allDownloadsFinished
        ioLock.unlock()

        if ready {
            processQueue.async { [weak self] in
                self?.finalizeOfflineJob(ctx)
            }
        }
    }

    private func isCurrentJobLocked(_ ctx: OfflineJobContext) -> Bool {
        activeUserId == ctx.ownerUserId && jobContexts[ctx.courId] === ctx &&
            !ctx.isCancelled && !ctx.isPaused && offlineRecords[ctx.courId]?.status == "downloading"
    }

    private func isCurrentJob(_ ctx: OfflineJobContext) -> Bool {
        ioLock.lock()
        defer { ioLock.unlock() }
        return isCurrentJobLocked(ctx)
    }

    private func failJob(_ ctx: OfflineJobContext, message: String) {
        var toCancel: [(task: URLSessionDataTask, state: StreamTaskState?)] = []
        ioLock.lock()
        guard isCurrentJobLocked(ctx), var rec = offlineRecords[ctx.courId] else {
            ioLock.unlock()
            return
        }
        ctx.isCancelled = true
        let matchingIds = activeTasks.compactMap { id, job in job.courId == ctx.courId && job.generation == ctx.generation ? id : nil }
        for id in matchingIds {
            activeTasks.removeValue(forKey: id)
            let state = taskStates.removeValue(forKey: id)
            if let t = taskMap.removeValue(forKey: id) {
                toCancel.append((t, state))
            } else {
                state?.closeFile()
            }
        }
        jobContexts.removeValue(forKey: ctx.courId)
        rec.receivedBytes = max(rec.receivedBytes, ctx.totalReceived)
        rec.totalBytes = max(rec.totalBytes, ctx.totalExpected)
        rec.status = "error"
        rec.error = message
        rec.stage = "失败"
        rec.speedBytesPerSec = 0
        offlineRecords[ctx.courId] = rec
        saveOfflineIndexLocked(for: ctx.ownerUserId)
        ioLock.unlock()
        for item in toCancel {
            item.task.cancel()
            item.state?.closeFile()
        }
        let failedStage = rec.stage ?? "失败"
        appendDiagnosticLog(level: "ERROR", category: "offline-download", message: "failed courId=\(ctx.courId) stage=\(failedStage) reason=\(message)")
    }

    private func updateOfflineStage(ctx: OfflineJobContext, stage: String, progress: Double) {
        ioLock.lock()
        if isCurrentJobLocked(ctx), var rec = offlineRecords[ctx.courId] {
            rec.stage = stage
            rec.speedBytesPerSec = 0
            rec.progress = max(rec.progress, min(0.99, progress))
            offlineRecords[ctx.courId] = rec
        }
        ioLock.unlock()
    }

    private func runHlsDownloadAndFinalize(_ ctx: OfflineJobContext) {
        // Explicit honest handling for HLS playlists (never save raw .m3u8 text as .mp4!)
        failJob(ctx, message: "暂不支持直接离线缓存该 HLS 播放列表（.m3u8），请使用 MP4 回放流")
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

    private func finalizeOfflineJob(_ ctx: OfflineJobContext) {
        let fm = FileManager.default
        guard isCurrentJob(ctx) else { return }
        // The serial processing queue owns staging files. Preserve source parts
        // on failure, pause or account switch so that a later resume can retry.
        let cleanupStaging = {
            try? fm.removeItem(at: ctx.primaryStaging)
            if let ss = ctx.secondaryStaging { try? fm.removeItem(at: ss) }
        }
        defer { cleanupStaging() }

        func stageOriginal(_ src: URL, _ dst: URL) -> Bool {
            guard isCurrentJob(ctx) else { return false }
            try? fm.removeItem(at: dst)
            do {
                try fm.linkItem(at: src, to: dst)
                return true
            } catch {
                do { try fm.copyItem(at: src, to: dst); return true }
                catch { return false }
            }
        }

        let wantsTranscode = targetShortSide(for: ctx.quality) != nil

        // 1. Validate raw primary source before processing
        let rawPrimaryInfo = validatePlayableVideoFile(ctx.primaryTemp)
        if !rawPrimaryInfo.valid {
            failJob(ctx, message: "主视频无效：\(rawPrimaryInfo.error ?? "无法读取视频轨道")")
            return
        }

        // 2. Build primary staging file (never touch ctx.primaryDest until BOTH streams pass validation!)
        let primaryOK: Bool
        var expectedMuxedAudio = rawPrimaryInfo.hasAudio
        if let audioTmp = ctx.audioTemp, fm.fileExists(atPath: audioTmp.path), !rawPrimaryInfo.hasAudio {
            let aAsset = mediaAsset(audioTmp)
            let hasTeacherAudio = !aAsset.tracks(withMediaType: .audio).isEmpty
            if hasTeacherAudio {
                expectedMuxedAudio = true
                updateOfflineStage(ctx: ctx, stage: "合成人声音轨", progress: 0.68)
                primaryOK = exportWithMuxedAudio(
                    videoURL: ctx.primaryTemp,
                    audioSourceURL: audioTmp,
                    destURL: ctx.primaryStaging,
                    quality: ctx.quality,
                    ctx: ctx,
                    baseProgress: 0.68,
                    progressSpan: ctx.needSecondary ? 0.16 : 0.28
                )
                if !primaryOK {
                    failJob(ctx, message: "人声音轨合成失败，已取消覆盖原有缓存")
                    return
                }
            } else if wantsTranscode {
                updateOfflineStage(ctx: ctx, stage: "压缩转码中", progress: 0.66)
                primaryOK = exportAsset(sourceURL: ctx.primaryTemp, destURL: ctx.primaryStaging, quality: ctx.quality, ctx: ctx, baseProgress: 0.66, progressSpan: ctx.needSecondary ? 0.17 : 0.30)
            } else {
                primaryOK = stageOriginal(ctx.primaryTemp, ctx.primaryStaging)
            }
        } else if wantsTranscode {
            updateOfflineStage(ctx: ctx, stage: "压缩转码中", progress: 0.66)
            primaryOK = exportAsset(sourceURL: ctx.primaryTemp, destURL: ctx.primaryStaging, quality: ctx.quality, ctx: ctx, baseProgress: 0.66, progressSpan: ctx.needSecondary ? 0.17 : 0.30)
        } else {
            primaryOK = stageOriginal(ctx.primaryTemp, ctx.primaryStaging)
        }

        if !primaryOK {
            failJob(ctx, message: wantsTranscode ? "主视频压缩转码失败" : "主视频导出失败")
            return
        }

        updateOfflineStage(ctx: ctx, stage: "校验中", progress: ctx.needSecondary ? 0.82 : 0.96)
        let primaryFinalInfo = validatePlayableVideoFile(ctx.primaryStaging)
        if !primaryFinalInfo.valid {
            failJob(ctx, message: "主视频校验失败：\(primaryFinalInfo.error ?? "无有效视频轨道")")
            return
        }
        if expectedMuxedAudio && !primaryFinalInfo.hasAudio {
            failJob(ctx, message: "合成后的视频缺少音轨，请重试")
            return
        }

        // 3. Validate and build secondary staging file if dual mode (MUST succeed for job to finish!)
        var secondaryFinalInfo: VideoValidationResult?
        if ctx.needSecondary {
            guard let sTmp = ctx.secondaryTemp, let sStaging = ctx.secondaryStaging, fm.fileExists(atPath: sTmp.path) else {
                failJob(ctx, message: "双屏副视频下载缺失，请重新下载")
                return
            }
            let rawSecInfo = validatePlayableVideoFile(sTmp)
            if !rawSecInfo.valid {
                failJob(ctx, message: "双屏副视频无效：\(rawSecInfo.error ?? "无法读取视频轨道")")
                return
            }
            let secOK: Bool
            if wantsTranscode {
                updateOfflineStage(ctx: ctx, stage: "压缩教师画面", progress: 0.84)
                secOK = exportAsset(sourceURL: sTmp, destURL: sStaging, quality: ctx.quality, ctx: ctx, baseProgress: 0.84, progressSpan: 0.12)
            } else {
                secOK = stageOriginal(sTmp, sStaging)
            }
            if !secOK {
                failJob(ctx, message: "双屏副视频处理失败，已保留原有缓存")
                return
            }
            let sInfo = validatePlayableVideoFile(sStaging)
            if !sInfo.valid {
                failJob(ctx, message: "双屏副视频校验失败：\(sInfo.error ?? "无有效视频轨道")")
                return
            }
            secondaryFinalInfo = sInfo
        }

        // Neither a late finalizer nor a same-ID replacement may publish stale files.
        ioLock.lock()
        guard isCurrentJobLocked(ctx) else { ioLock.unlock(); return }
        try? fm.createDirectory(at: ctx.primaryDest.deletingLastPathComponent(), withIntermediateDirectories: true)
        guard moveReplace(from: ctx.primaryStaging, to: ctx.primaryDest) else {
            ioLock.unlock()
            failJob(ctx, message: "替换正式主视频文件失败")
            return
        }
        var secondarySize: Int64 = 0
        if ctx.needSecondary, let sStaging = ctx.secondaryStaging, let sDest = ctx.secondaryDest {
            guard moveReplace(from: sStaging, to: sDest) else {
                ioLock.unlock()
                failJob(ctx, message: "替换正式副视频文件失败")
                return
            }
            secondarySize = ((try? fm.attributesOfItem(atPath: sDest.path)[.size]) as? Int64) ?? 0
        }

        let primarySize = ((try? fm.attributesOfItem(atPath: ctx.primaryDest.path)[.size]) as? Int64) ?? 0
        let totalSize = primarySize + secondarySize

        if var rec = offlineRecords[ctx.courId] {
            rec.status = "done"
            rec.stage = "已完成"
            rec.error = nil
            rec.speedBytesPerSec = 0
            rec.progress = 1.0
            rec.receivedBytes = totalSize
            rec.totalBytes = totalSize
            rec.durationSec = primaryFinalInfo.durationSec
            rec.primaryRole = ctx.primaryRole
            rec.primaryHasAudio = primaryFinalInfo.hasAudio
            if let sInfo = secondaryFinalInfo {
                rec.secondaryRole = ctx.secondaryRole ?? "teacher"
                rec.secondaryHasAudio = sInfo.hasAudio
            }
            if !primaryFinalInfo.resolution.isEmpty {
                rec.actualResolution = primaryFinalInfo.resolution
                rec.qualityLabel = primaryFinalInfo.label
            }
            rec.primaryDone = true
            rec.secondaryDone = ctx.needSecondary
            rec.audioDone = ctx.needAudio
            offlineRecords[ctx.courId] = rec
            if saveOfflineIndexLocked(for: ctx.ownerUserId) {
                for url in [ctx.primaryTemp, ctx.secondaryTemp, ctx.audioTemp, ctx.primaryResumeURL,
                            ctx.secondaryResumeURL, ctx.audioResumeURL].compactMap({ $0 }) {
                    try? fm.removeItem(at: url)
                }
            } else {
                rec.status = "paused"
                rec.stage = "保存失败"
                rec.error = "无法保存离线索引，请检查磁盘空间后继续"
                offlineRecords[ctx.courId] = rec
            }
            jobContexts.removeValue(forKey: ctx.courId)
        }
        ioLock.unlock()
        appendDiagnosticLog(level: "INFO", category: "offline-download", message: "finished courId=\(ctx.courId) quality=\(ctx.quality)")
    }

    private func moveReplace(from: URL, to: URL) -> Bool {
        let fm = FileManager.default
        do {
            try fm.createDirectory(at: to.deletingLastPathComponent(), withIntermediateDirectories: true)
            if fm.fileExists(atPath: to.path) {
                var resultURL: NSURL?
                try fm.replaceItem(at: to, withItemAt: from, backupItemName: nil, options: [], resultingItemURL: &resultURL)
            } else {
                try fm.moveItem(at: from, to: to)
            }
            return true
        } catch {
            return false
        }
    }

    private func exportWithMuxedAudio(
        videoURL: URL,
        audioSourceURL: URL,
        destURL: URL,
        quality: String,
        ctx: OfflineJobContext,
        baseProgress: Double,
        progressSpan: Double
    ) -> Bool {
        let composition = AVMutableComposition()
        let vAsset = mediaAsset(videoURL)
        let aAsset = mediaAsset(audioSourceURL)

        guard let srcVideo = vAsset.tracks(withMediaType: .video).first,
              let srcAudio = aAsset.tracks(withMediaType: .audio).first,
              let compVideo = composition.addMutableTrack(withMediaType: .video, preferredTrackID: kCMPersistentTrackID_Invalid),
              let compAudio = composition.addMutableTrack(withMediaType: .audio, preferredTrackID: kCMPersistentTrackID_Invalid) else {
            return false
        }
        let duration = vAsset.duration
        do {
            try compVideo.insertTimeRange(CMTimeRange(start: .zero, duration: duration), of: srcVideo, at: .zero)
            compVideo.preferredTransform = srcVideo.preferredTransform
            let aDur = CMTimeMinimum(duration, aAsset.duration)
            try compAudio.insertTimeRange(CMTimeRange(start: .zero, duration: aDur), of: srcAudio, at: .zero)
        } catch {
            return false
        }

        return runExportSession(asset: composition, destURL: destURL, quality: quality, ctx: ctx, baseProgress: baseProgress, progressSpan: progressSpan)
    }

    private func exportAsset(sourceURL: URL, destURL: URL, quality: String, ctx: OfflineJobContext, baseProgress: Double, progressSpan: Double) -> Bool {
        let asset = mediaAsset(sourceURL)
        return runExportSession(asset: asset, destURL: destURL, quality: quality, ctx: ctx, baseProgress: baseProgress, progressSpan: progressSpan)
    }

    private func runExportSession(asset: AVAsset, destURL: URL, quality: String, ctx: OfflineJobContext, baseProgress: Double, progressSpan: Double) -> Bool {
        if quality == "original" || targetShortSide(for: quality) == nil {
            return runPassthroughExport(asset: asset, destURL: destURL, ctx: ctx, baseProgress: baseProgress, progressSpan: progressSpan)
        }
        return transcodeWithAssetWriter(asset: asset, destURL: destURL, quality: quality, ctx: ctx, baseProgress: baseProgress, progressSpan: progressSpan)
    }

    private func runPassthroughExport(asset: AVAsset, destURL: URL, ctx: OfflineJobContext, baseProgress: Double, progressSpan: Double) -> Bool {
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
            if !isCurrentJob(ctx) { session.cancelExport() }
            updateOfflineStage(ctx: ctx, stage: "封装保存中", progress: baseProgress + Double(session.progress) * progressSpan)
        }
        return session.status == .completed
    }

    /// Hardware VideoToolbox H.264/AAC transcoder with tight target bitrates.
    /// Avoids macOS AVAssetExportPreset1280x720 inflating 1.5 Mbps lecture MP4s to 3 GB.
    private func transcodeWithAssetWriter(
        asset: AVAsset,
        destURL: URL,
        quality: String,
        ctx: OfflineJobContext,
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

        let curShort = min(dispW, dispH)
        let scale = curShort > Double(maxShort) ? Double(maxShort) / curShort : 1.0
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
            return v || !self.isCurrentJob(ctx)
        }
        let markCancelled: () -> Void = {
            progressLock.lock()
            cancelled = true
            progressLock.unlock()
        }

        group.enter()
        var videoDidLeave = false
        videoInput.requestMediaDataWhenReady(on: videoQueue) { [weak self] in
            while videoInput.isReadyForMoreMediaData {
                if isCancelled() || writer.status == .failed || reader.status == .failed {
                    videoInput.markAsFinished()
                    if !videoDidLeave { videoDidLeave = true; group.leave() }
                    return
                }
                if let sample = videoOutput.copyNextSampleBuffer() {
                    if !videoInput.append(sample) {
                        markCancelled()
                        videoInput.markAsFinished()
                        if !videoDidLeave { videoDidLeave = true; group.leave() }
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
                            self?.updateOfflineStage(ctx: ctx, stage: "压缩转码中", progress: baseProgress + ratio * progressSpan)
                        }
                    }
                } else {
                    videoInput.markAsFinished()
                    if !videoDidLeave { videoDidLeave = true; group.leave() }
                    return
                }
            }
        }

        if let aOut = audioOutput, let aIn = audioInput {
            let audioQueue = DispatchQueue(label: "edu.nuaa.feitian.transcode.audio")
            var audioDidLeave = false
            group.enter()
            aIn.requestMediaDataWhenReady(on: audioQueue) {
                while aIn.isReadyForMoreMediaData {
                    if isCancelled() || writer.status == .failed || reader.status == .failed {
                        aIn.markAsFinished()
                        if !audioDidLeave { audioDidLeave = true; group.leave() }
                        return
                    }
                    if let sample = aOut.copyNextSampleBuffer() {
                        if !aIn.append(sample) {
                            markCancelled()
                            aIn.markAsFinished()
                            if !audioDidLeave { audioDidLeave = true; group.leave() }
                            return
                        }
                    } else {
                        aIn.markAsFinished()
                        if !audioDidLeave { audioDidLeave = true; group.leave() }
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
