#pragma once

#include <algorithm>
#include <map>
#include <cstdint>
#include <sstream>
#include <set>
#include <stdexcept>
#include <string>
#include <nlohmann/json.hpp>

namespace ft {

// A request carries the binding it started with, even if the same account
// has since logged in again. Never infer the caller from the active user.
struct AccountSession {
    std::string userId, sessionId;

    bool matches(const std::string& user, const std::string& session) const {
        return !user.empty() && !session.empty() && userId == user && sessionId == session;
    }
};

// Only an open-ended range from the exact file offset through the last
// advertised byte can complete this download in a single response.
inline int64_t completeRangeLength(const std::string& range, int64_t offset, int64_t contentLength) {
    std::istringstream in(range);
    std::string unit;
    int64_t start = 0, end = 0, total = 0;
    char dash, slash;
    if (!(in >> unit >> start >> dash >> end >> slash >> total) || unit != "bytes" ||
        dash != '-' || slash != '/' || start < 0 || start != offset || total <= start ||
        end != total - 1 || (contentLength > 0 && contentLength != total - start)) return 0;
    in >> std::ws;
    return in.eof() ? total : 0;
}

struct OfflineRecoveryDecision {
    bool primaryDone = false;
    bool secondaryDone = false;
    bool audioDone = false;
    std::string status;
    std::string stage;
    std::string error;
    bool dirty = false;
};

inline OfflineRecoveryDecision reconcileOfflineRecordOnLoad(
    const std::string& originalStatus,
    const std::string& originalStage,
    const std::string& originalError,
    bool primaryDone,
    bool primaryPartValid,
    bool hasPrimaryUrl,
    bool needSecondary,
    bool secondaryDone,
    bool secondaryPartValid,
    bool hasSecondaryUrl,
    bool needAudio,
    bool audioDone,
    bool audioPartValid,
    bool hasAudioUrl
) {
    OfflineRecoveryDecision out{
        primaryDone, secondaryDone, audioDone,
        originalStatus, originalStage, originalError, false
    };
    if (originalStatus == "downloading" || originalStatus == "paused") {
        if (out.primaryDone && !primaryPartValid) {
            out.primaryDone = false;
            out.dirty = true;
        }
        if (needSecondary && out.secondaryDone && !secondaryPartValid) {
            out.secondaryDone = false;
            out.dirty = true;
        }
        if (needAudio && out.audioDone && !audioPartValid) {
            out.audioDone = false;
            out.dirty = true;
        }
    }
    if (originalStatus == "downloading") {
        bool allReady = out.primaryDone &&
                        (!needSecondary || out.secondaryDone) &&
                        (!needAudio || out.audioDone);
        bool canDownloadMissing =
            (out.primaryDone || hasPrimaryUrl) &&
            (!needSecondary || out.secondaryDone || hasSecondaryUrl) &&
            (!needAudio || out.audioDone || hasAudioUrl);
        if (allReady) {
            out.status = "paused";
            out.stage = "待校验封装";
        } else if (canDownloadMissing) {
            out.status = "paused";
            out.stage = "已暂停";
        } else {
            out.status = "error";
            out.stage = "需重新下载";
            out.error = "上次下载已中断且缺少续传信息，请重新下载";
        }
        out.dirty = true;
    }
    return out;
}

inline bool canResumeOfflineParts(
    bool needPrimary,
    bool primaryDone,
    bool hasPrimaryUrl,
    bool needSecondary,
    bool secondaryDone,
    bool hasSecondaryUrl,
    bool needAudio,
    bool audioDone,
    bool hasAudioUrl
) {
    if (needPrimary && !primaryDone && !hasPrimaryUrl) return false;
    if (needSecondary && !secondaryDone && !hasSecondaryUrl) return false;
    if (needAudio && !audioDone && !hasAudioUrl) return false;
    return true;
}

// Compute WebView2 zoom so the NUAA CAS desktop login page fits cleanly even on small/HiDPI displays.
inline double computeLoginWebViewZoom(double logicalWidth, double logicalHeight) {
    constexpr double kTargetW = 1120.0;
    constexpr double kTargetH = 720.0;
    if (!std::isfinite(logicalWidth) || !std::isfinite(logicalHeight) ||
        logicalWidth <= 0.0 || logicalHeight <= 0.0) {
        return 1.0;
    }
    if (logicalWidth >= kTargetW && logicalHeight >= kTargetH) {
        return 1.0;
    }
    return std::clamp(std::min(logicalWidth / kTargetW, logicalHeight / kTargetH), 0.65, 1.0);
}

constexpr size_t kMaxLocalRequestBodyBytes = 32ULL * 1024 * 1024;

// Constant-time equality comparison for loopback bearer tokens.
inline bool timingSafeTokenEquals(const std::string& expected, const std::string& candidate) {
    if (expected.empty() || expected.size() != candidate.size()) return false;
    unsigned char diff = 0;
    for (size_t i = 0; i < expected.size(); ++i) {
        diff |= static_cast<unsigned char>(expected[i]) ^ static_cast<unsigned char>(candidate[i]);
    }
    return diff == 0;
}

inline bool isBodyLengthAllowed(size_t contentLength, size_t maxBytes = kMaxLocalRequestBodyBytes) {
    return contentLength <= maxBytes;
}

inline std::string toLowerAsciiInline(std::string s) {
    std::transform(s.begin(), s.end(), s.begin(), [](unsigned char c) {
        return (c >= 'A' && c <= 'Z') ? static_cast<char>(c - 'A' + 'a') : static_cast<char>(c);
    });
    return s;
}

inline std::string validateCoursewareDownloadResponse(
    int statusCode,
    const std::string& locationHeader,
    const std::string& contentType,
    const std::string& body,
    bool expectPDF
) {
    if (statusCode == 401 || statusCode == 403) {
        return "登录已失效或无权限下载课件，请重新登录后重试";
    }
    if (statusCode >= 300 && statusCode <= 399) {
        std::string locLow = toLowerAsciiInline(locationHeader);
        if (locLow.find("authserver") != std::string::npos || locLow.find("/login") != std::string::npos) {
            return "登录已失效，服务器跳转到登录页面";
        }
        return "课件下载被重定向（HTTP " + std::to_string(statusCode) + "），请重新登录后重试";
    }
    if (statusCode != 200) {
        return "课件下载失败：服务器返回 HTTP " + std::to_string(statusCode);
    }
    if (body.empty()) {
        return "下载到的课件内容为空";
    }
    std::string ctLow = toLowerAsciiInline(contentType);
    if (ctLow.find("text/html") != std::string::npos ||
        ctLow.find("application/xhtml") != std::string::npos ||
        ctLow.find("application/json") != std::string::npos ||
        ctLow.find("text/xml") != std::string::npos ||
        ctLow.find("application/xml") != std::string::npos) {
        return "下载内容不是有效课件（Content-Type: " + ctLow + "），可能登录已失效";
    }

    size_t start = 0;
    if (body.size() >= 3 &&
        static_cast<unsigned char>(body[0]) == 0xEF &&
        static_cast<unsigned char>(body[1]) == 0xBB &&
        static_cast<unsigned char>(body[2]) == 0xBF) {
        start = 3;
    }
    size_t sampleLen = std::min<size_t>(512, body.size() - start);
    std::string head = body.substr(start, sampleLen);
    size_t firstNonWs = head.find_first_not_of(" \t\r\n");
    if (firstNonWs != std::string::npos) head.erase(0, firstNonWs);
    head = toLowerAsciiInline(head);
    if (head.rfind("<!doctype html", 0) == 0 ||
        head.rfind("<html", 0) == 0 ||
        head.rfind("<head", 0) == 0 ||
        head.rfind("<body", 0) == 0 ||
        head.rfind("<script", 0) == 0 ||
        head.rfind("<?xml", 0) == 0 ||
        head.rfind("{", 0) == 0 ||
        head.rfind("[{\"", 0) == 0) {
        return "下载内容疑似网页或错误响应，已阻止保存为课件，请重新登录后重试";
    }

    if (expectPDF) {
        if (ctLow.find("application/pdf") == std::string::npos) {
            return "服务器返回的不是 PDF 文件（Content-Type: " + (ctLow.empty() ? std::string("缺失") : ctLow) + "），已阻止保存";
        }
        if (body.size() < 5 || body.compare(0, 5, "%PDF-") != 0) {
            return "文件内容缺少有效 PDF 文件头，可能登录已失效或文件已损坏";
        }
    }
    return {};
}

// Fast, deterministic, regex-free diagnostic text redaction (matches macOS/Web rules).
inline std::string redactDiagnosticText(const std::string& raw, const std::string& activeUserId = "") {
    std::string out = raw;

    // 1. Replace active user ID everywhere
    if (!activeUserId.empty()) {
        size_t pos = 0;
        while ((pos = out.find(activeUserId, pos)) != std::string::npos) {
            out.replace(pos, activeUserId.size(), "<uid>");
            pos += 5;
        }
    }

    auto replaceHeaderValues = [&](const std::string& headerNameLower) {
        std::string lower = toLowerAsciiInline(out);
        size_t pos = 0;
        while ((pos = lower.find(headerNameLower, pos)) != std::string::npos) {
            size_t afterName = pos + headerNameLower.size();
            while (afterName < out.size() && (out[afterName] == ' ' || out[afterName] == '\t')) ++afterName;
            if (afterName >= out.size() || out[afterName] != ':') {
                pos = afterName;
                continue;
            }
            size_t valStart = afterName + 1;
            while (valStart < out.size() && (out[valStart] == ' ' || out[valStart] == '\t')) ++valStart;
            size_t valEnd = valStart;
            while (valEnd < out.size() && out[valEnd] != '\r' && out[valEnd] != '\n') ++valEnd;
            out.replace(valStart, valEnd - valStart, "<redacted>");
            lower = toLowerAsciiInline(out);
            pos = valStart + 10;
        }
    };
    for (const char* h : {"authorization", "cookie", "set-cookie", "x-feitian-token", "x-feitian-account", "x-feitian-session"}) {
        replaceHeaderValues(h);
    }

    auto isWordChar = [](char c) {
        return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '_';
    };
    auto replaceKvParams = [&](const std::string& keyLower) {
        std::string lower = toLowerAsciiInline(out);
        size_t pos = 0;
        std::string needle = keyLower + "=";
        while ((pos = lower.find(needle, pos)) != std::string::npos) {
            if (pos > 0 && isWordChar(lower[pos - 1])) {
                pos += needle.size();
                continue;
            }
            size_t valStart = pos + needle.size();
            size_t valEnd = valStart;
            while (valEnd < out.size()) {
                char c = out[valEnd];
                if (c == '&' || c == ' ' || c == '\t' || c == '"' || c == '\'' || c == '\r' || c == '\n') break;
                ++valEnd;
            }
            if (valEnd > valStart) {
                out.replace(valStart, valEnd - valStart, "<redacted>");
                lower = toLowerAsciiInline(out);
            }
            pos = valStart + 10;
        }
    };
    for (const char* k : {"token", "session", "account", "ticket", "jsessionid", "password", "passwd"}) {
        replaceKvParams(k);
    }

    auto replaceJsonFields = [&](const std::string& fieldLower) {
        std::string lower = toLowerAsciiInline(out);
        std::string needle = "\"" + fieldLower + "\"";
        size_t pos = 0;
        while ((pos = lower.find(needle, pos)) != std::string::npos) {
            size_t cur = pos + needle.size();
            while (cur < out.size() && (out[cur] == ' ' || out[cur] == '\t')) ++cur;
            if (cur >= out.size() || out[cur] != ':') {
                pos = cur;
                continue;
            }
            ++cur;
            while (cur < out.size() && (out[cur] == ' ' || out[cur] == '\t')) ++cur;
            if (cur >= out.size() || out[cur] != '"') {
                pos = cur;
                continue;
            }
            size_t valStart = cur + 1;
            size_t valEnd = valStart;
            while (valEnd < out.size() && out[valEnd] != '"') {
                if (out[valEnd] == '\\' && valEnd + 1 < out.size()) valEnd += 2;
                else ++valEnd;
            }
            if (valEnd < out.size()) {
                out.replace(valStart, valEnd - valStart, "<redacted>");
                lower = toLowerAsciiInline(out);
                pos = valStart + 10;
            } else {
                break;
            }
        }
    };
    for (const char* f : {"userid", "username", "organame", "studentid", "学号"}) {
        replaceJsonFields(f);
    }

    // Mask macOS home paths: /Users/<name>/ -> /Users/<user>/
    {
        std::string lower = toLowerAsciiInline(out);
        size_t pos = 0;
        const std::string needle = "/users/";
        while ((pos = lower.find(needle, pos)) != std::string::npos) {
            size_t nameStart = pos + needle.size();
            size_t nameEnd = nameStart;
            while (nameEnd < out.size()) {
                char c = out[nameEnd];
                if (c == '/' || c == ' ' || c == '"' || c == '\'' || c == '\r' || c == '\n') break;
                ++nameEnd;
            }
            if (nameEnd < out.size() && out[nameEnd] == '/' && nameEnd > nameStart) {
                out.replace(nameStart, nameEnd - nameStart, "<user>");
                lower = toLowerAsciiInline(out);
                pos = nameStart + 6;
            } else {
                pos = nameStart;
            }
        }
    }

    // Mask Windows home paths: C:/Users/<name>/ (backslash variant).
    {
        std::string lower = toLowerAsciiInline(out);
        size_t pos = 0;
        const std::string needle = ":\\users\\";
        while ((pos = lower.find(needle, pos)) != std::string::npos) {
            size_t nameStart = pos + needle.size();
            size_t nameEnd = nameStart;
            while (nameEnd < out.size()) {
                char c = out[nameEnd];
                if (c == '\\' || c == ' ' || c == '"' || c == '\'' || c == '\r' || c == '\n') break;
                ++nameEnd;
            }
            if (nameEnd < out.size() && out[nameEnd] == '\\' && nameEnd > nameStart) {
                out.replace(nameStart, nameEnd - nameStart, "<user>");
                lower = toLowerAsciiInline(out);
                pos = nameStart + 6;
            } else {
                pos = nameStart;
            }
        }
    }

    return out;
}

namespace legacy {
using Json = nlohmann::json;

enum class Claim { First, Supplement, Complete, OtherAccount };

inline Claim claimState(const Json& marker, const std::string& uid) {
    if (!marker.is_object()) throw std::runtime_error("迁移标记损坏");
    auto owner = marker.value("claimedBy", "");
    if (owner.empty()) return Claim::First;
    if (owner != uid) return Claim::OtherAccount;
    if (marker.value("schemaVersion", 1) >= 2 && marker.value("completed", false)
        && (!marker.contains("failedItems") || marker.at("failedItems").empty())) return Claim::Complete;
    return Claim::Supplement;
}

inline bool blank(const std::string& s) {
    return s.find_first_not_of(" \t\r\n") == std::string::npos;
}

// Parse errors must stop this file's migration without overwriting its destination.
inline Json mergePreferences(Json dst, const Json& src) {
    if (!dst.is_object() || !src.is_object()) throw std::runtime_error("偏好格式无效");
    for (auto key : {"favorites", "favoriteLectures", "courseRemarks", "watchProgress"}) {
        if (!src.contains(key)) continue;
        const auto& from = src.at(key);
        std::string field(key);
        bool array = field == "favorites" || field == "favoriteLectures";
        if (!dst.contains(key)) dst[key] = array ? Json::array() : Json::object();
        auto& to = dst[key];
        if (array ? (!from.is_array() || !to.is_array()) : (!from.is_object() || !to.is_object()))
            throw std::runtime_error("偏好字段格式无效");
        if (field == "favorites") {
            std::set<std::string> seen;
            for (const auto& f : to) seen.insert(f.get<std::string>());
            for (const auto& f : from) {
                auto id = f.get<std::string>();
                if (!blank(id) && seen.insert(id).second) to.push_back(f);
            }
        } else if (field == "favoriteLectures") {
            std::map<std::string, size_t> slots;
            for (size_t i = 0; i < to.size(); ++i) slots[to[i].at("courId").get<std::string>()] = i;
            for (const auto& f : from) {
                auto id = f.at("courId").get<std::string>();
                auto [it, added] = slots.emplace(id, to.size());
                if (added) to.push_back(f);
                else if (blank(to[it->second].value("remark", "")) && !blank(f.value("remark", "")))
                    to[it->second]["remark"] = f.at("remark");
            }
        } else {
            for (auto it = from.begin(); it != from.end(); ++it) {
                const auto& k = it.key();
                if (field == "courseRemarks") {
                    if (blank(to.value(k, "")) && !blank(it.value().get<std::string>())) to[k] = it.value();
                } else if (!to.contains(k) || it.value().value("updatedAt", 0.0) > to.at(k).value("updatedAt", 0.0)) {
                    if (!it.value().is_object()) throw std::runtime_error("观看进度格式无效");
                    to[k] = it.value();
                }
            }
        }
    }
    return dst;
}

inline Json mergeNotes(Json dst, const Json& src, const std::map<std::string, std::string>& images) {
    if (!dst.is_array() || !src.is_array()) throw std::runtime_error("笔记格式无效");
    auto key = [](const Json& n) -> std::string {
        auto id = n.value("id", "");
        if (!id.empty()) return id;
        // Pre-ID notes still need a stable key across repeated migration attempts.
        return "legacy-" + Json::array({n.value("timeSec", 0.0), n.value("createdAt", 0.0), n.value("text", ""), n.value("imageName", "")}).dump();
    };
    std::set<std::string> seen;
    for (const auto& n : dst) seen.insert(key(n));
    for (auto n : src) {
        auto id = key(n);
        if (!seen.insert(id).second) continue;
        n["id"] = id;
        auto name = n.value("imageName", "");
        if (!name.empty()) {
            auto it = images.find(name);
            if (it == images.end()) throw std::runtime_error("笔记截图未成功导入");
            n["imageName"] = it->second;
            n["imageUrl"] = "/local/note-image/" + it->second;
        }
        dst.push_back(std::move(n));
    }
    std::stable_sort(dst.begin(), dst.end(), [](const Json& a, const Json& b) {
        return a.value("timeSec", 0.0) < b.value("timeSec", 0.0);
    });
    return dst;
}

inline Json mergeIndex(Json dst, const Json& src) {
    if (!src.is_object() || !dst.is_object()) throw std::runtime_error("索引格式无效");
    if (dst.empty()) return src;
    if (!src.contains("lectures")) return dst;
    if (!dst.contains("lectures")) dst["lectures"] = Json::object();
    if (!src.at("lectures").is_object() || !dst.at("lectures").is_object())
        throw std::runtime_error("索引课次格式无效");
    for (auto it = src.at("lectures").begin(); it != src.at("lectures").end(); ++it)
        if (!dst["lectures"].contains(it.key())) dst["lectures"][it.key()] = it.value();
    return dst;
}
} // namespace legacy
} // namespace ft
