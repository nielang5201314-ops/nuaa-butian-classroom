#pragma once

#include <cstdint>
#include <mutex>
#include <string>
#include <vector>

namespace ft {

struct StoredCookie {
    std::string name;
    std::string value;
    std::string domain;
    std::string path = "/";
    int64_t expiresUnix = 0; // 0 = session
    bool secure = false;
    bool httpOnly = false;
};

class CookieStore {
public:
    static CookieStore& shared();

    void updateCookies(const std::vector<StoredCookie>& newCookies);
    void updateFromSetCookieHeaders(const std::string& host, const std::vector<std::string>& headers);
    void clearAll();
    std::string headerForUrl(const std::string& host, const std::string& path = "/", bool isHttps = true);

private:
    CookieStore();
    void loadFromDiskLocked();
    void saveToDiskLocked() const;
    static bool domainMatches(const std::string& host, const std::string& cookieDomain);

    std::mutex mu_;
    std::vector<StoredCookie> cookies_;
    std::wstring persistPath_;
};

} // namespace ft
