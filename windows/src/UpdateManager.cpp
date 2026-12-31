#include "UpdateManager.h"

#include "Common.h"

#include <nlohmann/json.hpp>
#include <bcrypt.h>

#include <algorithm>
#include <cctype>
#include <cstdio>
#include <thread>
#include <vector>

using json = nlohmann::json;

namespace ft {

namespace {

#ifndef FEITIAN_UPDATE_MANIFEST_URL
#define FEITIAN_UPDATE_MANIFEST_URL "https://gitee.com/liucheng270/nuaa-butian-classroom-releases/raw/main/update.json"
#endif
constexpr const char* kManifestUrl = FEITIAN_UPDATE_MANIFEST_URL;
constexpr const char* kCurrentPlatform = "windows-x64";
constexpr size_t kMaxDownloadBytes = 512ull * 1024ull * 1024ull;

std::string configuredManifestUrl() {
    char buf[2048]{};
    DWORD len = GetEnvironmentVariableA("FEITIAN_UPDATE_MANIFEST_URL", buf, sizeof(buf));
    if (len > 0 && len < sizeof(buf)) return std::string(buf, len);
    return kManifestUrl;
}

bool trustedGiteeUrl(const std::string& raw) {
    ParsedUrl parsed = parseHttpUrl(raw);
    if (!parsed.valid || !parsed.isHttps) return false;
    std::string host = toLowerAscii(parsed.host);
    return host == "gitee.com" || host == "www.gitee.com";
}

std::vector<int> numericVersion(const std::string& version) {
    std::vector<int> out;
    size_t start = 0;
    while (start <= version.size()) {
        size_t end = version.find('.', start);
        std::string part = version.substr(start, end == std::string::npos ? std::string::npos : end - start);
        int value = 0;
        for (char c : part) {
            if (!std::isdigit(static_cast<unsigned char>(c))) break;
            value = value * 10 + (c - '0');
        }
        out.push_back(value);
        if (end == std::string::npos) break;
        start = end + 1;
    }
    return out;
}

bool isNewerVersion(const std::string& candidate, const std::string& current) {
    auto lhs = numericVersion(candidate);
    auto rhs = numericVersion(current);
    size_t count = std::max(lhs.size(), rhs.size());
    for (size_t i = 0; i < count; ++i) {
        int a = i < lhs.size() ? lhs[i] : 0;
        int b = i < rhs.size() ? rhs[i] : 0;
        if (a != b) return a > b;
    }
    return false;
}

bool validSha256(const std::string& value) {
    if (value.size() != 64) return false;
    return std::all_of(value.begin(), value.end(), [](unsigned char c) {
        return std::isxdigit(c) != 0;
    });
}

bool sha256Matches(const std::string& bytes, const std::string& expected) {
    if (!validSha256(expected)) return false;
    BCRYPT_ALG_HANDLE alg = nullptr;
    BCRYPT_HASH_HANDLE hash = nullptr;
    DWORD objectLen = 0;
    DWORD hashLen = 0;
    DWORD cb = 0;
    bool ok = false;
    std::vector<UCHAR> object;
    std::vector<UCHAR> digest;

    if (BCryptOpenAlgorithmProvider(&alg, BCRYPT_SHA256_ALGORITHM, nullptr, 0) != 0) goto cleanup;
    if (BCryptGetProperty(alg, BCRYPT_OBJECT_LENGTH, reinterpret_cast<PUCHAR>(&objectLen), sizeof(objectLen), &cb, 0) != 0) goto cleanup;
    if (BCryptGetProperty(alg, BCRYPT_HASH_LENGTH, reinterpret_cast<PUCHAR>(&hashLen), sizeof(hashLen), &cb, 0) != 0) goto cleanup;

    object.resize(objectLen);
    digest.resize(hashLen);
    if (BCryptCreateHash(alg, &hash, object.data(), objectLen, nullptr, 0, 0) != 0) goto cleanup;
    if (BCryptHashData(hash, reinterpret_cast<PUCHAR>(const_cast<char*>(bytes.data())), static_cast<ULONG>(bytes.size()), 0) != 0) goto cleanup;
    if (BCryptFinishHash(hash, digest.data(), hashLen, 0) != 0) goto cleanup;

    {
        std::string actual;
        actual.reserve(hashLen * 2);
        char hex[3];
        for (UCHAR byte : digest) {
            std::snprintf(hex, sizeof(hex), "%02x", byte);
            actual += hex;
        }
        ok = toLowerAscii(actual) == toLowerAscii(expected);
    }

cleanup:
    if (hash) BCryptDestroyHash(hash);
    if (alg) BCryptCloseAlgorithmProvider(alg, 0);
    return ok;
}

std::wstring targetFileName(const UpdateInfo& info) {
    if (!info.fileName.empty()) return sanitizeWindowsFilename(info.fileName, L"FeitianClassroom-Update.exe");
    ParsedUrl parsed = parseHttpUrl(info.installerUrl);
    std::string name = parsed.pathAndQuery;
    size_t query = name.find('?');
    if (query != std::string::npos) name.resize(query);
    size_t slash = name.find_last_of('/');
    if (slash != std::string::npos) name = name.substr(slash + 1);
    return sanitizeWindowsFilename(utf8ToWide(urlDecode(name)), L"FeitianClassroom-Update.exe");
}

} // namespace

void UpdateManager::checkAsync(const std::string& currentVersion, CheckCallback callback) {
    std::thread([currentVersion, callback = std::move(callback)]() mutable {
        UpdateCheckResult result;
        const std::string manifestUrl = configuredManifestUrl();
        if (manifestUrl.find("YOUR_OWNER") != std::string::npos || !trustedGiteeUrl(manifestUrl)) {
            result.ok = true;
            if (callback) callback(std::move(result));
            return;
        }

        SimpleHttpResponse response = winHttpRequest("GET", manifestUrl, {}, {}, false, 25000);
        if (!response.ok || response.status < 200 || response.status >= 300) {
            result.error = response.error.empty() ? "无法读取 Gitee 更新清单" : response.error;
            if (callback) callback(std::move(result));
            return;
        }

        try {
            json manifest = json::parse(response.body);
            std::string version = manifest.value("version", "");
            if (version.empty() || !isNewerVersion(version, currentVersion)) {
                result.ok = true;
                if (callback) callback(std::move(result));
                return;
            }

            json platforms = manifest.value("platforms", json::object());
            json target = platforms.value(kCurrentPlatform, json::object());
            std::string installerUrl = target.value("url", target.value("installerUrl", ""));
            if (!trustedGiteeUrl(installerUrl)) {
                result.error = "更新包地址不受信任";
                if (callback) callback(std::move(result));
                return;
            }

            result.ok = true;
            result.available = true;
            result.info.version = version;
            result.info.releaseNotes = manifest.value("releaseNotes", manifest.value("notes", ""));
            result.info.installerUrl = installerUrl;
            result.info.sha256 = target.value("sha256", "");
            if (!validSha256(result.info.sha256)) {
                result.error = "更新清单缺少有效的 SHA-256";
                if (callback) callback(std::move(result));
                return;
            }
            result.info.fileName = utf8ToWide(target.value("fileName", ""));
        } catch (...) {
            result.error = "Gitee 更新清单格式无效";
        }
        if (callback) callback(std::move(result));
    }).detach();
}

void UpdateManager::downloadAsync(const UpdateInfo& info, DownloadCallback callback) {
    std::thread([info, callback = std::move(callback)]() mutable {
        if (!trustedGiteeUrl(info.installerUrl)) {
            if (callback) callback(false, {}, "更新包地址不受信任");
            return;
        }
        if (!validSha256(info.sha256)) {
            if (callback) callback(false, {}, "更新清单缺少有效的 SHA-256");
            return;
        }

        SimpleHttpResponse response = winHttpRequest("GET", info.installerUrl, {}, {}, false, 180000);
        if (!response.ok || response.status < 200 || response.status >= 300) {
            if (callback) callback(false, {}, response.error.empty() ? "下载更新包失败" : response.error);
            return;
        }
        if (response.body.size() > kMaxDownloadBytes) {
            if (callback) callback(false, {}, "更新包超过大小限制");
            return;
        }
        if (!sha256Matches(response.body, info.sha256)) {
            if (callback) callback(false, {}, "更新包校验失败");
            return;
        }

        std::wstring updateDir = joinPath(getAppDataDir(), L"updates");
        ensureDir(updateDir);
        std::wstring path = joinPath(updateDir, targetFileName(info));
        if (!writeFileAtomic(path, response.body)) {
            if (callback) callback(false, {}, "无法保存更新包");
            return;
        }
        if (callback) callback(true, path, {});
    }).detach();
}

} // namespace ft
