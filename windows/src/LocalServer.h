#pragma once

#include <winsock2.h>
#include <atomic>
#include <condition_variable>
#include <cstdint>
#include <map>
#include <mutex>
#include <string>
#include <thread>

namespace ft {

class LocalServer {
public:
    explicit LocalServer(std::wstring webRoot);
    ~LocalServer();

    bool start(uint16_t& outPort, std::string& outError);
    void stop();
    uint16_t port() const { return port_; }
    const std::string& authToken() const { return authToken_; }

private:
    struct HttpRequest {
        std::string method;
        std::string target;
        std::map<std::string, std::string> headers;
        std::string body;
        bool payloadTooLarge = false;
    };

    bool isAuthorized(const HttpRequest& req, const std::string& query, bool allowQueryToken) const;

    void acceptLoop();
    void handleClient(SOCKET s);
    bool readHttpRequest(SOCKET s, HttpRequest& outReq);

    void handleApiProxy(SOCKET s, const HttpRequest& req, const std::string& path, const std::string& query);
    void handleMediaStream(SOCKET s, const HttpRequest& req, const std::string& requestPath, const std::string& query);
    void handleLocalApi(SOCKET s, const HttpRequest& req, const std::string& path, const std::string& query);
    void handleStatic(SOCKET s, const std::string& path, bool isHead);
    void serveLocalVideoWithRange(SOCKET s, const std::wstring& filePath, const std::string& rangeHeader, bool isHead);
    void stopPreloadCache();

    void sendJson(SOCKET s, int status, const std::string& jsonStr, bool isHead = false);
    void sendRaw(SOCKET s, int status, const std::string& contentType, const std::string& body, bool isHead = false);
    static bool sendAll(SOCKET s, const void* data, size_t len);
    static bool sendAll(SOCKET s, const std::string& sdata);
    static const char* reasonPhrase(int status);

    std::wstring webRoot_;
    std::string authToken_;
    SOCKET listenSock_ = INVALID_SOCKET;
    uint16_t port_ = 0;
    std::atomic<bool> running_{false};
    std::mutex workersMu_;
    std::condition_variable workersCv_;
    size_t activeWorkers_ = 0;
    std::thread acceptThread_;
    bool wsaStarted_ = false;
};

} // namespace ft
