#include "LocalServer.h"
#include "Common.h"
#include "CookieStore.h"
#include "StorageLogic.h"
#include "StorageManager.h"

#include <ws2tcpip.h>
#include <winhttp.h>
#include <objbase.h>
#include <nlohmann/json.hpp>
#include <algorithm>
#include <cctype>
#include <cstdio>
#include <functional>
#include <bcrypt.h>
#include <mutex>
#include <sstream>
#include <vector>

using json = nlohmann::json;

namespace ft {

static std::string generateLocalAuthToken() {
    unsigned char bytes[32]{};
    if (BCryptGenRandom(nullptr, bytes, sizeof(bytes), BCRYPT_USE_SYSTEM_PREFERRED_RNG) != 0) {
        GUID g1{};
        GUID g2{};
        if (SUCCEEDED(CoCreateGuid(&g1)) && SUCCEEDED(CoCreateGuid(&g2))) {
            memcpy(bytes, &g1, 16);
            memcpy(bytes + 16, &g2, 16);
        }
    }
    char hex[65]{};
    for (size_t i = 0; i < sizeof(bytes); ++i) {
        std::snprintf(hex + i * 2, 3, "%02x", bytes[i]);
    }
    return std::string(hex, 64);
}

LocalServer::LocalServer(std::wstring webRoot)
    : webRoot_(std::move(webRoot)), authToken_(generateLocalAuthToken()) {}

bool LocalServer::isAuthorized(const HttpRequest& req, const std::string& query, bool allowQueryToken) const {
    if (auto it = req.headers.find("x-feitian-token"); it != req.headers.end()) {
        if (timingSafeTokenEquals(authToken_, trimAscii(it->second))) return true;
    }
    if (auto it = req.headers.find("authorization"); it != req.headers.end()) {
        std::string trimmed = trimAscii(it->second);
        if (trimmed.size() > 7 && toLowerAscii(trimmed.substr(0, 7)) == "bearer ") {
            if (timingSafeTokenEquals(authToken_, trimAscii(trimmed.substr(7)))) return true;
        }
    }
    if (allowQueryToken) {
        std::string qTok = urlDecode(queryParam(query, "token"));
        if (timingSafeTokenEquals(authToken_, qTok)) return true;
    }
    return false;
}

LocalServer::~LocalServer() {
    stop();
}

bool LocalServer::start(uint16_t& outPort, std::string& outError) {
    WSADATA wsa{};
    if (WSAStartup(MAKEWORD(2, 2), &wsa) != 0) {
        outError = "WSAStartup failed";
        return false;
    }
    wsaStarted_ = true;

    SOCKET sock = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
    if (sock == INVALID_SOCKET) {
        outError = "socket failed";
        return false;
    }

    int yes = 1;
    setsockopt(sock, SOL_SOCKET, SO_REUSEADDR, reinterpret_cast<const char*>(&yes), sizeof(yes));

    sockaddr_in addr{};
    addr.sin_family = AF_INET;
    addr.sin_port = 0;
    addr.sin_addr.s_addr = htonl(INADDR_LOOPBACK);

    if (bind(sock, reinterpret_cast<sockaddr*>(&addr), sizeof(addr)) == SOCKET_ERROR) {
        closesocket(sock);
        outError = "bind failed";
        return false;
    }
    if (listen(sock, 64) == SOCKET_ERROR) {
        closesocket(sock);
        outError = "listen failed";
        return false;
    }

    sockaddr_in bound{};
    int len = sizeof(bound);
    if (getsockname(sock, reinterpret_cast<sockaddr*>(&bound), &len) == SOCKET_ERROR) {
        closesocket(sock);
        outError = "getsockname failed";
        return false;
    }

    listenSock_ = sock;
    port_ = ntohs(bound.sin_port);
    outPort = port_;
    running_ = true;

    acceptThread_ = std::thread([this]() { acceptLoop(); });
    return true;
}

void LocalServer::stop() {
    bool wasRunning = running_.exchange(false);
    if (listenSock_ != INVALID_SOCKET) {
        closesocket(listenSock_);
        listenSock_ = INVALID_SOCKET;
    }
    if (wasRunning && acceptThread_.joinable()) {
        acceptThread_.join();
    }
    stopPreloadCache();
    {
        std::unique_lock<std::mutex> lk(workersMu_);
        workersCv_.wait(lk, [this]() { return activeWorkers_ == 0; });
    }
    if (wsaStarted_) {
        WSACleanup();
        wsaStarted_ = false;
    }
}

void LocalServer::acceptLoop() {
    while (running_) {
        sockaddr_in clientAddr{};
        int clientLen = sizeof(clientAddr);
        SOCKET client = accept(listenSock_, reinterpret_cast<sockaddr*>(&clientAddr), &clientLen);
        if (client == INVALID_SOCKET) {
            if (!running_) break;
            continue;
        }
        int noDelay = 1;
        setsockopt(client, IPPROTO_TCP, TCP_NODELAY, reinterpret_cast<const char*>(&noDelay), sizeof(noDelay));
        DWORD sndTimeoutMs = 30000;
        setsockopt(client, SOL_SOCKET, SO_SNDTIMEO, reinterpret_cast<const char*>(&sndTimeoutMs), sizeof(sndTimeoutMs));
        {
            std::lock_guard<std::mutex> lk(workersMu_);
            ++activeWorkers_;
        }
        std::thread([this, client]() {
            handleClient(client);
            std::lock_guard<std::mutex> lk(workersMu_);
            if (activeWorkers_ > 0) --activeWorkers_;
            if (activeWorkers_ == 0) workersCv_.notify_all();
        }).detach();
    }
}

void LocalServer::handleClient(SOCKET s) {
    HttpRequest req;
    if (readHttpRequest(s, req)) {
        bool isHead = (req.method == "HEAD");
        if (req.payloadTooLarge) {
            StorageManager::shared().appendDiagnosticLog("WARN", "http", "Rejected oversized request body (>32MB)");
            sendJson(s, 413, R"({"error":"请求体超过 32 MB 上限","errorCode":"payload_too_large"})", isHead);
        } else {
            std::string path = req.target;
            std::string query;
            size_t qpos = req.target.find('?');
            if (qpos != std::string::npos) {
                path = req.target.substr(0, qpos);
                query = req.target.substr(qpos + 1);
            }

            if (path == "/api" || path.rfind("/api/", 0) == 0) {
                if (!isAuthorized(req, query, false)) {
                    sendJson(s, 403, R"({"error":"未授权的本地请求","errorCode":"unauthorized_local"})", isHead);
                } else {
                    handleApiProxy(s, req, path, query);
                }
            } else if (path == "/media" || path == "/media.mp4" || path == "/media.m3u8") {
                if (!isAuthorized(req, query, true)) {
                    sendJson(s, 403, R"({"error":"未授权的本地请求","errorCode":"unauthorized_local"})", isHead);
                } else {
                    handleMediaStream(s, req, path, query);
                }
            } else if (path.rfind("/local/", 0) == 0) {
                bool allowQueryToken = path.rfind("/local/note-image/", 0) == 0 || path.rfind("/local/offline-video/", 0) == 0;
                if (!isAuthorized(req, query, allowQueryToken)) {
                    sendJson(s, 403, R"({"error":"未授权的本地请求","errorCode":"unauthorized_local"})", isHead);
                } else {
                    handleLocalApi(s, req, path, query);
                }
            } else {
                handleStatic(s, path, isHead);
            }
        }
    }
    shutdown(s, SD_SEND);
    closesocket(s);
}

bool LocalServer::readHttpRequest(SOCKET s, HttpRequest& outReq) {
    DWORD timeout = 15000;
    setsockopt(s, SOL_SOCKET, SO_RCVTIMEO, reinterpret_cast<const char*>(&timeout), sizeof(timeout));

    std::string buf;
    buf.reserve(4096);
    char temp[16384];
    size_t headerEnd = std::string::npos;

    while (headerEnd == std::string::npos) {
        int n = recv(s, temp, sizeof(temp), 0);
        if (n <= 0) return false;
        buf.append(temp, static_cast<size_t>(n));
        headerEnd = buf.find("\r\n\r\n");
        if (buf.size() > 1024 * 1024) return false;
    }

    std::string headerPart = buf.substr(0, headerEnd);
    outReq.body = buf.substr(headerEnd + 4);

    size_t lineStart = 0;
    bool firstLine = true;
    while (lineStart <= headerPart.size()) {
        size_t crlf = headerPart.find("\r\n", lineStart);
        std::string line = headerPart.substr(lineStart, crlf == std::string::npos ? std::string::npos : crlf - lineStart);
        if (firstLine) {
            firstLine = false;
            size_t sp1 = line.find(' ');
            if (sp1 == std::string::npos) return false;
            size_t sp2 = line.find(' ', sp1 + 1);
            if (sp2 == std::string::npos) return false;
            outReq.method = line.substr(0, sp1);
            std::transform(outReq.method.begin(), outReq.method.end(), outReq.method.begin(), [](unsigned char c) {
                return static_cast<char>(std::toupper(c));
            });
            outReq.target = line.substr(sp1 + 1, sp2 - sp1 - 1);
        } else {
            size_t colon = line.find(':');
            if (colon != std::string::npos) {
                std::string k = toLowerAscii(trimAscii(line.substr(0, colon)));
                std::string v = trimAscii(line.substr(colon + 1));
                outReq.headers[k] = v;
            }
        }
        if (crlf == std::string::npos) break;
        lineStart = crlf + 2;
    }

    if (auto teIt = outReq.headers.find("transfer-encoding"); teIt != outReq.headers.end()) {
        if (toLowerAscii(teIt->second).find("chunked") != std::string::npos) {
            return false;
        }
    }
    if (auto it = outReq.headers.find("content-length"); it != outReq.headers.end()) {
        std::string rawCl = trimAscii(it->second);
        if (!rawCl.empty()) {
            bool allDigits = std::all_of(rawCl.begin(), rawCl.end(), [](unsigned char c) { return std::isdigit(c) != 0; });
            if (!allDigits) {
                return false;
            }
            size_t cl = 0;
            try {
                cl = static_cast<size_t>(std::stoull(rawCl));
            } catch (...) {
                outReq.payloadTooLarge = true;
                outReq.body.clear();
                return true;
            }
            if (!isBodyLengthAllowed(cl)) {
                outReq.payloadTooLarge = true;
                outReq.body.clear();
                return true;
            }
            if (outReq.body.size() > kMaxLocalRequestBodyBytes) {
                outReq.payloadTooLarge = true;
                outReq.body.clear();
                return true;
            }
            while (outReq.body.size() < cl) {
                int toRecv = static_cast<int>(std::min(sizeof(temp), cl - outReq.body.size()));
                int n = recv(s, temp, toRecv, 0);
                if (n <= 0) return false;
                outReq.body.append(temp, static_cast<size_t>(n));
            }
            if (outReq.body.size() > cl) outReq.body.resize(cl);
        }
    }
    if (!isBodyLengthAllowed(outReq.body.size())) {
        outReq.payloadTooLarge = true;
        outReq.body.clear();
    }

    return true;
}

// MARK: - /api/* proxy
void LocalServer::handleApiProxy(SOCKET s, const HttpRequest& req, const std::string& path, const std::string& query) {
    bool isHead = (req.method == "HEAD");
    std::string subPath = path.substr(4);
    std::string targetUrl = "https://ft.nuaa.edu.cn/jy-application-resourcemanage" + subPath;
    if (!query.empty()) targetUrl += "?" + query;

    std::vector<std::pair<std::string, std::string>> headers = {
        {"Referer", "https://ft.nuaa.edu.cn/jy-application-resourcemanage-ui/"},
        {"Origin", "https://ft.nuaa.edu.cn"},
    };
    if (auto it = req.headers.find("accept"); it != req.headers.end()) {
        headers.emplace_back("Accept", it->second);
    } else {
        headers.emplace_back("Accept", "application/json");
    }
    if (auto it = req.headers.find("content-type"); it != req.headers.end()) {
        headers.emplace_back("Content-Type", it->second);
    }
    std::string cookie = CookieStore::shared().headerForUrl("ft.nuaa.edu.cn", "/jy-application-resourcemanage" + subPath, true);
    if (!cookie.empty()) {
        headers.emplace_back("Cookie", cookie);
    }

    std::string sendBody = (req.method != "GET" && req.method != "HEAD") ? req.body : "";
    SimpleHttpResponse res = winHttpRequest(req.method, targetUrl, headers, sendBody, true, 25000);
    if (!res.ok) {
        StorageManager::shared().appendDiagnosticLog("ERROR", "api-proxy", req.method + " " + path + " failed: " + res.error);
        sendJson(s, 502, json({{"error", res.error}}).dump(), isHead);
        return;
    }

    if (!res.setCookies.empty()) {
        CookieStore::shared().updateFromSetCookieHeaders("ft.nuaa.edu.cn", res.setCookies);
    }

    if (res.status >= 300 && res.status <= 399) {
        std::string locLow = toLowerAscii(res.location);
        if (locLow.find("authserver") != std::string::npos || locLow.find("login") != std::string::npos) {
            sendJson(s, 401, R"({"authRequired":true})", isHead);
            return;
        }
    }
    if (res.status == 401) {
        sendJson(s, 401, R"({"authRequired":true})", isHead);
        return;
    }

    std::string ct = res.contentType.empty() ? "application/json; charset=utf-8" : res.contentType;
    sendRaw(s, res.status, ct, res.body, isHead);
}

// MARK: - Lightweight chunked read-ahead cache for online MP4 streaming
namespace {
struct PreloadChunkInfo {
    std::wstring path;
    int64_t size = 0;
    uint64_t lastAccessTick = 0;
};

struct PreloadStreamMeta {
    std::string url;
    std::string key;
    int64_t totalLength = 0;
    std::string contentType = "video/mp4";
    int64_t anchorOffset = 0;
    std::map<int64_t, PreloadChunkInfo> chunks;
};

class WinMediaPreloadCache {
public:
    static constexpr int64_t kChunkSize = 2 * 1024 * 1024;
    static constexpr int64_t kReadAheadBytes = 64 * 1024 * 1024;
    static constexpr int64_t kMaxTotalBytes = 512 * 1024 * 1024;
    static constexpr int64_t kMaxServeSpanBytes = 4 * 1024 * 1024;

    static WinMediaPreloadCache& shared() {
        static WinMediaPreloadCache inst;
        return inst;
    }

    static bool parseByteRange(const std::string& header, int64_t& outStart, bool& outHasEnd, int64_t& outEnd) {
        outStart = 0;
        outHasEnd = false;
        outEnd = 0;
        std::string lower = toLowerAscii(header);
        if (lower.rfind("bytes=", 0) != 0) return false;
        std::string spec = header.substr(6);
        if (spec.find(',') != std::string::npos) return false;
        auto dash = spec.find('-');
        if (dash == std::string::npos) return false;
        std::string sPart = spec.substr(0, dash);
        std::string ePart = spec.substr(dash + 1);
        if (sPart.empty()) return false;
        try {
            outStart = std::stoll(sPart);
            if (outStart < 0) return false;
            if (!ePart.empty()) {
                outEnd = std::stoll(ePart);
                if (outEnd < outStart) return false;
                outHasEnd = true;
            }
            return true;
        } catch (...) {
            return false;
        }
    }

    void configure(const std::vector<std::string>& urls, bool enabled) {
        {
            std::lock_guard<std::mutex> lk(mu_);
            enabled_ = enabled;
            activeKeys_.clear();
            if (enabled) {
                for (const auto& u : urls) {
                    std::string k = keyFor(u);
                    if (std::find(activeKeys_.begin(), activeKeys_.end(), k) == activeKeys_.end()) {
                        activeKeys_.push_back(k);
                    }
                    auto& meta = streams_[k];
                    meta.url = u;
                    meta.key = k;
                }
            }
        }
        if (enabled) ensureWorkerRunning();
    }

    void notePlaybackRead(const std::string& url, int64_t offset) {
        bool wake = false;
        {
            std::lock_guard<std::mutex> lk(mu_);
            std::string k = keyFor(url);
            auto& meta = streams_[k];
            meta.url = url;
            meta.key = k;
            meta.anchorOffset = (offset > 0) ? offset : 0;
            wake = enabled_ && std::find(activeKeys_.begin(), activeKeys_.end(), k) != activeKeys_.end();
        }
        if (wake) ensureWorkerRunning();
    }

    void updateMetadata(const std::string& url, int64_t totalLen, const std::string& ct) {
        if (totalLen <= 0) return;
        bool wake = false;
        {
            std::lock_guard<std::mutex> lk(mu_);
            std::string k = keyFor(url);
            auto& meta = streams_[k];
            meta.url = url;
            meta.key = k;
            meta.totalLength = totalLen;
            if (!ct.empty()) meta.contentType = ct;
            wake = enabled_ && std::find(activeKeys_.begin(), activeKeys_.end(), k) != activeKeys_.end();
        }
        if (wake) ensureWorkerRunning();
    }

    bool serveCachedRange(
        SOCKET s,
        const std::string& url,
        int64_t start,
        bool hasEnd,
        int64_t reqEnd,
        const std::function<bool(SOCKET, const void*, size_t)>& sendAllFn
    ) {
        if (start < 0) return false;
        struct Slice { std::wstring path; int64_t offset; int64_t len; };
        std::vector<Slice> slices;
        int64_t totalLen = 0;
        std::string ct = "video/mp4";
        uint64_t nowTick = GetTickCount64();
        {
            std::lock_guard<std::mutex> lk(mu_);
            auto it = streams_.find(keyFor(url));
            if (it == streams_.end() || it->second.totalLength <= 0 || start >= it->second.totalLength) return false;
            auto& meta = it->second;
            totalLen = meta.totalLength;
            ct = meta.contentType;
            int64_t maxEnd = totalLen - 1;
            if (hasEnd && reqEnd < maxEnd) maxEnd = reqEnd;
            if (start + kMaxServeSpanBytes - 1 < maxEnd) maxEnd = start + kMaxServeSpanBytes - 1;
            int64_t cursor = start;
            while (cursor <= maxEnd) {
                int64_t idx = cursor / kChunkSize;
                auto cit = meta.chunks.find(idx);
                if (cit == meta.chunks.end()) break;
                int64_t chunkStart = idx * kChunkSize;
                int64_t chunkEnd = chunkStart + cit->second.size - 1;
                if (cursor < chunkStart || cursor > chunkEnd) break;
                int64_t takeEnd = (chunkEnd < maxEnd) ? chunkEnd : maxEnd;
                cit->second.lastAccessTick = nowTick;
                slices.push_back({cit->second.path, cursor - chunkStart, takeEnd - cursor + 1});
                cursor = takeEnd + 1;
            }
        }
        if (slices.empty()) return false;
        int64_t serveLen = 0;
        for (const auto& sl : slices) serveLen += sl.len;
        int64_t serveEnd = start + serveLen - 1;
        std::ostringstream oss;
        oss << "HTTP/1.1 206 Partial Content\r\n"
            << "Content-Type: " << ct << "\r\n"
            << "Content-Length: " << serveLen << "\r\n"
            << "Content-Range: bytes " << start << "-" << serveEnd << "/" << totalLen << "\r\n"
            << "Accept-Ranges: bytes\r\n"
            << "Cache-Control: no-store\r\n"
            << "Connection: close\r\n\r\n";
        std::string hdr = oss.str();
        if (!sendAllFn(s, hdr.data(), hdr.size())) return true;
        std::vector<char> buf(64 * 1024);
        for (const auto& sl : slices) {
            HANDLE h = CreateFileW(sl.path.c_str(), GENERIC_READ, FILE_SHARE_READ, nullptr, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr);
            if (h == INVALID_HANDLE_VALUE) break;
            LARGE_INTEGER pos{};
            pos.QuadPart = sl.offset;
            SetFilePointerEx(h, pos, nullptr, FILE_BEGIN);
            int64_t rem = sl.len;
            while (rem > 0) {
                DWORD want = static_cast<DWORD>(rem < static_cast<int64_t>(buf.size()) ? rem : static_cast<int64_t>(buf.size()));
                DWORD got = 0;
                if (!ReadFile(h, buf.data(), want, &got, nullptr) || got == 0) break;
                if (!sendAllFn(s, buf.data(), got)) {
                    CloseHandle(h);
                    return true;
                }
                rem -= got;
            }
            CloseHandle(h);
        }
        return true;
    }

    json statusFor(const std::string& url) {
        std::lock_guard<std::mutex> lk(mu_);
        auto it = streams_.find(keyFor(url));
        if (it == streams_.end()) {
            return {{"totalBytes", 0}, {"contiguousEndBytes", 0}, {"cachedBytes", 0}, {"active", false}};
        }
        const auto& meta = it->second;
        int64_t cached = 0;
        for (const auto& kv : meta.chunks) cached += kv.second.size;
        int64_t contEnd = meta.anchorOffset;
        if (meta.totalLength > 0) {
            int64_t idx = (meta.anchorOffset > 0) ? (meta.anchorOffset / kChunkSize) : 0;
            while (true) {
                auto cit = meta.chunks.find(idx);
                if (cit == meta.chunks.end()) break;
                int64_t chunkEnd = idx * kChunkSize + cit->second.size;
                if (chunkEnd > contEnd) contEnd = chunkEnd;
                if (chunkEnd >= meta.totalLength) {
                    contEnd = meta.totalLength;
                    break;
                }
                ++idx;
            }
        }
        bool active = enabled_ && std::find(activeKeys_.begin(), activeKeys_.end(), meta.key) != activeKeys_.end();
        return {
            {"totalBytes", meta.totalLength},
            {"contiguousEndBytes", (contEnd < meta.totalLength) ? contEnd : meta.totalLength},
            {"cachedBytes", cached},
            {"active", active},
        };
    }

    void clearAll() {
        std::lock_guard<std::mutex> lk(mu_);
        ++epoch_;
        enabled_ = false;
        activeKeys_.clear();
        for (const auto& s : streams_) {
            for (const auto& c : s.second.chunks) {
                DeleteFileW(c.second.path.c_str());
            }
        }
        streams_.clear();
        totalCachedBytes_ = 0;
    }

private:
    WinMediaPreloadCache() {
        wchar_t tmp[MAX_PATH];
        DWORD n = GetTempPathW(MAX_PATH, tmp);
        cacheDir_ = (n > 0 ? std::wstring(tmp) : L".\\") + L"FeitianClassroomPreload";
        CreateDirectoryW(cacheDir_.c_str(), nullptr);
    }

    static std::string keyFor(const std::string& url) {
        // Dual 64-bit FNV-1a digest for fixed-length safe cache filenames
        uint64_t h1 = 14695981039346656037ULL;
        uint64_t h2 = 1099511628211ULL ^ 0x9e3779b97f4a7c15ULL;
        for (unsigned char ch : url) {
            h1 ^= ch;
            h1 *= 1099511628211ULL;
            h2 ^= static_cast<uint64_t>(ch) + 0x9e3779b97f4a7c15ULL + (h2 << 6) + (h2 >> 2);
        }
        char buf[33];
        std::snprintf(buf, sizeof(buf), "%016llx%016llx",
                      static_cast<unsigned long long>(h1),
                      static_cast<unsigned long long>(h2));
        return std::string(buf);
    }

    void ensureWorkerRunning() {
        std::lock_guard<std::mutex> lk(mu_);
        if (workerActive_) return;
        workerActive_ = true;
        std::thread([this]() { runWorker(); }).detach();
    }

    void evictIfNeededLocked(const std::string& protectKey, int64_t protectIdx) {
        if (totalCachedBytes_ <= kMaxTotalBytes) return;
        struct Item { std::string key; int64_t idx; uint64_t tick; int64_t size; std::wstring path; };
        std::vector<Item> all;
        for (const auto& skv : streams_) {
            for (const auto& ckv : skv.second.chunks) {
                if (skv.first == protectKey && ckv.first == protectIdx) continue;
                all.push_back({skv.first, ckv.first, ckv.second.lastAccessTick, ckv.second.size, ckv.second.path});
            }
        }
        std::sort(all.begin(), all.end(), [](const Item& a, const Item& b) { return a.tick < b.tick; });
        for (const auto& item : all) {
            if (totalCachedBytes_ <= kMaxTotalBytes) break;
            DeleteFileW(item.path.c_str());
            streams_[item.key].chunks.erase(item.idx);
            totalCachedBytes_ = (totalCachedBytes_ > item.size) ? (totalCachedBytes_ - item.size) : 0;
        }
    }

    void runWorker() {
        for (;;) {
            std::string url, key;
            int64_t chunkIdx = 0, start = 0, end = 0;
            uint64_t curEpoch = 0;
            {
                std::lock_guard<std::mutex> lk(mu_);
                if (!enabled_) {
                    workerActive_ = false;
                    return;
                }
                curEpoch = epoch_;
                bool found = false;
                for (const auto& k : activeKeys_) {
                    auto it = streams_.find(k);
                    if (it == streams_.end() || it->second.totalLength <= 0) continue;
                    const auto& meta = it->second;
                    int64_t firstIdx = (meta.anchorOffset > 0) ? (meta.anchorOffset / kChunkSize) : 0;
                    int64_t horizon = meta.anchorOffset + kReadAheadBytes - 1;
                    if (horizon >= meta.totalLength) horizon = meta.totalLength - 1;
                    int64_t lastIdx = (horizon / kChunkSize > firstIdx) ? (horizon / kChunkSize) : firstIdx;
                    for (int64_t idx = firstIdx; idx <= lastIdx; ++idx) {
                        if (meta.chunks.find(idx) == meta.chunks.end()) {
                            url = meta.url;
                            key = k;
                            chunkIdx = idx;
                            start = idx * kChunkSize;
                            end = start + kChunkSize - 1;
                            if (end >= meta.totalLength) end = meta.totalLength - 1;
                            found = true;
                            break;
                        }
                    }
                    if (found) break;
                }
                if (!found) {
                    workerActive_ = false;
                    return;
                }
            }

            ParsedUrl parsed = parseHttpUrl(url);
            if (!parsed.valid || !isAllowedNuaaHost(parsed.host)) {
                std::lock_guard<std::mutex> lk(mu_);
                workerActive_ = false;
                return;
            }
            int64_t expectedLen = end - start + 1;
            std::wstring dest = cacheDir_ + L"\\" + utf8ToWide(key + "_" + std::to_string(chunkIdx) + ".chk");
            std::wstring hdrs = L"Referer: https://ft.nuaa.edu.cn/\r\nRange: bytes=" + std::to_wstring(start) + L"-" + std::to_wstring(end) + L"\r\n";
            std::string cookie = CookieStore::shared().headerForUrl(parsed.host, parsed.pathAndQuery, parsed.isHttps);
            if (!cookie.empty()) hdrs += L"Cookie: " + utf8ToWide(cookie) + L"\r\n";

            bool ok = false;
            HINTERNET hSession = WinHttpOpen(browserUserAgent(), WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY, WINHTTP_NO_PROXY_NAME, WINHTTP_NO_PROXY_BYPASS, 0);
            if (hSession) {
                WinHttpSetTimeouts(hSession, 15000, 15000, 15000, 30000);
                HINTERNET hConnect = WinHttpConnect(hSession, utf8ToWide(parsed.host).c_str(), parsed.port, 0);
                if (hConnect) {
                    DWORD flags = parsed.isHttps ? WINHTTP_FLAG_SECURE : 0;
                    HINTERNET hReq = WinHttpOpenRequest(hConnect, L"GET", utf8ToWide(parsed.pathAndQuery).c_str(), nullptr, WINHTTP_NO_REFERER, WINHTTP_DEFAULT_ACCEPT_TYPES, flags);
                    if (hReq) {
                        DWORD disableFlags = WINHTTP_DISABLE_COOKIES | WINHTTP_DISABLE_REDIRECTS;
                        WinHttpSetOption(hReq, WINHTTP_OPTION_DISABLE_FEATURE, &disableFlags, sizeof(disableFlags));
                        if (WinHttpSendRequest(hReq, hdrs.c_str(), static_cast<DWORD>(-1L), WINHTTP_NO_REQUEST_DATA, 0, 0, 0) &&
                            WinHttpReceiveResponse(hReq, nullptr)) {
                            DWORD status = 0, stLen = sizeof(status);
                            WinHttpQueryHeaders(hReq, WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER, WINHTTP_HEADER_NAME_BY_INDEX, &status, &stLen, WINHTTP_NO_HEADER_INDEX);
                            DWORD ctLen = 0;
                            WinHttpQueryHeaders(hReq, WINHTTP_QUERY_CONTENT_TYPE, WINHTTP_HEADER_NAME_BY_INDEX, nullptr, &ctLen, WINHTTP_NO_HEADER_INDEX);
                            std::string chunkCt;
                            if (GetLastError() == ERROR_INSUFFICIENT_BUFFER && ctLen > 0) {
                                std::wstring buf(ctLen / sizeof(wchar_t), L'\0');
                                if (WinHttpQueryHeaders(hReq, WINHTTP_QUERY_CONTENT_TYPE, WINHTTP_HEADER_NAME_BY_INDEX, buf.data(), &ctLen, WINHTTP_NO_HEADER_INDEX)) {
                                    while (!buf.empty() && buf.back() == L'\0') buf.pop_back();
                                    chunkCt = toLowerAscii(wideToUtf8(buf));
                                }
                            }
                            bool validCt = chunkCt.find("text/html") == std::string::npos && chunkCt.find("mpegurl") == std::string::npos;
                            bool validRange = (status == 206);
                            if (status == 206) {
                                DWORD crLen = 0;
                                WinHttpQueryHeaders(hReq, WINHTTP_QUERY_CONTENT_RANGE, WINHTTP_HEADER_NAME_BY_INDEX, nullptr, &crLen, WINHTTP_NO_HEADER_INDEX);
                                if (GetLastError() == ERROR_INSUFFICIENT_BUFFER && crLen > 0) {
                                    std::wstring buf(crLen / sizeof(wchar_t), L'\0');
                                    if (WinHttpQueryHeaders(hReq, WINHTTP_QUERY_CONTENT_RANGE, WINHTTP_HEADER_NAME_BY_INDEX, buf.data(), &crLen, WINHTTP_NO_HEADER_INDEX)) {
                                        while (!buf.empty() && buf.back() == L'\0') buf.pop_back();
                                        std::string cr = toLowerAscii(wideToUtf8(buf));
                                        validRange = cr.rfind("bytes " + std::to_string(start) + "-", 0) == 0;
                                    }
                                }
                            }
                            if (validCt && validRange) {
                                HANDLE hFile = CreateFileW(dest.c_str(), GENERIC_WRITE, 0, nullptr, CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, nullptr);
                                if (hFile != INVALID_HANDLE_VALUE) {
                                    std::vector<char> buf(64 * 1024);
                                    int64_t written = 0;
                                    for (;;) {
                                        DWORD got = 0;
                                        if (!WinHttpReadData(hReq, buf.data(), static_cast<DWORD>(buf.size()), &got) || got == 0) break;
                                        DWORD put = 0;
                                        if (!WriteFile(hFile, buf.data(), got, &put, nullptr) || put != got) break;
                                        written += put;
                                    }
                                    CloseHandle(hFile);
                                    if (written == expectedLen) ok = true;
                                    else DeleteFileW(dest.c_str());
                                }
                            }
                        }
                        WinHttpCloseHandle(hReq);
                    }
                    WinHttpCloseHandle(hConnect);
                }
                WinHttpCloseHandle(hSession);
            }

            std::lock_guard<std::mutex> lk(mu_);
            if (ok && curEpoch == epoch_ && streams_.count(key)) {
                auto& chunks = streams_[key].chunks;
                if (auto old = chunks.find(chunkIdx); old != chunks.end()) {
                    totalCachedBytes_ = (totalCachedBytes_ > old->second.size) ? (totalCachedBytes_ - old->second.size) : 0;
                }
                chunks[chunkIdx] = {dest, expectedLen, GetTickCount64()};
                totalCachedBytes_ += expectedLen;
                evictIfNeededLocked(key, chunkIdx);
            } else {
                DeleteFileW(dest.c_str());
                workerActive_ = false;
                return;
            }
        }
    }

    std::mutex mu_;
    std::wstring cacheDir_;
    bool enabled_ = false;
    bool workerActive_ = false;
    uint64_t epoch_ = 0;
    std::vector<std::string> activeKeys_;
    std::map<std::string, PreloadStreamMeta> streams_;
    int64_t totalCachedBytes_ = 0;
};
} // namespace

void LocalServer::stopPreloadCache() {
    WinMediaPreloadCache::shared().clearAll();
}

// MARK: - /media?url=... streaming Range proxy
static std::string normalizeMediaContentTypeWin(const std::string& raw, const std::string& upstreamPath, const std::string& requestPath) {
    std::string trimmed = trimAscii(raw);
    std::string low = toLowerAscii(trimmed);
    if (trimmed.empty() || low == "application/octet-stream" || low.rfind("application/octet-stream;", 0) == 0) {
        std::string upLow = toLowerAscii(upstreamPath);
        std::string reqLow = toLowerAscii(requestPath);
        bool isHls = (upLow.find(".m3u8") != std::string::npos) || (reqLow.size() >= 5 && reqLow.compare(reqLow.size() - 5, 5, ".m3u8") == 0);
        return isHls ? "application/vnd.apple.mpegurl" : "video/mp4";
    }
    return trimmed;
}

void LocalServer::handleMediaStream(SOCKET s, const HttpRequest& req, const std::string& requestPath, const std::string& query) {
    bool isHead = (req.method == "HEAD");
    bool isPreview = (queryParam(query, "preview") == "1");
    std::string rawEnc = queryParam(query, "url");
    std::string decoded = urlDecode(rawEnc);
    ParsedUrl parsed = parseHttpUrl(decoded);
    if (!parsed.valid || !isAllowedNuaaHost(parsed.host)) {
        sendJson(s, 403, R"({"error":"disallowed media url"})", isHead);
        return;
    }

    std::string rangeHdr;
    if (auto it = req.headers.find("range"); it != req.headers.end()) {
        rangeHdr = it->second;
    }
    if (!isHead) {
        int64_t rStart = 0, rEnd = 0;
        bool hasEnd = false;
        bool okRange = WinMediaPreloadCache::parseByteRange(rangeHdr, rStart, hasEnd, rEnd);
        if (!isPreview) {
            WinMediaPreloadCache::shared().notePlaybackRead(decoded, okRange ? rStart : 0);
        }
        if (okRange && WinMediaPreloadCache::shared().serveCachedRange(
                s, decoded, rStart, hasEnd, rEnd,
                [](SOCKET sock, const void* data, size_t len) { return LocalServer::sendAll(sock, data, len); })) {
            return;
        }
    }

    HINTERNET hSession = nullptr;
    HINTERNET hConnect = nullptr;
    HINTERNET hReq = nullptr;
    std::wstring hdrs = L"Referer: https://ft.nuaa.edu.cn/\r\n";
    if (auto it = req.headers.find("range"); it != req.headers.end()) {
        hdrs += L"Range: " + utf8ToWide(it->second) + L"\r\n";
    }
    std::string cookie = CookieStore::shared().headerForUrl(parsed.host, parsed.pathAndQuery, parsed.isHttps);
    if (!cookie.empty()) {
        hdrs += L"Cookie: " + utf8ToWide(cookie) + L"\r\n";
    }

    bool connected = false;
    for (DWORD accessType : {static_cast<DWORD>(WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY), static_cast<DWORD>(WINHTTP_ACCESS_TYPE_NO_PROXY)}) {
        hSession = WinHttpOpen(browserUserAgent(), accessType, WINHTTP_NO_PROXY_NAME, WINHTTP_NO_PROXY_BYPASS, 0);
        if (!hSession) continue;
        WinHttpSetTimeouts(hSession, 30000, 30000, 30000, 60000);

        hConnect = WinHttpConnect(hSession, utf8ToWide(parsed.host).c_str(), parsed.port, 0);
        if (!hConnect) {
            WinHttpCloseHandle(hSession);
            hSession = nullptr;
            continue;
        }

        DWORD flags = parsed.isHttps ? WINHTTP_FLAG_SECURE : 0;
        hReq = WinHttpOpenRequest(hConnect, isHead ? L"HEAD" : L"GET", utf8ToWide(parsed.pathAndQuery).c_str(), nullptr, WINHTTP_NO_REFERER, WINHTTP_DEFAULT_ACCEPT_TYPES, flags);
        if (!hReq) {
            WinHttpCloseHandle(hConnect);
            WinHttpCloseHandle(hSession);
            hConnect = nullptr;
            hSession = nullptr;
            continue;
        }

        DWORD disableFlags = WINHTTP_DISABLE_COOKIES | WINHTTP_DISABLE_REDIRECTS;
        WinHttpSetOption(hReq, WINHTTP_OPTION_DISABLE_FEATURE, &disableFlags, sizeof(disableFlags));

        if (WinHttpSendRequest(hReq, hdrs.c_str(), static_cast<DWORD>(-1L), WINHTTP_NO_REQUEST_DATA, 0, 0, 0) &&
            WinHttpReceiveResponse(hReq, nullptr)) {
            connected = true;
            break;
        }
        WinHttpCloseHandle(hReq);
        WinHttpCloseHandle(hConnect);
        WinHttpCloseHandle(hSession);
        hReq = nullptr;
        hConnect = nullptr;
        hSession = nullptr;
    }

    if (!connected) {
        sendJson(s, 502, R"({"error":"stream failed"})", isHead);
        return;
    }

    auto queryHdr = [&](DWORD id) -> std::string {
        DWORD len = 0;
        WinHttpQueryHeaders(hReq, id, WINHTTP_HEADER_NAME_BY_INDEX, nullptr, &len, WINHTTP_NO_HEADER_INDEX);
        if (GetLastError() == ERROR_INSUFFICIENT_BUFFER && len > 0) {
            std::wstring buf(len / sizeof(wchar_t), L'\0');
            if (WinHttpQueryHeaders(hReq, id, WINHTTP_HEADER_NAME_BY_INDEX, buf.data(), &len, WINHTTP_NO_HEADER_INDEX)) {
                while (!buf.empty() && buf.back() == L'\0') buf.pop_back();
                return wideToUtf8(buf);
            }
        }
        return {};
    };

    DWORD status = 200, statusLen = sizeof(status);
    WinHttpQueryHeaders(hReq, WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER, WINHTTP_HEADER_NAME_BY_INDEX, &status, &statusLen, WINHTTP_NO_HEADER_INDEX);

    std::string ct = normalizeMediaContentTypeWin(queryHdr(WINHTTP_QUERY_CONTENT_TYPE), parsed.pathAndQuery, requestPath);
    std::string cl = queryHdr(WINHTTP_QUERY_CONTENT_LENGTH);
    std::string cr = queryHdr(WINHTTP_QUERY_CONTENT_RANGE);
    std::string ar = queryHdr(WINHTTP_QUERY_ACCEPT_RANGES);

    if (!isHead) {
        int64_t totalLen = 0;
        auto slash = cr.rfind('/');
        if (slash != std::string::npos) {
            try { totalLen = std::stoll(cr.substr(slash + 1)); } catch (...) { totalLen = 0; }
        } else if (status == 200 && !cl.empty()) {
            try { totalLen = std::stoll(cl); } catch (...) { totalLen = 0; }
        }
        std::string ctLow = toLowerAscii(ct);
        if (totalLen > 0 && ctLow.find("text/html") == std::string::npos && ctLow.find("mpegurl") == std::string::npos) {
            WinMediaPreloadCache::shared().updateMetadata(decoded, totalLen, ct);
        }
    }

    std::ostringstream oss;
    oss << "HTTP/1.1 " << status << " " << reasonPhrase(static_cast<int>(status)) << "\r\n";
    oss << "Content-Type: " << ct << "\r\n";
    if (!cl.empty()) oss << "Content-Length: " << cl << "\r\n";
    if (!cr.empty()) oss << "Content-Range: " << cr << "\r\n";
    oss << "Accept-Ranges: " << (ar.empty() ? "bytes" : ar) << "\r\n";
    oss << "Cache-Control: no-store\r\n";
    oss << "Connection: close\r\n\r\n";

    if (sendAll(s, oss.str()) && !isHead) {
        std::vector<char> chunk(64 * 1024);
        for (;;) {
            DWORD read = 0;
            if (!WinHttpReadData(hReq, chunk.data(), static_cast<DWORD>(chunk.size()), &read) || read == 0) {
                break;
            }
            if (!sendAll(s, chunk.data(), read)) break;
        }
    }

    WinHttpCloseHandle(hReq);
    WinHttpCloseHandle(hConnect);
    WinHttpCloseHandle(hSession);
}

// MARK: - /local/*
static void sendStorageResult(SOCKET s, const StorageApiResult& res, std::function<void(SOCKET, int, const std::string&, bool)> sendJsonFn) {
    if (res.ok) {
        sendJsonFn(s, res.statusCode, res.body.dump(), false);
    } else {
        json err = res.body.is_object() ? res.body : json::object();
        err["error"] = res.errorMessage.empty() ? "操作失败" : res.errorMessage;
        if (!res.errorCode.empty()) err["errorCode"] = res.errorCode;
        sendJsonFn(s, res.statusCode, err.dump(), false);
    }
}

void LocalServer::handleLocalApi(SOCKET s, const HttpRequest& req, const std::string& path, const std::string& query) {
    auto& store = StorageManager::shared();
    const std::string& method = req.method;
    bool isHead = (method == "HEAD");
    auto header = [&](const std::string& key) {
        auto it = req.headers.find(key);
        return it != req.headers.end() ? it->second : std::string();
    };
    AccountSession expected{header("x-feitian-account"), header("x-feitian-session")};
    auto replyResult = [&](const StorageApiResult& r) {
        sendStorageResult(s, r, [this](SOCKET sock, int st, const std::string& js, bool ih) {
            sendJson(sock, st, js, ih);
        });
    };

    if (path == "/local/account") {
        if (method == "GET") {
            sendJson(s, 200, store.getAccountState().dump());
            return;
        }
        if (method == "POST") {
            try {
                json obj = json::parse(req.body);
                std::string userId = (obj.contains("userId") && obj["userId"].is_string()) ? obj["userId"].get<std::string>() : "";
                std::string userName = obj.value("userName", "");
                std::string orgaName = obj.value("orgaName", "");
                bool persistLastActive = obj.value("persistLastActive", !userId.empty());
                bool clearLastActive = obj.value("clearLastActive", false);
                auto jsonStrOrEmpty = [](const json& j, const char* k) -> std::string {
                    auto it = j.find(k);
                    return (it != j.end() && it->is_string()) ? it->get<std::string>() : "";
                };
                std::string prevUser = jsonStrOrEmpty(store.getAccountState().body, "activeUserId");
                auto res = store.setActiveAccount(userId, userName, orgaName, persistLastActive, clearLastActive);
                std::string nextUser = jsonStrOrEmpty(res.body, "activeUserId");
                if (prevUser != nextUser) {
                    WinMediaPreloadCache::shared().clearAll();
                }
                replyResult(res);
            } catch (...) {
                sendJson(s, 400, R"({"error":"invalid json"})");
            }
            return;
        }
    }

    if (path == "/local/media/preload" && method == "POST") {
        try {
            json obj = json::parse(req.body);
            bool enabled = obj.value("enabled", true);
            std::vector<std::string> allowed;
            if (obj.contains("urls") && obj["urls"].is_array()) {
                for (const auto& item : obj["urls"]) {
                    if (!item.is_string()) continue;
                    std::string raw = item.get<std::string>();
                    ParsedUrl p = parseHttpUrl(raw);
                    if (p.valid && isAllowedNuaaHost(p.host) && toLowerAscii(p.pathAndQuery).find(".m3u8") == std::string::npos) {
                        allowed.push_back(raw);
                    }
                }
            }
            WinMediaPreloadCache::shared().configure(allowed, enabled);
            sendJson(s, 200, json({{"ok", true}, {"count", allowed.size()}, {"enabled", enabled}}).dump());
        } catch (...) {
            sendJson(s, 400, R"({"error":"invalid json"})");
        }
        return;
    }

    if (path == "/local/media/preload-status" && method == "GET") {
        std::string decoded = urlDecode(queryParam(query, "url"));
        ParsedUrl p = parseHttpUrl(decoded);
        if (!p.valid || !isAllowedNuaaHost(p.host)) {
            sendJson(s, 400, R"({"error":"invalid url"})");
            return;
        }
        sendJson(s, 200, WinMediaPreloadCache::shared().statusFor(decoded).dump());
        return;
    }

    if (path == "/local/legacy-data/claim" && method == "POST") {
        replyResult(store.claimLegacyData(expected));
        return;
    }
    if (path == "/local/legacy-data/dismiss" && method == "POST") {
        replyResult(store.dismissLegacyData(expected));
        return;
    }

    if (path == "/local/user-data") {
        if (method == "GET") {
            replyResult(store.readUserData(expected));
            return;
        }
        if (method == "PUT" || method == "POST") {
            replyResult(store.writeUserData(expected, req.body));
            return;
        }
    }

    if (path == "/local/prefs") {
        if (method == "GET") {
            replyResult(store.readPrefs(expected, queryParam(query, "sharedOnly") == "1"));
            return;
        }
        if (method == "PUT" || method == "POST") {
            replyResult(store.writePrefs(expected, req.body));
            return;
        }
    }

    if (path == "/local/search-index" && method == "GET") {
        replyResult(store.readAllSearchIndices(expected));
        return;
    }
    if (path == "/local/search-index" && method == "DELETE") {
        replyResult(store.clearAllSearchIndices(expected));
        return;
    }
    if (path.rfind("/local/search-index/", 0) == 0 && (method == "PUT" || method == "POST")) {
        std::string teclId = urlDecode(path.substr(std::string("/local/search-index/").size()));
        replyResult(store.writeSearchIndex(expected, teclId, req.body));
        return;
    }

    if (path == "/local/notes" && method == "GET") {
        replyResult(store.listAllNotes(expected));
        return;
    }

    if (path.rfind("/local/notes/", 0) == 0) {
        std::string courId = urlDecode(path.substr(std::string("/local/notes/").size()));
        if (method == "GET") {
            replyResult(store.listNotes(expected, courId));
            return;
        }
        if (method == "POST") {
            try {
                json payload = json::parse(req.body);
                replyResult(store.createNote(expected, courId, payload));
            } catch (...) {
                sendJson(s, 400, R"({"error":"invalid json"})");
            }
            return;
        }
        if (method == "PATCH" || method == "PUT") {
            try {
                json payload = json::parse(req.body);
                std::string noteId = payload.value("id", "");
                std::string text = payload.value("text", "");
                replyResult(store.updateNote(expected, courId, noteId, text));
            } catch (...) {
                sendJson(s, 400, R"({"error":"invalid json"})");
            }
            return;
        }
        if (method == "DELETE") {
            std::string noteId = urlDecode(queryParam(query, "id"));
            replyResult(store.deleteNote(expected, courId, noteId));
            return;
        }
    }

    if (path.rfind("/local/note-image/", 0) == 0) {
        std::string name = urlDecode(path.substr(std::string("/local/note-image/").size()));
        AccountSession imgExpected{
            !expected.userId.empty() ? expected.userId : urlDecode(queryParam(query, "account")),
            !expected.sessionId.empty() ? expected.sessionId : urlDecode(queryParam(query, "session"))
        };
        std::wstring p;
        StorageApiResult err;
        if (!store.noteImagePath(imgExpected, name, p, err)) {
            replyResult(err);
            return;
        }
        if (p.empty()) {
            sendJson(s, 404, R"({"error":"not found"})", isHead);
            return;
        }
        sendRaw(s, 200, "image/png", readFileBytes(p), isHead);
        return;
    }

    if (path == "/local/export-text" && method == "POST") {
        try {
            json obj = json::parse(req.body);
            bool saved = store.saveTextFileWithDialog(obj.at("filename"), obj.at("content"), obj.value("title", "导出文件"));
            sendJson(s, 200, json({{"saved", saved}}).dump());
        } catch (...) {
            sendJson(s, 400, R"({"error":"invalid payload"})");
        }
        return;
    }

    if (path == "/local/export-text-batch" && method == "POST") {
        try {
            json obj = json::parse(req.body);
            std::string folderName = obj.at("folderName");
            std::vector<std::pair<std::string, std::string>> files;
            if (obj.contains("files") && obj["files"].is_array()) {
                for (const auto& f : obj["files"]) {
                    if (f.contains("filename") && f.contains("content") && f["filename"].is_string() && f["content"].is_string()) {
                        files.emplace_back(f["filename"].get<std::string>(), f["content"].get<std::string>());
                    }
                }
            }
            if (files.empty()) {
                sendJson(s, 400, R"({"error":"empty files"})");
                return;
            }
            int savedCount = store.saveTextFilesToFolderWithDialog(folderName, files, obj.value("title", "批量导出字幕"));
            sendJson(s, 200, json({{"savedCount", savedCount}}).dump());
        } catch (...) {
            sendJson(s, 400, R"({"error":"invalid payload"})");
        }
        return;
    }

    if (path == "/local/diagnostics/log" && method == "POST") {
        try {
            json obj = json::parse(req.body);
            std::string level = obj.value("level", "INFO");
            std::string category = obj.value("category", "web");
            std::string message = obj.value("message", "");
            if (!message.empty()) {
                store.appendDiagnosticLog(level, category, message);
            }
        } catch (...) {}
        sendJson(s, 200, R"({"ok":true})");
        return;
    }

    if (path == "/local/diagnostics/export" && method == "POST") {
        std::string clientSummary;
        std::string clientLogs;
        try {
            if (!req.body.empty()) {
                json obj = json::parse(req.body);
                clientSummary = obj.value("clientSummary", "");
                clientLogs = obj.value("clientLogs", "");
            }
        } catch (...) {}
        replyResult(store.exportDiagnosticsWithDialog(clientSummary, clientLogs));
        return;
    }

    if (path == "/local/diagnostics" && method == "DELETE") {
        replyResult(store.clearDiagnosticLogs());
        return;
    }

    if (path == "/local/offline/cache-dir" && method == "GET") {
        replyResult(store.getOfflineCacheDirInfo(expected));
        return;
    }

    if (path == "/local/offline/cache-dir/pick" && method == "POST") {
        replyResult(store.pickCustomOfflineCacheDir(expected));
        return;
    }

    if (path == "/local/offline/cache-dir/reset" && method == "POST") {
        replyResult(store.setCustomOfflineCacheDir(expected, ""));
        return;
    }

    if (path == "/local/offline/open-folder" && method == "POST") {
        std::string fileName;
        try {
            if (!req.body.empty()) {
                json obj = json::parse(req.body);
                if (obj.contains("fileName") && obj["fileName"].is_string()) fileName = obj["fileName"];
            }
        } catch (...) {}
        replyResult(store.openOfflineFolder(expected, fileName));
        return;
    }

    if (path == "/local/export-markdown" && method == "POST") {
        try {
            json obj = json::parse(req.body);
            std::vector<std::string> images;
            if (obj.contains("imageNames") && obj["imageNames"].is_array()) {
                for (const auto& x : obj["imageNames"]) {
                    if (x.is_string()) images.push_back(x.get<std::string>());
                }
            }
            replyResult(store.saveMarkdownBundleWithDialog(expected, obj.at("filename"), obj.at("content"), images));
        } catch (...) {
            sendJson(s, 400, R"({"error":"invalid payload"})");
        }
        return;
    }

    if (path == "/local/export-pdf" && method == "POST") {
        try {
            json obj = json::parse(req.body);
            replyResult(store.exportNotesPDFWithDialog(
                expected,
                obj.at("filename"),
                obj.at("courseName"),
                obj.at("lectureTitle"),
                obj.value("teacherName", ""),
                obj.at("notes")
            ));
        } catch (...) {
            sendJson(s, 400, R"({"error":"invalid payload"})");
        }
        return;
    }

    if (path == "/local/export-html" && method == "POST") {
        try {
            json obj = json::parse(req.body);
            replyResult(store.exportNotesHTMLWithDialog(
                expected,
                obj.at("filename"),
                obj.at("courseName"),
                obj.at("lectureTitle"),
                obj.value("teacherName", ""),
                obj.at("notes")
            ));
        } catch (...) {
            sendJson(s, 400, R"({"error":"invalid payload"})");
        }
        return;
    }

    if (path == "/local/download-pdf" && method == "POST") {
        try {
            json obj = json::parse(req.body);
            replyResult(store.downloadAndSavePDF(expected, obj.at("url"), obj.at("filename")));
        } catch (...) {
            sendJson(s, 400, R"({"error":"invalid payload"})");
        }
        return;
    }

    if (path == "/local/offline" && method == "GET") {
        replyResult(store.listOffline(expected));
        return;
    }

    if (path == "/local/offline/download" && method == "POST") {
        try {
            json payload = json::parse(req.body);
            replyResult(store.startOfflineDownload(expected, payload));
        } catch (...) {
            sendJson(s, 400, R"({"error":"invalid json"})");
        }
        return;
    }

    if (path == "/local/offline/pause" && method == "POST") {
        try {
            json payload = json::parse(req.body);
            replyResult(store.pauseOffline(expected, payload.at("courId")));
        } catch (...) {
            sendJson(s, 400, R"({"error":"invalid payload"})");
        }
        return;
    }

    if (path == "/local/offline/resume" && method == "POST") {
        try {
            json payload = json::parse(req.body);
            replyResult(store.resumeOffline(
                expected,
                payload.at("courId"),
                payload.value("primaryUrl", ""),
                payload.value("secondaryUrl", ""),
                payload.value("teacherAudioUrl", "")
            ));
        } catch (...) {
            sendJson(s, 400, R"({"error":"invalid payload"})");
        }
        return;
    }

    if (path == "/local/offline/retry" && method == "POST") {
        try {
            json payload = json::parse(req.body);
            replyResult(store.retryOffline(
                expected,
                payload.at("courId"),
                payload.value("primaryUrl", ""),
                payload.value("secondaryUrl", ""),
                payload.value("teacherAudioUrl", "")
            ));
        } catch (...) {
            sendJson(s, 400, R"({"error":"invalid payload"})");
        }
        return;
    }

    if (path.rfind("/local/offline/", 0) == 0 && method == "DELETE") {
        std::string courId = urlDecode(path.substr(std::string("/local/offline/").size()));
        replyResult(store.deleteOffline(expected, courId));
        return;
    }

    if (path.rfind("/local/offline-video/", 0) == 0) {
        std::string fileName = urlDecode(path.substr(std::string("/local/offline-video/").size()));
        AccountSession vidExpected{
            !expected.userId.empty() ? expected.userId : urlDecode(queryParam(query, "account")),
            !expected.sessionId.empty() ? expected.sessionId : urlDecode(queryParam(query, "session"))
        };
        std::wstring filePath;
        StorageApiResult err;
        if (!store.offlineVideoPath(vidExpected, fileName, filePath, err)) {
            replyResult(err);
            return;
        }
        if (filePath.empty()) {
            sendJson(s, 404, R"({"error":"video not found"})", isHead);
            return;
        }
        std::string range;
        if (auto it = req.headers.find("range"); it != req.headers.end()) range = it->second;
        serveLocalVideoWithRange(s, filePath, range, isHead);
        return;
    }

    sendJson(s, 404, R"({"error":"unknown local endpoint"})", isHead);
}

void LocalServer::serveLocalVideoWithRange(SOCKET s, const std::wstring& filePath, const std::string& rangeHeader, bool isHead) {
    int64_t fileSize = getFileSize(filePath);
    if (fileSize < 0) {
        sendJson(s, 404, R"({"error":"not found"})", isHead);
        return;
    }
    HANDLE hFile = CreateFileW(filePath.c_str(), GENERIC_READ, FILE_SHARE_READ, nullptr, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr);
    if (hFile == INVALID_HANDLE_VALUE) {
        sendJson(s, 500, R"({"error":"failed to read file"})", isHead);
        return;
    }

    int64_t start = 0;
    int64_t end = std::max<int64_t>(0, fileSize - 1);
    int status = 200;

    std::string rLow = toLowerAscii(rangeHeader);
    if (rLow.rfind("bytes=", 0) == 0 && fileSize > 0) {
        std::string spec = rLow.substr(6);
        size_t comma = spec.find(',');
        if (comma != std::string::npos) spec.resize(comma);
        size_t dash = spec.find('-');
        if (dash != std::string::npos) {
            std::string sPart = trimAscii(spec.substr(0, dash));
            std::string ePart = trimAscii(spec.substr(dash + 1));
            if (sPart.empty() && !ePart.empty()) {
                // Suffix range: bytes=-N
                try {
                    int64_t suffix = std::stoll(ePart);
                    if (suffix > 0) {
                        start = std::max<int64_t>(0, fileSize - suffix);
                        end = fileSize - 1;
                        status = 206;
                    }
                } catch (...) {}
            } else {
                try {
                    if (!sPart.empty()) start = std::max<int64_t>(0, std::min<int64_t>(fileSize - 1, std::stoll(sPart)));
                    if (!ePart.empty()) end = std::max<int64_t>(start, std::min<int64_t>(fileSize - 1, std::stoll(ePart)));
                    status = 206;
                } catch (...) {}
            }
        }
    }

    int64_t contentLength = (fileSize == 0) ? 0 : std::max<int64_t>(0, end - start + 1);
    std::ostringstream oss;
    oss << "HTTP/1.1 " << status << " " << reasonPhrase(status) << "\r\n";
    oss << "Content-Type: video/mp4\r\n";
    oss << "Cache-Control: no-store\r\n";
    oss << "Accept-Ranges: bytes\r\n";
    oss << "Content-Length: " << contentLength << "\r\n";
    if (status == 206) {
        oss << "Content-Range: bytes " << start << "-" << end << "/" << fileSize << "\r\n";
    }
    oss << "Connection: close\r\n\r\n";

    if (sendAll(s, oss.str()) && !isHead && contentLength > 0) {
        LARGE_INTEGER offset{};
        offset.QuadPart = start;
        SetFilePointerEx(hFile, offset, nullptr, FILE_BEGIN);
        std::vector<char> chunk(64 * 1024);
        int64_t remaining = contentLength;
        while (remaining > 0) {
            DWORD toRead = static_cast<DWORD>(std::min<int64_t>(chunk.size(), remaining));
            DWORD read = 0;
            if (!ReadFile(hFile, chunk.data(), toRead, &read, nullptr) || read == 0) break;
            if (!sendAll(s, chunk.data(), read)) break;
            remaining -= read;
        }
    }
    CloseHandle(hFile);
}

// MARK: - Static SPA
void LocalServer::handleStatic(SOCKET s, const std::string& path, bool isHead) {
    std::string rel = (path == "/" || path.empty()) ? "index.html" : path.substr(1);
    rel = urlDecode(rel);
    std::replace(rel.begin(), rel.end(), '/', '\\');

    // Guard against path traversal
    if (rel.find("..") != std::string::npos || (!rel.empty() && (rel[0] == '\\' || rel.find(':') != std::string::npos))) {
        sendJson(s, 403, R"({"error":"forbidden"})", isHead);
        return;
    }

    std::wstring candidate = joinPath(webRoot_, utf8ToWide(rel));
    std::wstring finalPath = fileExists(candidate) ? candidate : joinPath(webRoot_, L"index.html");
    if (!fileExists(finalPath)) {
        sendJson(s, 404, R"({"error":"not found"})", isHead);
        return;
    }
    std::string body = readFileBytes(finalPath);
    sendRaw(s, 200, mimeTypeForExt(fileExtensionLower(finalPath)), body, isHead);
}

void LocalServer::sendJson(SOCKET s, int status, const std::string& jsonStr, bool isHead) {
    sendRaw(s, status, "application/json; charset=utf-8", jsonStr, isHead);
}

void LocalServer::sendRaw(SOCKET s, int status, const std::string& contentType, const std::string& body, bool isHead) {
    std::ostringstream oss;
    oss << "HTTP/1.1 " << status << " " << reasonPhrase(status) << "\r\n";
    oss << "Content-Type: " << contentType << "\r\n";
    oss << "Content-Length: " << body.size() << "\r\n";
    oss << "Cache-Control: no-store\r\n";
    oss << "Connection: close\r\n\r\n";
    if (!sendAll(s, oss.str())) return;
    if (!isHead && !body.empty()) {
        sendAll(s, body.data(), body.size());
    }
}

bool LocalServer::sendAll(SOCKET s, const void* data, size_t len) {
    const char* ptr = static_cast<const char*>(data);
    size_t sent = 0;
    while (sent < len) {
        int n = send(s, ptr + sent, static_cast<int>(std::min<size_t>(len - sent, 1024 * 1024)), 0);
        if (n <= 0) return false;
        sent += static_cast<size_t>(n);
    }
    return true;
}

bool LocalServer::sendAll(SOCKET s, const std::string& sdata) {
    return sendAll(s, sdata.data(), sdata.size());
}

const char* LocalServer::reasonPhrase(int status) {
    switch (status) {
    case 200: return "OK";
    case 206: return "Partial Content";
    case 301: return "Moved Permanently";
    case 302: return "Found";
    case 304: return "Not Modified";
    case 400: return "Bad Request";
    case 401: return "Unauthorized";
    case 403: return "Forbidden";
    case 404: return "Not Found";
    case 409: return "Conflict";
    case 413: return "Payload Too Large";
    case 422: return "Unprocessable Entity";
    case 500: return "Internal Server Error";
    case 502: return "Bad Gateway";
    default: return "Status";
    }
}

} // namespace ft
