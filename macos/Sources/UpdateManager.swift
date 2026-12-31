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

/// Gitee-backed update helper for the desktop app.
///
/// The manifest URL lives in Info.plist so a release build can point at the
/// project's public Gitee repository without recompiling this source file.
final class FeitianUpdateManager {
    static let shared = FeitianUpdateManager()

    private let fallbackManifestURL = "https://gitee.com/liucheng270/nuaa-butian-classroom-releases/raw/main/update.json"
    private let session: URLSession

    private init() {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.timeoutIntervalForRequest = 20
        configuration.timeoutIntervalForResource = 120
        configuration.requestCachePolicy = .reloadIgnoringLocalCacheData
        session = URLSession(configuration: configuration)
    }

    var manifestURL: URL? {
        let configured = (Bundle.main.object(forInfoDictionaryKey: "FeitianUpdateManifestURL") as? String) ?? fallbackManifestURL
        guard !configured.contains("YOUR_OWNER"), !configured.contains("YOUR_REPOSITORY") else {
            return nil
        }
        guard let url = URL(string: configured), url.scheme?.lowercased() == "https", url.host?.lowercased() == "gitee.com" else {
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
        request.setValue("FeitianClassroomUpdate/1.3dev", forHTTPHeaderField: "User-Agent")
        request.cachePolicy = .reloadIgnoringLocalCacheData

        session.dataTask(with: request) { [weak self] data, response, error in
            if let error {
                completion(.failure(error))
                return
            }
            guard let self, let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode), let data else {
                completion(.failure(NSError(domain: "FeitianUpdate", code: 1, userInfo: [NSLocalizedDescriptionKey: "无法读取 Gitee 更新清单"])))
                return
            }
            do {
                let manifest = try JSONDecoder().decode(FeitianUpdateManifest.self, from: data)
                guard self.isNewer(manifest.version, than: currentVersion),
                      let target = manifest.platforms["macos-arm64"],
                      self.isValidSHA256(target.sha256),
                      let targetURL = URL(string: target.url),
                      targetURL.scheme?.lowercased() == "https",
                      targetURL.host?.lowercased() == "gitee.com" else {
                    completion(.success(nil))
                    return
                }
                completion(.success(FeitianUpdateInfo(
                    version: manifest.version,
                    releaseNotes: manifest.releaseNotes ?? "",
                    target: target
                )))
            } catch {
                completion(.failure(error))
            }
        }.resume()
    }

    func downloadAndOpen(_ info: FeitianUpdateInfo, completion: @escaping (Result<URL, Error>) -> Void) {
        guard let url = URL(string: info.target.url), url.scheme?.lowercased() == "https", url.host?.lowercased() == "gitee.com" else {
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
                let data = try Data(contentsOf: temporaryURL)
                let actual = SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
                guard actual == expected else {
                    throw NSError(domain: "FeitianUpdate", code: 5, userInfo: [NSLocalizedDescriptionKey: "更新包校验失败"])
                }

                let downloads = FileManager.default.urls(for: .downloadsDirectory, in: .userDomainMask).first
                    ?? FileManager.default.temporaryDirectory
                try FileManager.default.createDirectory(at: downloads, withIntermediateDirectories: true)
                let rawName = info.target.fileName?.isEmpty == false ? info.target.fileName! : url.lastPathComponent
                let fileName = URL(fileURLWithPath: rawName).lastPathComponent
                let destination = downloads.appendingPathComponent(fileName.isEmpty ? "FeitianClassroom-Update" : fileName)
                try? FileManager.default.removeItem(at: destination)
                try FileManager.default.moveItem(at: temporaryURL, to: destination)
                DispatchQueue.main.async {
                    NSWorkspace.shared.open(destination)
                    completion(.success(destination))
                }
            } catch {
                completion(.failure(error))
            }
        }.resume()
    }

    private func isValidSHA256(_ value: String?) -> Bool {
        guard let value else { return false }
        return value.range(of: "^[0-9a-fA-F]{64}$", options: .regularExpression) != nil
    }

    private func isNewer(_ candidate: String, than current: String) -> Bool {
        let lhs = numericVersion(candidate)
        let rhs = numericVersion(current)
        let count = max(lhs.count, rhs.count)
        for index in 0..<count {
            let a = index < lhs.count ? lhs[index] : 0
            let b = index < rhs.count ? rhs[index] : 0
            if a != b { return a > b }
        }
        return false
    }

    private func numericVersion(_ version: String) -> [Int] {
        version.split(separator: ".", omittingEmptySubsequences: false).map { part in
            let digits = part.prefix { $0.isNumber }
            return Int(digits) ?? 0
        }
    }
}
