#include "UpdateManager.h"

#include "Common.h"
#include "UpdateLogic.h"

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
#ifndef FEITIAN_CURRENT_APP_VERSION
#define FEITIAN_CURRENT_APP_VERSION "1.3.0-dev"
#endif
constexpr const char* kManifestUrl = FEITIAN_UPDATE_MANIFEST_URL;
constexpr const char* kGiteeContentsFallbackUrl = "https://gitee.com/api/v5/repos/liucheng270/nuaa-butian-classroom-releases/contents/update.json";
constexpr const char* kCurrentPlatform = "windows-x64";
constexpr size_t kMaxDownloadBytes = 512ull * 1024ull * 1024ull;

std::string updateUserAgent() {
    return std::string("ButianClassroom/") + FEITIAN_CURRENT_APP_VERSION;
}

std::string encodeUnsafeUrlChars(const std::string& raw) {
    static const char* hex = "0123456789ABCDEF";
    std::string out;
    out.reserve(raw.size());
    for (unsigned char c : raw) {
        if (c > 0x7F || c <= 0x20) {
            out.push_back('%');
            out.push_back(hex[(c >> 4) & 0x0F]);
            out.push_back(hex[c & 0x0F]);
        } else {
            out.push_back(static_cast<char>(c));
        }
    }
    return out;
}

std::string resolveRedirectUrl(const std::string& baseUrl, const std::string& location) {
    std::string loc = trimAscii(location);
    if (loc.empty()) return {};
    if (loc.find("://") != std::string::npos) return encodeUnsafeUrlChars(loc);
    ParsedUrl base = parseHttpUrl(baseUrl);
    if (!base.valid) return {};
    std::string origin = std::string(base.isHttps ? "https://" : "http://") + base.host;
    if ((base.isHttps && base.port != 443) || (!base.isHttps && base.port != 80)) {
        origin += ":" + std::to_string(base.port);
    }
    if (!loc.empty() && loc[0] == '/') return encodeUnsafeUrlChars(origin + loc);
    return encodeUnsafeUrlChars(origin + "/" + loc);
}

SimpleHttpResponse winHttpRequestTrustedRedirects(
    const std::string& method,
    const std::string& initialUrl,
    const std::vector<std::pair<std::string, std::string>>& headers,
    DWORD timeoutMs
) {
    std::string curUrl = encodeUnsafeUrlChars(initialUrl);
    for (int hop = 0; hop < 5; ++hop) {
        if (!trustedUpdateUrl(curUrl)) {
            SimpleHttpResponse err;
            err.error = "重定向目标地址不受信任";
            return err;
        }
        SimpleHttpResponse resp = winHttpRequest(method, curUrl, headers, {}, true, timeoutMs);
        if (!resp.ok) return resp;
        if (resp.status == 301 || resp.status == 302 || resp.status == 303 || resp.status == 307 || resp.status == 308) {
            std::string next = resolveRedirectUrl(curUrl, resp.location);
            if (next.empty()) {
                resp.ok = false;
                resp.error = "重定向缺少有效目标地址";
                return resp;
            }
            curUrl = std::move(next);
            continue;
        }
        return resp;
    }
    SimpleHttpResponse err;
    err.error = "更新请求重定向次数过多";
    return err;
}

bool streamDownloadWithSha256(
    const std::string& initialUrl,
    const std::wstring& destPath,
    const std::string& expectedSha256,
    std::string& outError
) {
    std::string curUrl = encodeUnsafeUrlChars(initialUrl);
    HINTERNET hSession = nullptr;
    HINTERNET hConnect = nullptr;
    HINTERNET hReq = nullptr;
    bool gotResponse = false;
    DWORD status = 0;

    for (int hop = 0; hop < 5; ++hop) {
        if (!trustedUpdateUrl(curUrl)) {
            outError = "更新包地址不受信任";
            return false;
        }
        ParsedUrl parsed = parseHttpUrl(curUrl);
        if (!parsed.valid || !parsed.isHttps) {
            outError = "更新包地址无效";
            return false;
        }
        if (hReq) { WinHttpCloseHandle(hReq); hReq = nullptr; }
        if (hConnect) { WinHttpCloseHandle(hConnect); hConnect = nullptr; }
        if (hSession) { WinHttpCloseHandle(hSession); hSession = nullptr; }

        hSession = WinHttpOpen(utf8ToWide(updateUserAgent()).c_str(), WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY, WINHTTP_NO_PROXY_NAME, WINHTTP_NO_PROXY_BYPASS, 0);
        if (!hSession) {
            outError = "无法初始化网络会话";
            return false;
        }
        WinHttpSetTimeouts(hSession, 20000, 20000, 30000, 600000);
        hConnect = WinHttpConnect(hSession, utf8ToWide(parsed.host).c_str(), parsed.port, 0);
        if (!hConnect) {
            outError = "无法连接更新服务器";
            WinHttpCloseHandle(hSession);
            return false;
        }
        hReq = WinHttpOpenRequest(hConnect, L"GET", utf8ToWide(parsed.pathAndQuery).c_str(), nullptr, WINHTTP_NO_REFERER, WINHTTP_DEFAULT_ACCEPT_TYPES, WINHTTP_FLAG_SECURE);
        if (!hReq) {
            outError = "无法创建下载请求";
            WinHttpCloseHandle(hConnect);
            WinHttpCloseHandle(hSession);
            return false;
        }
        DWORD disableFlags = WINHTTP_DISABLE_COOKIES | WINHTTP_DISABLE_REDIRECTS;
        WinHttpSetOption(hReq, WINHTTP_OPTION_DISABLE_FEATURE, &disableFlags, sizeof(disableFlags));

        std::wstring hdrs = L"User-Agent: " + utf8ToWide(updateUserAgent()) + L"\r\n";
        if (!WinHttpSendRequest(hReq, hdrs.c_str(), static_cast<DWORD>(-1L), WINHTTP_NO_REQUEST_DATA, 0, 0, 0) ||
            !WinHttpReceiveResponse(hReq, nullptr)) {
            outError = "下载更新包失败";
            WinHttpCloseHandle(hReq);
            WinHttpCloseHandle(hConnect);
            WinHttpCloseHandle(hSession);
            return false;
        }
        DWORD stLen = sizeof(status);
        WinHttpQueryHeaders(hReq, WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER, WINHTTP_HEADER_NAME_BY_INDEX, &status, &stLen, WINHTTP_NO_HEADER_INDEX);
        if (status == 301 || status == 302 || status == 303 || status == 307 || status == 308) {
            DWORD locLen = 0;
            WinHttpQueryHeaders(hReq, WINHTTP_QUERY_LOCATION, WINHTTP_HEADER_NAME_BY_INDEX, nullptr, &locLen, WINHTTP_NO_HEADER_INDEX);
            std::string location;
            if (GetLastError() == ERROR_INSUFFICIENT_BUFFER && locLen > 0) {
                std::wstring buf(locLen / sizeof(wchar_t), L'\0');
                if (WinHttpQueryHeaders(hReq, WINHTTP_QUERY_LOCATION, WINHTTP_HEADER_NAME_BY_INDEX, buf.data(), &locLen, WINHTTP_NO_HEADER_INDEX)) {
                    while (!buf.empty() && buf.back() == L'\0') buf.pop_back();
                    location = wideToUtf8(buf);
                }
            }
            curUrl = resolveRedirectUrl(curUrl, location);
            if (curUrl.empty()) {
                outError = "更新包重定向缺少目标地址";
                WinHttpCloseHandle(hReq);
                WinHttpCloseHandle(hConnect);
                WinHttpCloseHandle(hSession);
                return false;
            }
            continue;
        }
        gotResponse = true;
        break;
    }

    if (!gotResponse || status < 200 || status >= 300) {
        if (hReq) WinHttpCloseHandle(hReq);
        if (hConnect) WinHttpCloseHandle(hConnect);
        if (hSession) WinHttpCloseHandle(hSession);
        outError = "下载更新包失败（HTTP " + std::to_string(status) + "）";
        return false;
    }

    std::wstring tmpPath = destPath + L".downloading";
    HANDLE hFile = CreateFileW(tmpPath.c_str(), GENERIC_WRITE, 0, nullptr, CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, nullptr);
    if (hFile == INVALID_HANDLE_VALUE) {
        WinHttpCloseHandle(hReq);
        WinHttpCloseHandle(hConnect);
        WinHttpCloseHandle(hSession);
        outError = "无法创建更新包临时文件";
        return false;
    }

    BCRYPT_ALG_HANDLE alg = nullptr;
    BCRYPT_HASH_HANDLE hash = nullptr;
    DWORD objectLen = 0, hashLen = 0, cb = 0;
    std::vector<UCHAR> object, digest;
    bool ok = false;
    size_t totalBytes = 0;
    std::vector<char> buf(64 * 1024);

    if (BCryptOpenAlgorithmProvider(&alg, BCRYPT_SHA256_ALGORITHM, nullptr, 0) != 0 ||
        BCryptGetProperty(alg, BCRYPT_OBJECT_LENGTH, reinterpret_cast<PUCHAR>(&objectLen), sizeof(objectLen), &cb, 0) != 0 ||
        BCryptGetProperty(alg, BCRYPT_HASH_LENGTH, reinterpret_cast<PUCHAR>(&hashLen), sizeof(hashLen), &cb, 0) != 0) {
        outError = "无法初始化 SHA-256 校验器";
        goto done;
    }
    object.resize(objectLen);
    digest.resize(hashLen);
    if (BCryptCreateHash(alg, &hash, object.data(), objectLen, nullptr, 0, 0) != 0) {
        outError = "无法创建 SHA-256 校验器";
        goto done;
    }

    for (;;) {
        DWORD got = 0;
        if (!WinHttpReadData(hReq, buf.data(), static_cast<DWORD>(buf.size()), &got)) {
            outError = "读取更新包数据中断";
            goto done;
        }
        if (got == 0) break;
        if (totalBytes + got > kMaxDownloadBytes) {
            outError = "更新包超过大小限制";
            goto done;
        }
        DWORD put = 0;
        if (!WriteFile(hFile, buf.data(), got, &put, nullptr) || put != got) {
            outError = "写入更新包失败";
            goto done;
        }
        if (BCryptHashData(hash, reinterpret_cast<PUCHAR>(buf.data()), got, 0) != 0) {
            outError = "计算更新包校验值失败";
            goto done;
        }
        totalBytes += got;
    }
    if (totalBytes == 0) {
        outError = "下载的更新包为空";
        goto done;
    }
    FlushFileBuffers(hFile);
    if (BCryptFinishHash(hash, digest.data(), hashLen, 0) != 0) {
        outError = "完成 SHA-256 校验失败";
        goto done;
    }
    {
        std::string actual;
        actual.reserve(hashLen * 2);
        char hex[3];
        for (UCHAR byte : digest) {
            std::snprintf(hex, sizeof(hex), "%02x", byte);
            actual += hex;
        }
        if (toLowerAscii(actual) != toLowerAscii(expectedSha256)) {
            outError = "更新包校验失败";
            goto done;
        }
    }
    ok = true;

done:
    CloseHandle(hFile);
    if (hash) BCryptDestroyHash(hash);
    if (alg) BCryptCloseAlgorithmProvider(alg, 0);
    WinHttpCloseHandle(hReq);
    WinHttpCloseHandle(hConnect);
    WinHttpCloseHandle(hSession);
    if (!ok) {
        DeleteFileW(tmpPath.c_str());
        return false;
    }
    if (!MoveFileExW(tmpPath.c_str(), destPath.c_str(), MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH)) {
        DeleteFileW(tmpPath.c_str());
        outError = "保存更新包失败";
        return false;
    }
    return true;
}

std::string configuredManifestUrl() {
    char buf[2048]{};
    DWORD len = GetEnvironmentVariableA("FEITIAN_UPDATE_MANIFEST_URL", buf, sizeof(buf));
    if (len > 0 && len < sizeof(buf)) return std::string(buf, len);
    return kManifestUrl;
}

bool trustedUpdateUrl(const std::string& raw) {
    ParsedUrl parsed = parseHttpUrl(raw);
    if (!parsed.valid || !parsed.isHttps) return false;
    std::string host = toLowerAscii(parsed.host);
    auto endsWith = [](const std::string& s, const std::string& suffix) {
        return s.size() >= suffix.size() && s.compare(s.size() - suffix.size(), suffix.size(), suffix) == 0;
    };
    return host == "gitee.com" ||
           endsWith(host, ".gitee.com") ||
           host == "raw.giteeusercontent.com" ||
           endsWith(host, ".giteeusercontent.com") ||
           host == "github.com" ||
           host == "api.github.com" ||
           endsWith(host, ".github.com") ||
           endsWith(host, ".githubusercontent.com");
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
        if (manifestUrl.find("YOUR_OWNER") != std::string::npos || !trustedUpdateUrl(manifestUrl)) {
            result.ok = true;
            if (callback) callback(std::move(result));
            return;
        }

        std::vector<std::pair<std::string, std::string>> reqHeaders = {
            {"User-Agent", updateUserAgent()},
        };
        if (toLowerAscii(manifestUrl).find("api.github.com") != std::string::npos) {
            reqHeaders.push_back({"Accept", "application/vnd.github+json"});
        }
        SimpleHttpResponse response = winHttpRequestTrustedRedirects("GET", manifestUrl, reqHeaders, 25000);
        if (!response.ok || response.status < 200 || response.status >= 300) {
            if (manifestUrl == kManifestUrl) {
                SimpleHttpResponse apiResp = winHttpRequestTrustedRedirects("GET", kGiteeContentsFallbackUrl, {{"User-Agent", updateUserAgent()}}, 25000);
                if (apiResp.ok && apiResp.status >= 200 && apiResp.status < 300) {
                    try {
                        json apiDoc = json::parse(apiResp.body);
                        std::string b64 = apiDoc.value("content", "");
                        b64.erase(std::remove(b64.begin(), b64.end(), '\n'), b64.end());
                        b64.erase(std::remove(b64.begin(), b64.end(), '\r'), b64.end());
                        std::vector<uint8_t> decoded = base64Decode(b64);
                        if (!decoded.empty()) {
                            response.ok = true;
                            response.status = 200;
                            response.body.assign(reinterpret_cast<const char*>(decoded.data()), decoded.size());
                        }
                    } catch (...) {}
                }
            }
        }
        if (!response.ok || response.status < 200 || response.status >= 300) {
            if (!response.error.empty()) {
                result.error = response.error;
            } else if (response.status >= 500 && response.status < 600) {
                result.error = "Gitee 更新服务暂时不可用（HTTP " + std::to_string(response.status) + "），请稍后重试";
            } else {
                result.error = "无法读取 Gitee 更新清单（HTTP " + std::to_string(response.status) + "）";
            }
            if (callback) callback(std::move(result));
            return;
        }

        try {
            json doc = json::parse(response.body);
            // 1. GitHub Releases API format
            if (doc.contains("tag_name") && doc["tag_name"].is_string()) {
                std::string version = doc["tag_name"].get<std::string>();
                if (version.empty() || !isNewerVersion(version, currentVersion)) {
                    result.ok = true;
                    if (callback) callback(std::move(result));
                    return;
                }
                std::string installerUrl, installerName, sumsUrl;
                if (doc.contains("assets") && doc["assets"].is_array()) {
                    for (const auto& asset : doc["assets"]) {
                        std::string name = asset.value("name", "");
                        std::string dl = asset.value("browser_download_url", "");
                        std::string low = toLowerAscii(name);
                        if (low.find("sha256sums") != std::string::npos && trustedUpdateUrl(dl)) {
                            sumsUrl = dl;
                        } else if (low.size() > 4 && low.compare(low.size() - 4, 4, ".exe") == 0 && trustedUpdateUrl(dl)) {
                            if (installerUrl.empty() || low.find("setup") != std::string::npos) {
                                installerUrl = dl;
                                installerName = name;
                            }
                        }
                    }
                }
                if (installerUrl.empty()) {
                    result.ok = true;
                    if (callback) callback(std::move(result));
                    return;
                }
                if (sumsUrl.empty()) {
                    result.error = "GitHub Release 缺少 SHA256SUMS 校验文件";
                    if (callback) callback(std::move(result));
                    return;
                }
                SimpleHttpResponse sumsResp = winHttpRequestTrustedRedirects("GET", sumsUrl, {{"User-Agent", updateUserAgent()}}, 25000);
                std::string sha256 = (sumsResp.ok && sumsResp.status >= 200 && sumsResp.status < 300)
                    ? findSha256InSums(sumsResp.body, installerName)
                    : "";
                if (!validSha256(sha256)) {
                    result.error = "未能从 GitHub Release 读取安装包 SHA-256 校验值";
                    if (callback) callback(std::move(result));
                    return;
                }
                result.ok = true;
                result.available = true;
                result.info.version = version;
                result.info.releaseNotes = doc.value("body", "");
                result.info.installerUrl = installerUrl;
                result.info.sha256 = sha256;
                result.info.fileName = utf8ToWide(installerName);
                if (callback) callback(std::move(result));
                return;
            }

            // 2. Legacy custom manifest JSON fallback
            std::string version = doc.value("version", "");
            if (version.empty() || !isNewerVersion(version, currentVersion)) {
                result.ok = true;
                if (callback) callback(std::move(result));
                return;
            }

            json platforms = doc.value("platforms", json::object());
            if (!platforms.is_object() || !platforms.contains(kCurrentPlatform) || !platforms[kCurrentPlatform].is_object()) {
                result.error = "已发布新版本 " + version + "，但暂未包含 Windows 安装包";
                if (callback) callback(std::move(result));
                return;
            }
            json target = platforms[kCurrentPlatform];
            std::string installerUrl = target.value("url", target.value("installerUrl", ""));
            if (!trustedUpdateUrl(installerUrl)) {
                result.error = "更新包地址不受信任";
                if (callback) callback(std::move(result));
                return;
            }

            std::string sha256 = target.value("sha256", "");
            if (!validSha256(sha256)) {
                result.ok = false;
                result.available = false;
                result.error = "更新清单缺少有效的 SHA-256";
                if (callback) callback(std::move(result));
                return;
            }

            result.ok = true;
            result.available = true;
            result.info.version = version;
            result.info.releaseNotes = doc.value("releaseNotes", doc.value("notes", ""));
            result.info.installerUrl = installerUrl;
            result.info.sha256 = sha256;
            result.info.fileName = utf8ToWide(target.value("fileName", ""));
        } catch (...) {
            result.error = "更新清单格式无效";
        }
        if (callback) callback(std::move(result));
    }).detach();
}

void UpdateManager::downloadAsync(const UpdateInfo& info, DownloadCallback callback) {
    std::thread([info, callback = std::move(callback)]() mutable {
        if (!trustedUpdateUrl(info.installerUrl)) {
            if (callback) callback(false, {}, "更新包地址不受信任");
            return;
        }
        if (!validSha256(info.sha256)) {
            if (callback) callback(false, {}, "更新清单缺少有效的 SHA-256");
            return;
        }

        std::wstring updateDir = joinPath(getAppDataDir(), L"updates");
        ensureDir(updateDir);
        std::wstring path = joinPath(updateDir, targetFileName(info));
        std::string dlErr;
        if (!streamDownloadWithSha256(info.installerUrl, path, info.sha256, dlErr)) {
            if (callback) callback(false, {}, dlErr.empty() ? "下载更新包失败" : dlErr);
            return;
        }
        if (callback) callback(true, path, {});
    }).detach();
}

} // namespace ft
