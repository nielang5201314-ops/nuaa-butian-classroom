#include "LocalServer.h"
#include "Common.h"
#include "CookieStore.h"
#include "StorageManager.h"

#include <ws2tcpip.h>
#include <winhttp.h>
#include <nlohmann/json.hpp>
#include <algorithm>
#include <cctype>
#include <sstream>
#include <vector>

using json = nlohmann::json;

namespace ft {

LocalServer::LocalServer(std::wstring webRoot) : webRoot_(std::move(webRoot)) {}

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
        std::thread([this, client]() { handleClient(client); }).detach();
    }
}

void LocalServer::handleClient(SOCKET s) {
    HttpRequest req;
    if (readHttpRequest(s, req)) {
        std::string path = req.target;
        std::string query;
        size_t qpos = req.target.find('?');
        if (qpos != std::string::npos) {
            path = req.target.substr(0, qpos);
            query = req.target.substr(qpos + 1);
        }
        bool isHead = (req.method == "HEAD");

        if (path == "/api" || path.rfind("/api/", 0) == 0) {
            handleApiProxy(s, req, path, query);
        } else if (path == "/media") {
            handleMediaStream(s, req, query);
        } else if (path.rfind("/local/", 0) == 0) {
            handleLocalApi(s, req, path, query);
        } else {
            handleStatic(s, path, isHead);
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

    if (auto it = outReq.headers.find("content-length"); it != outReq.headers.end()) {
        size_t cl = 0;
        try {
            cl = std::stoull(it->second);
        } catch (...) {
            cl = 0;
        }
        const size_t maxBody = 32 * 1024 * 1024;
        size_t targetLen = std::min(cl, maxBody);
        while (outReq.body.size() < targetLen) {
            int toRecv = static_cast<int>(std::min(sizeof(temp), targetLen - outReq.body.size()));
            int n = recv(s, temp, toRecv, 0);
            if (n <= 0) break;
            outReq.body.append(temp, static_cast<size_t>(n));
        }
        if (outReq.body.size() > targetLen) outReq.body.resize(targetLen);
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

// MARK: - /media?url=... streaming Range proxy
void LocalServer::handleMediaStream(SOCKET s, const HttpRequest& req, const std::string& query) {
    bool isHead = (req.method == "HEAD");
    std::string rawEnc = queryParam(query, "url");
    std::string decoded = urlDecode(rawEnc);
    ParsedUrl parsed = parseHttpUrl(decoded);
    if (!parsed.valid || !isAllowedNuaaHost(parsed.host)) {
        sendJson(s, 403, R"({"error":"disallowed media url"})", isHead);
        return;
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

        DWORD disableFlags = WINHTTP_DISABLE_COOKIES;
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

    std::string ct = queryHdr(WINHTTP_QUERY_CONTENT_TYPE);
    std::string cl = queryHdr(WINHTTP_QUERY_CONTENT_LENGTH);
    std::string cr = queryHdr(WINHTTP_QUERY_CONTENT_RANGE);
    std::string ar = queryHdr(WINHTTP_QUERY_ACCEPT_RANGES);

    std::ostringstream oss;
    oss << "HTTP/1.1 " << status << " " << reasonPhrase(static_cast<int>(status)) << "\r\n";
    oss << "Content-Type: " << (ct.empty() ? "video/mp4" : ct) << "\r\n";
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
        json err = {{"error", res.errorMessage.empty() ? "操作失败" : res.errorMessage}};
        if (!res.errorCode.empty()) err["errorCode"] = res.errorCode;
        sendJsonFn(s, res.statusCode, err.dump(), false);
    }
}

void LocalServer::handleLocalApi(SOCKET s, const HttpRequest& req, const std::string& path, const std::string& query) {
    auto& store = StorageManager::shared();
    const std::string& method = req.method;
    bool isHead = (method == "HEAD");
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
                sendJson(s, 200, store.setActiveAccount(userId, userName, orgaName, persistLastActive, clearLastActive).dump());
            } catch (...) {
                sendJson(s, 400, R"({"error":"invalid json"})");
            }
            return;
        }
    }

    if (path == "/local/legacy-data/claim" && method == "POST") {
        replyResult(store.claimLegacyData());
        return;
    }
    if (path == "/local/legacy-data/dismiss" && method == "POST") {
        bool ok = store.dismissLegacyData();
        sendJson(s, ok ? 200 : 500, json({{"ok", ok}}).dump());
        return;
    }

    if (path == "/local/user-data") {
        if (method == "GET") {
            replyResult(store.readUserData());
            return;
        }
        if (method == "PUT" || method == "POST") {
            replyResult(store.writeUserData(req.body));
            return;
        }
    }

    if (path == "/local/prefs") {
        if (method == "GET") {
            sendRaw(s, 200, "application/json; charset=utf-8", store.readPrefs());
            return;
        }
        if (method == "PUT" || method == "POST") {
            replyResult(store.writePrefs(req.body));
            return;
        }
    }

    if (path == "/local/search-index" && method == "GET") {
        sendRaw(s, 200, "application/json; charset=utf-8", store.readAllSearchIndices());
        return;
    }
    if (path == "/local/search-index" && method == "DELETE") {
        replyResult(store.clearAllSearchIndices());
        return;
    }
    if (path.rfind("/local/search-index/", 0) == 0 && (method == "PUT" || method == "POST")) {
        std::string teclId = urlDecode(path.substr(std::string("/local/search-index/").size()));
        replyResult(store.writeSearchIndex(teclId, req.body));
        return;
    }

    if (path == "/local/notes" && method == "GET") {
        sendJson(s, 200, json({{"notes", store.listAllNotes()}}).dump());
        return;
    }

    if (path.rfind("/local/notes/", 0) == 0) {
        std::string courId = urlDecode(path.substr(std::string("/local/notes/").size()));
        if (method == "GET") {
            replyResult(store.listNotes(courId));
            return;
        }
        if (method == "POST") {
            try {
                json payload = json::parse(req.body);
                replyResult(store.createNote(courId, payload));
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
                replyResult(store.updateNote(courId, noteId, text));
            } catch (...) {
                sendJson(s, 400, R"({"error":"invalid json"})");
            }
            return;
        }
        if (method == "DELETE") {
            std::string noteId = urlDecode(queryParam(query, "id"));
            replyResult(store.deleteNote(courId, noteId));
            return;
        }
    }

    if (path.rfind("/local/note-image/", 0) == 0) {
        std::string name = urlDecode(path.substr(std::string("/local/note-image/").size()));
        std::wstring p = store.noteImagePath(name);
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

    if (path == "/local/offline/open-folder" && method == "POST") {
        std::string fileName;
        try {
            if (!req.body.empty()) {
                json obj = json::parse(req.body);
                if (obj.contains("fileName") && obj["fileName"].is_string()) fileName = obj["fileName"];
            }
        } catch (...) {}
        bool ok = store.openOfflineFolder(fileName);
        sendJson(s, 200, json({{"ok", ok}}).dump());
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
            json result = store.saveMarkdownBundleWithDialog(obj.at("filename"), obj.at("content"), images);
            bool ok = result.value("saved", false) || result.value("cancelled", false);
            sendJson(s, ok ? 200 : 500, result.dump());
        } catch (...) {
            sendJson(s, 400, R"({"error":"invalid payload"})");
        }
        return;
    }

    if (path == "/local/export-pdf" && method == "POST") {
        try {
            json obj = json::parse(req.body);
            bool saved = store.exportNotesPDFWithDialog(
                obj.at("filename"),
                obj.at("courseName"),
                obj.at("lectureTitle"),
                obj.value("teacherName", ""),
                obj.at("notes")
            );
            sendJson(s, 200, json({{"saved", saved}}).dump());
        } catch (...) {
            sendJson(s, 400, R"({"error":"invalid payload"})");
        }
        return;
    }

    if (path == "/local/export-html" && method == "POST") {
        try {
            json obj = json::parse(req.body);
            bool saved = store.exportNotesHTMLWithDialog(
                obj.at("filename"),
                obj.at("courseName"),
                obj.at("lectureTitle"),
                obj.value("teacherName", ""),
                obj.at("notes")
            );
            sendJson(s, 200, json({{"saved", saved}}).dump());
        } catch (...) {
            sendJson(s, 400, R"({"error":"invalid payload"})");
        }
        return;
    }

    if (path == "/local/download-pdf" && method == "POST") {
        try {
            json obj = json::parse(req.body);
            bool saved = store.downloadAndSavePDF(obj.at("url"), obj.at("filename"));
            sendJson(s, 200, json({{"saved", saved}}).dump());
        } catch (...) {
            sendJson(s, 400, R"({"error":"invalid payload"})");
        }
        return;
    }

    if (path == "/local/offline" && method == "GET") {
        json arr = json::array();
        for (const auto& r : store.listOffline()) arr.push_back(r.toJson());
        sendJson(s, 200, json({{"records", std::move(arr)}}).dump());
        return;
    }

    if (path == "/local/offline/download" && method == "POST") {
        try {
            json payload = json::parse(req.body);
            replyResult(store.startOfflineDownload(payload));
        } catch (...) {
            sendJson(s, 400, R"({"error":"invalid json"})");
        }
        return;
    }

    if (path == "/local/offline/pause" && method == "POST") {
        try {
            json payload = json::parse(req.body);
            replyResult(store.pauseOffline(payload.at("courId")));
        } catch (...) {
            sendJson(s, 400, R"({"error":"invalid payload"})");
        }
        return;
    }

    if (path == "/local/offline/resume" && method == "POST") {
        try {
            json payload = json::parse(req.body);
            replyResult(store.resumeOffline(payload.at("courId")));
        } catch (...) {
            sendJson(s, 400, R"({"error":"invalid payload"})");
        }
        return;
    }

    if (path == "/local/offline/retry" && method == "POST") {
        try {
            json payload = json::parse(req.body);
            replyResult(store.retryOffline(payload.at("courId")));
        } catch (...) {
            sendJson(s, 400, R"({"error":"invalid payload"})");
        }
        return;
    }

    if (path.rfind("/local/offline/", 0) == 0 && method == "DELETE") {
        std::string courId = urlDecode(path.substr(std::string("/local/offline/").size()));
        replyResult(store.deleteOffline(courId));
        return;
    }

    if (path.rfind("/local/offline-video/", 0) == 0) {
        std::string fileName = urlDecode(path.substr(std::string("/local/offline-video/").size()));
        std::wstring filePath = store.offlineVideoPath(fileName);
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
    case 500: return "Internal Server Error";
    case 502: return "Bad Gateway";
    default: return "Status";
    }
}

} // namespace ft
