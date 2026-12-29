#include "CookieStore.h"
#include "Common.h"
#include <nlohmann/json.hpp>
#include <algorithm>
#include <map>
#include <set>

using json = nlohmann::json;

namespace ft {

CookieStore& CookieStore::shared() {
    static CookieStore instance;
    return instance;
}

CookieStore::CookieStore() {
    persistPath_ = joinPath(getAppDataDir(), L"session_cookies.json");
    std::lock_guard<std::mutex> lk(mu_);
    loadFromDiskLocked();
}

bool CookieStore::domainMatches(const std::string& host, const std::string& cookieDomain) {
    std::string h = toLowerAscii(host);
    std::string d = toLowerAscii(cookieDomain);
    if (!d.empty() && d[0] == '.') d.erase(d.begin());
    if (d.empty()) return false;
    if (h == d) return true;
    std::string suffix = "." + d;
    return h.size() > suffix.size() && h.compare(h.size() - suffix.size(), suffix.size(), suffix) == 0;
}

void CookieStore::updateCookies(const std::vector<StoredCookie>& newCookies) {
    std::lock_guard<std::mutex> lk(mu_);
    std::map<std::string, StoredCookie> merged;
    for (const auto& c : cookies_) {
        merged[c.domain + "|" + c.path + "|" + c.name] = c;
    }
    int64_t now = nowUnixSeconds();
    for (auto c : newCookies) {
        c.domain = toLowerAscii(trimAscii(c.domain));
        if (c.path.empty()) c.path = "/";
        if (!isAllowedNuaaHost(c.domain.size() > 1 && c.domain[0] == '.' ? c.domain.substr(1) : c.domain)) {
            continue;
        }
        std::string key = c.domain + "|" + c.path + "|" + c.name;
        if (c.expiresUnix > 0 && c.expiresUnix < now) {
            merged.erase(key);
        } else {
            merged[key] = std::move(c);
        }
    }
    cookies_.clear();
    cookies_.reserve(merged.size());
    for (auto& kv : merged) cookies_.push_back(std::move(kv.second));
    saveToDiskLocked();
}

void CookieStore::updateFromSetCookieHeaders(const std::string& host, const std::vector<std::string>& headers) {
    if (headers.empty()) return;
    std::vector<StoredCookie> parsed;
    int64_t now = nowUnixSeconds();
    for (const auto& raw : headers) {
        size_t semi = raw.find(';');
        std::string pair = trimAscii(semi == std::string::npos ? raw : raw.substr(0, semi));
        size_t eq = pair.find('=');
        if (eq == std::string::npos) continue;
        StoredCookie c;
        c.name = trimAscii(pair.substr(0, eq));
        c.value = trimAscii(pair.substr(eq + 1));
        c.domain = toLowerAscii(host);
        c.path = "/";
        if (c.name.empty()) continue;

        if (semi != std::string::npos) {
            size_t pos = semi + 1;
            while (pos < raw.size()) {
                size_t next = raw.find(';', pos);
                std::string attr = trimAscii(next == std::string::npos ? raw.substr(pos) : raw.substr(pos, next - pos));
                size_t aeq = attr.find('=');
                std::string key = toLowerAscii(trimAscii(aeq == std::string::npos ? attr : attr.substr(0, aeq)));
                std::string val = aeq == std::string::npos ? "" : trimAscii(attr.substr(aeq + 1));
                if (key == "domain" && !val.empty()) {
                    c.domain = toLowerAscii(val);
                } else if (key == "path" && !val.empty()) {
                    c.path = val;
                } else if (key == "secure") {
                    c.secure = true;
                } else if (key == "httponly") {
                    c.httpOnly = true;
                } else if (key == "max-age") {
                    try {
                        int64_t ma = std::stoll(val);
                        c.expiresUnix = ma <= 0 ? 1 : (now + ma);
                    } catch (...) {}
                }
                if (next == std::string::npos) break;
                pos = next + 1;
            }
        }
        parsed.push_back(std::move(c));
    }
    if (!parsed.empty()) {
        updateCookies(parsed);
    }
}

void CookieStore::clearAll() {
    std::lock_guard<std::mutex> lk(mu_);
    cookies_.clear();
    DeleteFileW(persistPath_.c_str());
}

std::string CookieStore::headerForUrl(const std::string& host, const std::string& path, bool isHttps) {
    std::lock_guard<std::mutex> lk(mu_);
    int64_t now = nowUnixSeconds();
    std::string reqPath = path.empty() ? "/" : path;
    size_t qpos = reqPath.find('?');
    if (qpos != std::string::npos) reqPath.resize(qpos);

    std::vector<const StoredCookie*> matched;
    for (const auto& c : cookies_) {
        if (!domainMatches(host, c.domain)) continue;
        if (c.secure && !isHttps) continue;
        if (c.expiresUnix > 0 && c.expiresUnix < now) continue;

        std::string normCPath = c.path.empty() ? "/" : c.path;
        if (normCPath != "/") {
            while (normCPath.size() > 1 && normCPath.back() == '/') normCPath.pop_back();
            bool pathOk = (reqPath == normCPath) ||
                          (reqPath.size() > normCPath.size() &&
                           reqPath.compare(0, normCPath.size(), normCPath) == 0 &&
                           reqPath[normCPath.size()] == '/');
            if (!pathOk) continue;
        }
        matched.push_back(&c);
    }

    // RFC 6265: more specific (longer) cookie paths come first
    std::sort(matched.begin(), matched.end(), [](const StoredCookie* a, const StoredCookie* b) {
        return a->path.size() > b->path.size();
    });

    std::set<std::string> seenNames;
    std::string out;
    for (const auto* c : matched) {
        if (!seenNames.insert(c->name).second) continue;
        if (!out.empty()) out += "; ";
        out += c->name + "=" + c->value;
    }
    return out;
}

void CookieStore::loadFromDiskLocked() {
    std::string raw = readFileBytes(persistPath_);
    if (raw.empty()) return;
    try {
        json arr = json::parse(raw);
        if (!arr.is_array()) return;
        cookies_.clear();
        for (const auto& item : arr) {
            if (!item.is_object()) continue;
            StoredCookie c;
            c.name = item.value("Name", item.value("name", ""));
            c.value = item.value("Value", item.value("value", ""));
            c.domain = toLowerAscii(item.value("Domain", item.value("domain", "")));
            c.path = item.value("Path", item.value("path", "/"));
            c.secure = item.value("Secure", item.value("secure", false));
            c.httpOnly = item.value("HttpOnly", item.value("httpOnly", false));
            if (item.contains("Expires") && item["Expires"].is_number()) {
                c.expiresUnix = static_cast<int64_t>(item["Expires"].get<double>());
            } else if (item.contains("expiresUnix") && item["expiresUnix"].is_number()) {
                c.expiresUnix = static_cast<int64_t>(item["expiresUnix"].get<double>());
            }
            if (!c.name.empty() && isAllowedNuaaHost(c.domain.size() > 1 && c.domain[0] == '.' ? c.domain.substr(1) : c.domain)) {
                cookies_.push_back(std::move(c));
            }
        }
    } catch (...) {
        cookies_.clear();
    }
}

void CookieStore::saveToDiskLocked() const {
    json arr = json::array();
    for (const auto& c : cookies_) {
        arr.push_back({
            {"name", c.name},
            {"value", c.value},
            {"domain", c.domain},
            {"path", c.path},
            {"expiresUnix", c.expiresUnix},
            {"secure", c.secure},
            {"httpOnly", c.httpOnly},
        });
    }
    writeFileAtomic(persistPath_, arr.dump());
}

} // namespace ft
