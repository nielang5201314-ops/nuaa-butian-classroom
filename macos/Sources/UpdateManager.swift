import Cocoa
import CryptoKit
import Foundation

struct FeitianUpdateTarget: Codable {
    let url: String
    let sha256: String?
    let fileName: String?
}

struct FeitianUpdateManifest: Codable {
    let version: String
    let releaseNotes: String?
    let platforms: [String: FeitianUpdateTarget]
}

struct FeitianUpdateInfo {
    let version: String
    let releaseNotes: String
    let target: FeitianUpdateTarget
}

private struct GitHubReleaseAsset: Codable {
    let name: String
    let browserDownloadURL: String

    enum CodingKeys: String, CodingKey {
        case name
        case browserDownloadURL = "browser_download_url"
    }
}

private struct GitHubReleaseResponse: Codable {
    let tagName: String
    let body: String?
    let htmlURL: String?
    let assets: [GitHubReleaseAsset]

    enum CodingKeys: String, CodingKey {
        case tagName = "tag_name"
        case body
        case htmlURL = "html_url"
        case assets
    }
}

private final class TrustedUpdateRedirectDelegate: NSObject, URLSessionTaskDelegate {
    func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest,
        completionHandler: @escaping (URLRequest?) -> Void
    ) {
        guard let url = request.url, FeitianUpdateManager.isTrustedUpdateHost(url) else {
            completionHandler(nil)
            return
        }
        completionHandler(request)
    }
}

/// GitHub Releases-backed update helper for the desktop app (also supports legacy manifest JSON).
final class FeitianUpdateManager {
    static let shared = FeitianUpdateManager()

    private static let maxDownloadBytes: Int64 = 512 * 1024 * 1024
    private static let hashChunkSize = 1024 * 1024

    static func isTrustedUpdateHost(_ url: URL) -> Bool {
        guard url.scheme?.lowercased() == "https", let host = url.host?.lowercased() else {
            return false
        }
        return host == "gitee.com" ||
            host.hasSuffix(".gitee.com") ||
            host == "raw.giteeusercontent.com" ||
            host.hasSuffix(".giteeusercontent.com") ||
            host == "github.com" ||
            host == "api.github.com" ||
            host.hasSuffix(".github.com") ||
            host.hasSuffix(".githubusercontent.com")
    }

    /// Parses URLs that may contain unencoded non-ASCII characters (e.g. Chinese installer filenames on Gitee).
    static func parseSafeURL(_ raw: String) -> URL? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty { return nil }
        if let direct = URL(string: trimmed) { return direct }
        var allowed = CharacterSet.urlQueryAllowed
        allowed.insert(charactersIn: ":/?#[]@!$&'()*+,;=")
        if let encoded = trimmed.addingPercentEncoding(withAllowedCharacters: allowed) {
            return URL(string: encoded)
        }
        return nil
    }

    private static func currentUserAgent() -> String {
        let ver = (Bundle.main.object(forInfoDictionaryKey: "FeitianAppVersion") as? String)
            ?? (Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String)
            ?? "1.3.0-dev"
        return "ButianClassroom/\(ver)"
    }

    private let fallbackManifestURL = "https://gitee.com/liucheng270/nuaa-butian-classroom-releases/raw/main/update.json"
    private let giteeContentsFallbackURL = "https://gitee.com/api/v5/repos/liucheng270/nuaa-butian-classroom-releases/contents/update.json"
    private let redirectDelegate = TrustedUpdateRedirectDelegate()
    private let session: URLSession

    private init() {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.timeoutIntervalForRequest = 20
        configuration.timeoutIntervalForResource = 600
        configuration.requestCachePolicy = .reloadIgnoringLocalCacheData
        session = URLSession(configuration: configuration, delegate: redirectDelegate, delegateQueue: nil)
    }

    var manifestURL: URL? {
        let configured = (Bundle.main.object(forInfoDictionaryKey: "FeitianUpdateManifestURL") as? String) ?? fallbackManifestURL
        guard !configured.contains("YOUR_OWNER"), !configured.contains("YOUR_REPOSITORY") else {
            return nil
        }
        guard let url = URL(string: configured), Self.isTrustedUpdateHost(url) else {
            return nil
        }
        return url
    }

    func check(currentVersion: String, completion: @escaping (Result<FeitianUpdateInfo?, Error>) -> Void) {
        guard let url = manifestURL else {
            completion(.success(nil))
            return
        }

        var request = URLRequest(url: url)
        request.setValue(Self.currentUserAgent(), forHTTPHeaderField: "User-Agent")
        if url.host?.lowercased() == "api.github.com" {
            request.setValue("application/vnd.github+json", forHTTPHeaderField: "Accept")
        }
        request.cachePolicy = .reloadIgnoringLocalCacheData

        let finish: (Result<FeitianUpdateInfo?, Error>) -> Void = { result in
            DispatchQueue.main.async { completion(result) }
        }

        session.dataTask(with: request) { [weak self] data, response, error in
            if let error {
                finish(.failure(error))
                return
            }
            guard let self, let http = response as? HTTPURLResponse else {
                finish(.failure(NSError(domain: "FeitianUpdate", code: 1, userInfo: [NSLocalizedDescriptionKey: "无法连接更新服务器"])))
                return
            }
            guard (200..<300).contains(http.statusCode), let data else {
                // Only fall back to the official Gitee API v5 endpoint when querying the official Gitee raw URL.
                if url.absoluteString == self.fallbackManifestURL,
                   let fallbackURL = URL(string: self.giteeContentsFallbackURL) {
                    self.fetchGiteeApiFallback(fallbackURL: fallbackURL, currentVersion: currentVersion, completion: finish)
                    return
                }
                let source = url.host?.lowercased().contains("gitee") == true ? "Gitee" : "更新源"
                let message = (500...599).contains(http.statusCode)
                    ? "\(source) 更新服务暂时不可用（HTTP \(http.statusCode)），请稍后重试"
                    : "无法读取 \(source) 更新清单（HTTP \(http.statusCode)）"
                finish(.failure(NSError(domain: "FeitianUpdate", code: 1, userInfo: [NSLocalizedDescriptionKey: message])))
                return
            }

            // 1. Primary manifest JSON (Gitee update.json)
            if let manifest = try? JSONDecoder().decode(FeitianUpdateManifest.self, from: data) {
                self.handleManifest(manifest, currentVersion: currentVersion, completion: finish)
                return
            }

            // 2. GitHub Releases API format fallback (for custom overrides)
            if let gh = try? JSONDecoder().decode(GitHubReleaseResponse.self, from: data) {
                guard self.isNewer(gh.tagName, than: currentVersion) else {
                    finish(.success(nil))
                    return
                }
                let dmgAssets = gh.assets.filter { $0.name.lowercased().hasSuffix(".dmg") }
                let pickedDmg = dmgAssets.first {
                    let low = $0.name.lowercased()
                    return low.contains("macos") || low.contains("arm64")
                } ?? dmgAssets.first
                guard let dmg = pickedDmg,
                      let dmgURL = Self.parseSafeURL(dmg.browserDownloadURL),
                      Self.isTrustedUpdateHost(dmgURL) else {
                    finish(.success(nil))
                    return
                }
                if let sumsAsset = gh.assets.first(where: { $0.name.uppercased().contains("SHA256SUMS") }),
                   let sumsURL = Self.parseSafeURL(sumsAsset.browserDownloadURL),
                   Self.isTrustedUpdateHost(sumsURL) {
                    var sumsReq = URLRequest(url: sumsURL)
                    sumsReq.setValue(Self.currentUserAgent(), forHTTPHeaderField: "User-Agent")
                    self.session.dataTask(with: sumsReq) { sumsData, sumsResp, sumsErr in
                        if let sumsErr {
                            finish(.failure(sumsErr))
                            return
                        }
                        guard let sumsHttp = sumsResp as? HTTPURLResponse,
                              (200..<300).contains(sumsHttp.statusCode),
                              let sumsData,
                              let sumsText = String(data: sumsData, encoding: .utf8),
                              let sha = Self.findSHA256(in: sumsText, matching: dmg.name) else {
                            finish(.failure(NSError(domain: "FeitianUpdate", code: 4, userInfo: [NSLocalizedDescriptionKey: "未能读取安装包 SHA-256 校验值"])))
                            return
                        }
                        finish(.success(FeitianUpdateInfo(
                            version: gh.tagName,
                            releaseNotes: gh.body ?? "",
                            target: FeitianUpdateTarget(url: dmg.browserDownloadURL, sha256: sha, fileName: dmg.name)
                        )))
                    }.resume()
                    return
                }
                finish(.failure(NSError(domain: "FeitianUpdate", code: 4, userInfo: [NSLocalizedDescriptionKey: "Release 缺少 SHA256SUMS 校验文件"])))
                return
            }

            finish(.failure(NSError(domain: "FeitianUpdate", code: 7, userInfo: [NSLocalizedDescriptionKey: "更新清单格式无效"])))
        }.resume()
    }

    private func fetchGiteeApiFallback(fallbackURL: URL, currentVersion: String, completion: @escaping (Result<FeitianUpdateInfo?, Error>) -> Void) {
        var req = URLRequest(url: fallbackURL)
        req.setValue(Self.currentUserAgent(), forHTTPHeaderField: "User-Agent")
        req.cachePolicy = .reloadIgnoringLocalCacheData
        session.dataTask(with: req) { [weak self] data, response, error in
            if let error {
                completion(.failure(error))
                return
            }
            guard let self,
                  let http = response as? HTTPURLResponse else {
                completion(.failure(NSError(domain: "FeitianUpdate", code: 1, userInfo: [NSLocalizedDescriptionKey: "无法连接 Gitee 更新服务"])))
                return
            }
            guard (200..<300).contains(http.statusCode) else {
                let message = (500...599).contains(http.statusCode)
                    ? "Gitee 更新服务暂时不可用（HTTP \(http.statusCode)），请稍后重试"
                    : "无法读取 Gitee 更新清单（HTTP \(http.statusCode)）"
                completion(.failure(NSError(domain: "FeitianUpdate", code: 1, userInfo: [NSLocalizedDescriptionKey: message])))
                return
            }
            guard let data,
                  let obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
                  let b64 = (obj["content"] as? String)?.replacingOccurrences(of: "\n", with: ""),
                  let decoded = Data(base64Encoded: b64),
                  let manifest = try? JSONDecoder().decode(FeitianUpdateManifest.self, from: decoded) else {
                completion(.failure(NSError(domain: "FeitianUpdate", code: 1, userInfo: [NSLocalizedDescriptionKey: "无法解析 Gitee 更新清单"])))
                return
            }
            self.handleManifest(manifest, currentVersion: currentVersion, completion: completion)
        }.resume()
    }

    private func handleManifest(_ manifest: FeitianUpdateManifest, currentVersion: String, completion: @escaping (Result<FeitianUpdateInfo?, Error>) -> Void) {
        guard self.isNewer(manifest.version, than: currentVersion) else {
            completion(.success(nil))
            return
        }
        guard let target = manifest.platforms["macos-arm64"] else {
            completion(.failure(NSError(domain: "FeitianUpdate", code: 9, userInfo: [NSLocalizedDescriptionKey: "已发布新版本 \(manifest.version)，但暂未包含 macOS 安装包"])))
            return
        }
        guard self.isValidSHA256(target.sha256) else {
            completion(.failure(NSError(domain: "FeitianUpdate", code: 4, userInfo: [NSLocalizedDescriptionKey: "更新清单缺少有效的 SHA-256"])))
            return
        }
        guard let targetURL = Self.parseSafeURL(target.url), Self.isTrustedUpdateHost(targetURL) else {
            completion(.failure(NSError(domain: "FeitianUpdate", code: 2, userInfo: [NSLocalizedDescriptionKey: "更新包地址不受信任"])))
            return
        }
        completion(.success(FeitianUpdateInfo(
            version: manifest.version,
            releaseNotes: manifest.releaseNotes ?? "",
            target: target
        )))
    }

    static func findSHA256(in sumsText: String, matching fileName: String) -> String? {
        let targetName = URL(fileURLWithPath: fileName).lastPathComponent.lowercased()
        for rawLine in sumsText.components(separatedBy: .newlines) {
            let line = rawLine.trimmingCharacters(in: .whitespacesAndNewlines)
            if line.isEmpty { continue }
            let parts = line.split(whereSeparator: { $0 == " " || $0 == "\t" })
            guard parts.count >= 2 else { continue }
            let hash = String(parts[0]).lowercased()
            guard hash.count == 64, hash.range(of: "^[0-9a-f]{64}$", options: .regularExpression) != nil else { continue }
            var name = parts[1...].joined(separator: " ")
            if name.hasPrefix("*") { name.removeFirst() }
            if URL(fileURLWithPath: name).lastPathComponent.lowercased() == targetName {
                return hash
            }
        }
        return nil
    }

    func downloadAndOpen(_ info: FeitianUpdateInfo, completion: @escaping (Result<URL, Error>) -> Void) {
        guard let url = Self.parseSafeURL(info.target.url), Self.isTrustedUpdateHost(url) else {
            completion(.failure(NSError(domain: "FeitianUpdate", code: 2, userInfo: [NSLocalizedDescriptionKey: "更新包地址不受信任"])))
            return
        }

        session.downloadTask(with: url) { temporaryURL, response, error in
            if let error {
                completion(.failure(error))
                return
            }
            guard let temporaryURL, let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode) else {
                completion(.failure(NSError(domain: "FeitianUpdate", code: 3, userInfo: [NSLocalizedDescriptionKey: "下载更新包失败"])))
                return
            }

            do {
                guard let expected = info.target.sha256?.lowercased(), self.isValidSHA256(expected) else {
                    throw NSError(domain: "FeitianUpdate", code: 4, userInfo: [NSLocalizedDescriptionKey: "更新清单缺少有效的 SHA-256"])
                }
                let attrs = try FileManager.default.attributesOfItem(atPath: temporaryURL.path)
                let fileSize = (attrs[.size] as? NSNumber)?.int64Value ?? 0
                guard fileSize > 0, fileSize <= Self.maxDownloadBytes else {
                    throw NSError(domain: "FeitianUpdate", code: 6, userInfo: [NSLocalizedDescriptionKey: "更新包超过大小限制"])
                }
                let actual = try self.computeSHA256(of: temporaryURL)
                guard actual == expected else {
                    throw NSError(domain: "FeitianUpdate", code: 5, userInfo: [NSLocalizedDescriptionKey: "更新包校验失败"])
                }

                let downloads = FileManager.default.urls(for: .downloadsDirectory, in: .userDomainMask).first
                    ?? FileManager.default.temporaryDirectory
                try FileManager.default.createDirectory(at: downloads, withIntermediateDirectories: true)
                let rawName = info.target.fileName?.isEmpty == false ? info.target.fileName! : url.lastPathComponent
                let baseName = URL(fileURLWithPath: rawName).lastPathComponent.trimmingCharacters(in: .whitespacesAndNewlines)
                guard !baseName.isEmpty, baseName != ".", baseName != "..", baseName.lowercased().hasSuffix(".dmg") else {
                    throw NSError(domain: "FeitianUpdate", code: 8, userInfo: [NSLocalizedDescriptionKey: "仅支持打开 .dmg 安装包"])
                }
                let stem = String(baseName.dropLast(4))
                let fm = FileManager.default
                var destination = downloads.appendingPathComponent(baseName)
                var suffix = 1
                while fm.fileExists(atPath: destination.path) && suffix < 100 {
                    destination = downloads.appendingPathComponent("\(stem)-\(suffix).dmg")
                    suffix += 1
                }
                try fm.moveItem(at: temporaryURL, to: destination)
                DispatchQueue.main.async {
                    NSWorkspace.shared.open(destination)
                    completion(.success(destination))
                }
            } catch {
                DispatchQueue.main.async {
                    completion(.failure(error))
                }
            }
        }.resume()
    }

    private func computeSHA256(of fileURL: URL) throws -> String {
        let handle = try FileHandle(forReadingFrom: fileURL)
        defer { try? handle.close() }
        var hasher = SHA256()
        while true {
            let isDone: Bool = try autoreleasepool {
                let chunk = try handle.read(upToCount: Self.hashChunkSize) ?? Data()
                if chunk.isEmpty { return true }
                hasher.update(data: chunk)
                return false
            }
            if isDone { break }
        }
        return hasher.finalize().map { String(format: "%02x", $0) }.joined()
    }

    private func isValidSHA256(_ value: String?) -> Bool {
        guard let value else { return false }
        return value.range(of: "^[0-9a-fA-F]{64}$", options: .regularExpression) != nil
    }

    private func parseVersion(_ raw: String) -> (numbers: [Int], prerelease: String) {
        var s = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if s.hasPrefix("v") || s.hasPrefix("V") {
            s.removeFirst()
        }
        let chars = Array(s)
        var numbers: [Int] = []
        var pos = 0
        while pos < chars.count {
            guard chars[pos].isASCII && chars[pos].isNumber else { break }
            var value = 0
            while pos < chars.count && chars[pos].isASCII && chars[pos].isNumber {
                value = value * 10 + Int(chars[pos].asciiValue! - 48)
                pos += 1
            }
            numbers.append(value)
            if pos < chars.count && chars[pos] == "." {
                pos += 1
                continue
            }
            break
        }
        var prerelease = ""
        if pos < chars.count {
            var preStart = pos
            while preStart < chars.count && (chars[preStart] == "-" || chars[preStart] == ".") {
                preStart += 1
            }
            prerelease = String(chars[preStart...]).lowercased()
        }
        return (numbers, prerelease)
    }

    private func isNewer(_ candidate: String, than current: String) -> Bool {
        let lhs = parseVersion(candidate)
        let rhs = parseVersion(current)
        let count = max(lhs.numbers.count, rhs.numbers.count)
        for index in 0..<count {
            let a = index < lhs.numbers.count ? lhs.numbers[index] : 0
            let b = index < rhs.numbers.count ? rhs.numbers[index] : 0
            if a != b { return a > b }
        }
        if lhs.prerelease.isEmpty && !rhs.prerelease.isEmpty { return true }
        if !lhs.prerelease.isEmpty && rhs.prerelease.isEmpty { return false }
        if !lhs.prerelease.isEmpty && !rhs.prerelease.isEmpty {
            let lParts = lhs.prerelease.split(separator: ".")
            let rParts = rhs.prerelease.split(separator: ".")
            let n = max(lParts.count, rParts.count)
            for i in 0..<n {
                if i >= lParts.count { return false }
                if i >= rParts.count { return true }
                let lp = String(lParts[i])
                let rp = String(rParts[i])
                if lp == rp { continue }
                if let ln = Int(lp), let rn = Int(rp) { return ln > rn }
                return lp > rp
            }
            return false
        }
        return false
    }
}
