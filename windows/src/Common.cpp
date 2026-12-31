#include "Common.h"

#include <winhttp.h>
#include <shlobj.h>
#include <dwmapi.h>
#include <algorithm>
#include <atomic>
#include <cctype>
#include <cstdio>
#include <ctime>
#include <chrono>
#include <random>
#include <sstream>
#include <iomanip>

#ifndef DWMWA_USE_IMMERSIVE_DARK_MODE
#define DWMWA_USE_IMMERSIVE_DARK_MODE 20
#endif
#ifndef DWMWA_USE_IMMERSIVE_DARK_MODE_BEFORE_20H1
#define DWMWA_USE_IMMERSIVE_DARK_MODE_BEFORE_20H1 19
#endif

namespace ft {

std::wstring utf8ToWide(const std::string& utf8) {
    if (utf8.empty()) return {};
    int needed = MultiByteToWideChar(CP_UTF8, 0, utf8.data(), static_cast<int>(utf8.size()), nullptr, 0);
    if (needed <= 0) return {};
    std::wstring out(static_cast<size_t>(needed), L'\0');
    MultiByteToWideChar(CP_UTF8, 0, utf8.data(), static_cast<int>(utf8.size()), out.data(), needed);
    return out;
}

std::string wideToUtf8(const std::wstring& wide) {
    if (wide.empty()) return {};
    int needed = WideCharToMultiByte(CP_UTF8, 0, wide.data(), static_cast<int>(wide.size()), nullptr, 0, nullptr, nullptr);
    if (needed <= 0) return {};
    std::string out(static_cast<size_t>(needed), '\0');
    WideCharToMultiByte(CP_UTF8, 0, wide.data(), static_cast<int>(wide.size()), out.data(), needed, nullptr, nullptr);
    return out;
}

std::string toLowerAscii(std::string s) {
    std::transform(s.begin(), s.end(), s.begin(), [](unsigned char c) {
        return static_cast<char>(std::tolower(c));
    });
    return s;
}

std::wstring toLowerWide(std::wstring s) {
    std::transform(s.begin(), s.end(), s.begin(), [](wchar_t c) {
        return static_cast<wchar_t>(towlower(c));
    });
    return s;
}

std::string trimAscii(std::string s) {
    auto notSpace = [](unsigned char c) { return !std::isspace(c); };
    s.erase(s.begin(), std::find_if(s.begin(), s.end(), notSpace));
    s.erase(std::find_if(s.rbegin(), s.rend(), notSpace).base(), s.end());
    return s;
}

static int hexVal(char c) {
    if (c >= '0' && c <= '9') return c - '0';
    if (c >= 'a' && c <= 'f') return c - 'a' + 10;
    if (c >= 'A' && c <= 'F') return c - 'A' + 10;
    return -1;
}

std::string urlDecode(const std::string& s) {
    std::string out;
    out.reserve(s.size());
    for (size_t i = 0; i < s.size(); ++i) {
        if (s[i] == '%' && i + 2 < s.size()) {
            int hi = hexVal(s[i + 1]);
            int lo = hexVal(s[i + 2]);
            if (hi >= 0 && lo >= 0) {
                out.push_back(static_cast<char>((hi << 4) | lo));
                i += 2;
                continue;
            }
        }
        out.push_back(s[i]);
    }
    return out;
}

std::string urlEncode(const std::string& s) {
    static const char* kHex = "0123456789ABCDEF";
    std::string out;
    out.reserve(s.size() * 2);
    for (unsigned char c : s) {
        if ((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') ||
            (c >= '0' && c <= '9') || c == '-' || c == '_' || c == '.' || c == '~') {
            out.push_back(static_cast<char>(c));
        } else {
            out.push_back('%');
            out.push_back(kHex[(c >> 4) & 0x0F]);
            out.push_back(kHex[c & 0x0F]);
        }
    }
    return out;
}

std::string queryParam(const std::string& query, const std::string& name) {
    size_t start = 0;
    while (start <= query.size()) {
        size_t amp = query.find('&', start);
        std::string pair = query.substr(start, amp == std::string::npos ? std::string::npos : amp - start);
        size_t eq = pair.find('=');
        if (eq != std::string::npos && pair.substr(0, eq) == name) {
            return pair.substr(eq + 1);
        }
        if (amp == std::string::npos) break;
        start = amp + 1;
    }
    return {};
}

std::string escapeHtml(const std::string& raw) {
    std::string out;
    out.reserve(raw.size() + 16);
    for (char c : raw) {
        switch (c) {
        case '&': out += "&amp;"; break;
        case '<': out += "&lt;"; break;
        case '>': out += "&gt;"; break;
        case '"': out += "&quot;"; break;
        case '\'': out += "&#39;"; break;
        default: out.push_back(c); break;
        }
    }
    return out;
}

std::string formatClock(double seconds) {
    if (!(seconds >= 0.0) || !std::isfinite(seconds)) return "00:00";
    int64_t total = static_cast<int64_t>(seconds);
    int64_t h = total / 3600;
    int64_t m = (total % 3600) / 60;
    int64_t s = total % 60;
    char buf[64];
    if (h > 0) {
        std::snprintf(buf, sizeof(buf), "%lld:%02lld:%02lld", static_cast<long long>(h), static_cast<long long>(m), static_cast<long long>(s));
    } else {
        std::snprintf(buf, sizeof(buf), "%02lld:%02lld", static_cast<long long>(m), static_cast<long long>(s));
    }
    return std::string(buf);
}

std::string sanitizeToken(const std::string& raw) {
    std::string out;
    out.reserve(std::min<size_t>(raw.size(), 80));
    for (unsigned char c : raw) {
        if ((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') ||
            (c >= '0' && c <= '9') || c == '-' || c == '_') {
            out.push_back(static_cast<char>(c));
        } else {
            out.push_back('_');
        }
        if (out.size() >= 80) break;
    }
    return out.empty() ? "item" : out;
}

std::wstring sanitizeWindowsFilename(const std::wstring& name, const std::wstring& fallback) {
    std::wstring out;
    out.reserve(name.size());
    for (wchar_t c : name) {
        if (c == L'\\' || c == L'/' || c == L':' || c == L'*' ||
            c == L'?' || c == L'"' || c == L'<' || c == L'>' || c == L'|' || c < 0x20) {
            out.push_back(L'_');
        } else {
            out.push_back(c);
        }
    }
    while (!out.empty() && (out.back() == L' ' || out.back() == L'.')) out.pop_back();
    while (!out.empty() && out.front() == L' ') out.erase(out.begin());
    return out.empty() ? fallback : out;
}

std::string readableOfflineVideoFileName(const std::string& courseName, const std::string& lectureTitle,
                                         const std::string& courId, const std::string& viewMode,
                                         const std::string& qualityLabel, bool teacherStream) {
    auto part = [](const std::string& raw, const std::string& fallback) {
        std::wstring value = sanitizeWindowsFilename(utf8ToWide(raw), utf8ToWide(fallback));
        while (!value.empty() && (value.back() == L' ' || value.back() == L'.')) value.pop_back();
        if (value.empty()) value = utf8ToWide(fallback);
        if (value.size() > 48) value.resize(48);
        return wideToUtf8(value);
    };
    const std::string course = part(courseName, "课程");
    const std::string lecture = part(lectureTitle, "课程回放");
    const std::string stream = teacherStream ? "教师画面" : (viewMode == "dual" ? "双屏PPT" : (viewMode == "teacher" ? "教师画面" : "仅PPT"));
    const std::string token = sanitizeToken(courId);
    const std::string id = part(token.substr(token.size() > 8 ? token.size() - 8 : 0), "未知");
    return course + "_" + lecture + "_" + stream + "_" + qualityLabel + "_课次" + id + ".mp4";
}

ParsedUrl parseHttpUrl(const std::string& url) {
    ParsedUrl out;
    std::wstring wurl = utf8ToWide(url);
    if (wurl.empty()) return out;

    URL_COMPONENTS uc{};
    uc.dwStructSize = sizeof(uc);
    wchar_t schemeBuf[32]{};
    wchar_t hostBuf[512]{};
    wchar_t pathBuf[4096]{};
    wchar_t extraBuf[4096]{};
    uc.lpszScheme = schemeBuf;
    uc.dwSchemeLength = ARRAYSIZE(schemeBuf);
    uc.lpszHostName = hostBuf;
    uc.dwHostNameLength = ARRAYSIZE(hostBuf);
    uc.lpszUrlPath = pathBuf;
    uc.dwUrlPathLength = ARRAYSIZE(pathBuf);
    uc.lpszExtraInfo = extraBuf;
    uc.dwExtraInfoLength = ARRAYSIZE(extraBuf);

    if (!WinHttpCrackUrl(wurl.c_str(), static_cast<DWORD>(wurl.size()), 0, &uc)) {
        return out;
    }
    out.scheme = toLowerAscii(wideToUtf8(std::wstring(uc.lpszScheme, uc.dwSchemeLength)));
    if (out.scheme != "http" && out.scheme != "https") return out;
    out.isHttps = (out.scheme == "https");
    out.host = toLowerAscii(wideToUtf8(std::wstring(uc.lpszHostName, uc.dwHostNameLength)));
    out.port = uc.nPort;
    std::wstring pq(uc.lpszUrlPath, uc.dwUrlPathLength);
    if (uc.dwExtraInfoLength > 0) {
        pq.append(uc.lpszExtraInfo, uc.dwExtraInfoLength);
    }
    out.pathAndQuery = wideToUtf8(pq);
    if (out.pathAndQuery.empty()) out.pathAndQuery = "/";
    out.valid = !out.host.empty();
    return out;
}

bool isAllowedNuaaHost(const std::string& host) {
    std::string h = toLowerAscii(host);
    if (h == "nuaa.edu.cn") return true;
    const std::string suffix = ".nuaa.edu.cn";
    return h.size() > suffix.size() && h.compare(h.size() - suffix.size(), suffix.size(), suffix) == 0;
}

bool isAllowedNuaaURL(const std::string& url) {
    ParsedUrl p = parseHttpUrl(url);
    return p.valid && isAllowedNuaaHost(p.host);
}

std::wstring getExeDir() {
    wchar_t buf[MAX_PATH * 4]{};
    DWORD len = GetModuleFileNameW(nullptr, buf, ARRAYSIZE(buf));
    if (len == 0) return L".";
    std::wstring path(buf, len);
    size_t pos = path.find_last_of(L"\\/");
    return pos == std::wstring::npos ? L"." : path.substr(0, pos);
}

std::wstring getAppDataDir() {
    wchar_t envBuf[MAX_PATH * 4]{};
    DWORD envLen = GetEnvironmentVariableW(L"FEITIAN_DATA_DIR", envBuf, ARRAYSIZE(envBuf));
    if (envLen > 0 && envLen < ARRAYSIZE(envBuf)) {
        std::wstring customDir(envBuf, envLen);
        ensureDir(customDir);
        return customDir;
    }
    PWSTR appData = nullptr;
    std::wstring base;
    if (SUCCEEDED(SHGetKnownFolderPath(FOLDERID_RoamingAppData, 0, nullptr, &appData)) && appData) {
        base = appData;
        CoTaskMemFree(appData);
    } else {
        base = getExeDir();
    }
    std::wstring dir = joinPath(base, L"FeitianClassroom");
    ensureDir(dir);
    return dir;
}

bool ensureDir(const std::wstring& dirPath) {
    if (dirPath.empty()) return false;
    int res = SHCreateDirectoryExW(nullptr, dirPath.c_str(), nullptr);
    return res == ERROR_SUCCESS || res == ERROR_ALREADY_EXISTS || res == ERROR_FILE_EXISTS;
}

bool fileExists(const std::wstring& path) {
    DWORD attrs = GetFileAttributesW(path.c_str());
    return attrs != INVALID_FILE_ATTRIBUTES && !(attrs & FILE_ATTRIBUTE_DIRECTORY);
}

int64_t getFileSize(const std::wstring& path) {
    WIN32_FILE_ATTRIBUTE_DATA data{};
    if (!GetFileAttributesExW(path.c_str(), GetFileExInfoStandard, &data)) return -1;
    if (data.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) return -1;
    LARGE_INTEGER li{};
    li.LowPart = data.nFileSizeLow;
    li.HighPart = static_cast<LONG>(data.nFileSizeHigh);
    return static_cast<int64_t>(li.QuadPart);
}

bool writeFileAtomic(const std::wstring& path, const void* data, size_t size) {
    static std::atomic<uint64_t> tmpSeq{0};
    uint64_t seq = ++tmpSeq;
    std::wstring tmpPath = path + L".tmp." + std::to_wstring(GetCurrentProcessId()) + L"." +
                           std::to_wstring(GetCurrentThreadId()) + L"." + std::to_wstring(seq);
    HANDLE h = CreateFileW(tmpPath.c_str(), GENERIC_WRITE, 0, nullptr, CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, nullptr);
    if (h == INVALID_HANDLE_VALUE) return false;
    const uint8_t* ptr = static_cast<const uint8_t*>(data);
    size_t writtenTotal = 0;
    bool ok = true;
    while (writtenTotal < size) {
        DWORD chunk = static_cast<DWORD>(std::min<size_t>(size - writtenTotal, 1024 * 1024));
        DWORD written = 0;
        if (!WriteFile(h, ptr + writtenTotal, chunk, &written, nullptr) || written == 0) {
            ok = false;
            break;
        }
        writtenTotal += written;
    }
    if (ok && !FlushFileBuffers(h)) {
        ok = false;
    }
    CloseHandle(h);
    if (!ok) {
        DeleteFileW(tmpPath.c_str());
        return false;
    }
    if (!MoveFileExW(tmpPath.c_str(), path.c_str(), MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH)) {
        DeleteFileW(tmpPath.c_str());
        return false;
    }
    return true;
}

bool writeFileAtomic(const std::wstring& path, const std::string& data) {
    return writeFileAtomic(path, data.data(), data.size());
}

FileReadStatus readFileBytesStrict(const std::wstring& path, std::string& outBytes) {
    outBytes.clear();
    DWORD attrs = GetFileAttributesW(path.c_str());
    if (attrs == INVALID_FILE_ATTRIBUTES) {
        DWORD err = GetLastError();
        if (err == ERROR_FILE_NOT_FOUND || err == ERROR_PATH_NOT_FOUND) {
            return FileReadStatus::NotFound;
        }
        return FileReadStatus::Failed;
    }
    if (attrs & FILE_ATTRIBUTE_DIRECTORY) {
        return FileReadStatus::Failed;
    }
    HANDLE h = CreateFileW(path.c_str(), GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE, nullptr, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr);
    if (h == INVALID_HANDLE_VALUE) return FileReadStatus::Failed;
    LARGE_INTEGER sizeLi{};
    if (!GetFileSizeEx(h, &sizeLi) || sizeLi.QuadPart < 0) {
        CloseHandle(h);
        return FileReadStatus::Failed;
    }
    if (sizeLi.QuadPart == 0) {
        CloseHandle(h);
        return FileReadStatus::Ok;
    }
    outBytes.resize(static_cast<size_t>(sizeLi.QuadPart));
    size_t total = 0;
    while (total < outBytes.size()) {
        DWORD toRead = static_cast<DWORD>(std::min<size_t>(outBytes.size() - total, 1024 * 1024));
        DWORD read = 0;
        if (!ReadFile(h, outBytes.data() + total, toRead, &read, nullptr)) {
            CloseHandle(h);
            outBytes.clear();
            return FileReadStatus::Failed;
        }
        if (read == 0) break;
        total += read;
    }
    CloseHandle(h);
    outBytes.resize(total);
    return FileReadStatus::Ok;
}

bool hasPngHeader(const std::vector<uint8_t>& bytes) {
    static const uint8_t kMagic[8] = {0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A};
    if (bytes.size() < 8) return false;
    return memcmp(bytes.data(), kMagic, 8) == 0;
}

bool isTextOrHtmlHeader(const std::string& bytes) {
    if (bytes.empty()) return false;
    size_t n = std::min<size_t>(bytes.size(), 512);
    std::string head = toLowerAscii(trimAscii(bytes.substr(0, n)));
    return head.rfind("<!doctype html", 0) == 0 ||
           head.rfind("<html", 0) == 0 ||
           head.rfind("<?xml", 0) == 0 ||
           head.rfind("{", 0) == 0 ||
           head.rfind("[{\"", 0) == 0 ||
           head.rfind("<head", 0) == 0 ||
           head.rfind("<body", 0) == 0 ||
           head.rfind("#extm3u", 0) == 0;
}

bool isTextOrHtmlFileHeader(const std::wstring& path) {
    HANDLE h = CreateFileW(path.c_str(), GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE, nullptr, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr);
    if (h == INVALID_HANDLE_VALUE) return false;
    char buf[512]{};
    DWORD read = 0;
    BOOL ok = ReadFile(h, buf, sizeof(buf), &read, nullptr);
    CloseHandle(h);
    if (!ok || read == 0) return false;
    return isTextOrHtmlHeader(std::string(buf, read));
}

std::string readFileBytes(const std::wstring& path) {
    HANDLE h = CreateFileW(path.c_str(), GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE, nullptr, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr);
    if (h == INVALID_HANDLE_VALUE) return {};
    LARGE_INTEGER sizeLi{};
    if (!GetFileSizeEx(h, &sizeLi) || sizeLi.QuadPart <= 0) {
        CloseHandle(h);
        return {};
    }
    std::string out(static_cast<size_t>(sizeLi.QuadPart), '\0');
    size_t total = 0;
    while (total < out.size()) {
        DWORD toRead = static_cast<DWORD>(std::min<size_t>(out.size() - total, 1024 * 1024));
        DWORD read = 0;
        if (!ReadFile(h, out.data() + total, toRead, &read, nullptr) || read == 0) break;
        total += read;
    }
    CloseHandle(h);
    out.resize(total);
    return out;
}

std::vector<std::wstring> listFilesInDir(const std::wstring& dirPath, const std::wstring& extLower) {
    std::vector<std::wstring> out;
    std::wstring pattern = joinPath(dirPath, L"*");
    WIN32_FIND_DATAW fd{};
    HANDLE h = FindFirstFileW(pattern.c_str(), &fd);
    if (h == INVALID_HANDLE_VALUE) return out;
    do {
        if (fd.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) continue;
        std::wstring name = fd.cFileName;
        if (name.empty() || name[0] == L'.') continue;
        if (!extLower.empty() && fileExtensionLower(name) != extLower) continue;
        out.push_back(joinPath(dirPath, name));
    } while (FindNextFileW(h, &fd));
    FindClose(h);
    return out;
}

std::wstring joinPath(const std::wstring& a, const std::wstring& b) {
    if (a.empty()) return b;
    if (b.empty()) return a;
    if (a.back() == L'\\' || a.back() == L'/') return a + b;
    return a + L"\\" + b;
}

std::wstring baseName(const std::wstring& path) {
    size_t pos = path.find_last_of(L"\\/");
    return pos == std::wstring::npos ? path : path.substr(pos + 1);
}

std::wstring fileExtensionLower(const std::wstring& path) {
    std::wstring name = baseName(path);
    size_t dot = name.find_last_of(L'.');
    if (dot == std::wstring::npos || dot + 1 >= name.size()) return {};
    return toLowerWide(name.substr(dot + 1));
}

std::string mimeTypeForExt(const std::wstring& extLower) {
    if (extLower == L"html" || extLower == L"htm") return "text/html; charset=utf-8";
    if (extLower == L"js" || extLower == L"mjs") return "application/javascript; charset=utf-8";
    if (extLower == L"css") return "text/css; charset=utf-8";
    if (extLower == L"svg") return "image/svg+xml";
    if (extLower == L"png") return "image/png";
    if (extLower == L"jpg" || extLower == L"jpeg") return "image/jpeg";
    if (extLower == L"webp") return "image/webp";
    if (extLower == L"ico") return "image/x-icon";
    if (extLower == L"json") return "application/json; charset=utf-8";
    if (extLower == L"woff2") return "font/woff2";
    if (extLower == L"woff") return "font/woff";
    if (extLower == L"mp4") return "video/mp4";
    return "application/octet-stream";
}

bool isSystemDarkMode() {
    HKEY hKey = nullptr;
    if (RegOpenKeyExW(
            HKEY_CURRENT_USER,
            L"Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize",
            0,
            KEY_READ,
            &hKey
        ) != ERROR_SUCCESS) {
        return true;
    }
    DWORD val = 1;
    DWORD size = sizeof(val);
    LONG res = RegQueryValueExW(hKey, L"AppsUseLightTheme", nullptr, nullptr, reinterpret_cast<LPBYTE>(&val), &size);
    RegCloseKey(hKey);
    if (res != ERROR_SUCCESS) return true;
    return val == 0;
}

void applyDwmDarkTitlebar(HWND hwnd, bool dark) {
    if (!hwnd) return;
    BOOL useDark = dark ? TRUE : FALSE;
    if (FAILED(DwmSetWindowAttribute(hwnd, DWMWA_USE_IMMERSIVE_DARK_MODE, &useDark, sizeof(useDark)))) {
        DwmSetWindowAttribute(hwnd, DWMWA_USE_IMMERSIVE_DARK_MODE_BEFORE_20H1, &useDark, sizeof(useDark));
    }
}

std::vector<uint8_t> base64Decode(const std::string& b64) {
    static int8_t table[256];
    static bool initialized = false;
    if (!initialized) {
        std::fill(std::begin(table), std::end(table), -1);
        for (int i = 'A'; i <= 'Z'; ++i) table[i] = static_cast<int8_t>(i - 'A');
        for (int i = 'a'; i <= 'z'; ++i) table[i] = static_cast<int8_t>(i - 'a' + 26);
        for (int i = '0'; i <= '9'; ++i) table[i] = static_cast<int8_t>(i - '0' + 52);
        table[static_cast<unsigned char>('+')] = 62;
        table[static_cast<unsigned char>('/')] = 63;
        initialized = true;
    }
    std::vector<uint8_t> out;
    out.reserve((b64.size() * 3) / 4);
    int val = 0;
    int valb = -8;
    for (unsigned char c : b64) {
        if (c == '=') break;
        int8_t d = table[c];
        if (d < 0) continue;
        val = (val << 6) + d;
        valb += 6;
        if (valb >= 0) {
            out.push_back(static_cast<uint8_t>((val >> valb) & 0xFF));
            valb -= 8;
        }
    }
    return out;
}

std::string base64Encode(const uint8_t* data, size_t len) {
    static const char* kChars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    std::string out;
    out.reserve(((len + 2) / 3) * 4);
    int val = 0;
    int valb = -6;
    for (size_t i = 0; i < len; ++i) {
        val = (val << 8) + data[i];
        valb += 8;
        while (valb >= 0) {
            out.push_back(kChars[(val >> valb) & 0x3F]);
            valb -= 6;
        }
    }
    if (valb > -6) out.push_back(kChars[((val << 8) >> (valb + 8)) & 0x3F]);
    while (out.size() % 4) out.push_back('=');
    return out;
}

std::string base64Encode(const std::string& data) {
    return base64Encode(reinterpret_cast<const uint8_t*>(data.data()), data.size());
}

int64_t nowUnixMillis() {
    using namespace std::chrono;
    return duration_cast<milliseconds>(system_clock::now().time_since_epoch()).count();
}

int64_t nowUnixSeconds() {
    using namespace std::chrono;
    return duration_cast<seconds>(system_clock::now().time_since_epoch()).count();
}

std::string formatCurrentDateTime() {
    std::time_t t = std::time(nullptr);
    std::tm tmBuf{};
    localtime_s(&tmBuf, &t);
    char buf[64];
    std::strftime(buf, sizeof(buf), "%Y-%m-%d %H:%M", &tmBuf);
    return std::string(buf);
}

std::string generateNoteId() {
    thread_local std::mt19937 rng(std::random_device{}());
    std::uniform_int_distribution<int> dist(100, 999);
    return "note-" + std::to_string(nowUnixMillis()) + "-" + std::to_string(dist(rng));
}

#ifndef WINHTTP_OPTION_DECOMPRESSION
#define WINHTTP_OPTION_DECOMPRESSION 118
#endif
#ifndef WINHTTP_DECOMPRESSION_FLAG_ALL
#define WINHTTP_DECOMPRESSION_FLAG_ALL 0x00000003
#endif

const wchar_t* browserUserAgent() {
    return L"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
}

static SimpleHttpResponse winHttpRequestOnce(
    DWORD accessType,
    const std::string& method,
    const ParsedUrl& parsed,
    const std::vector<std::pair<std::string, std::string>>& headers,
    const std::string& body,
    bool disableRedirects,
    DWORD timeoutMs
) {
    SimpleHttpResponse res;

    HINTERNET hSession = WinHttpOpen(
        browserUserAgent(),
        accessType,
        WINHTTP_NO_PROXY_NAME,
        WINHTTP_NO_PROXY_BYPASS,
        0
    );
    if (!hSession) {
        res.error = "WinHttpOpen failed (" + std::to_string(GetLastError()) + ")";
        return res;
    }
    WinHttpSetTimeouts(hSession, timeoutMs, timeoutMs, timeoutMs, timeoutMs);

    std::wstring wHost = utf8ToWide(parsed.host);
    HINTERNET hConnect = WinHttpConnect(hSession, wHost.c_str(), parsed.port, 0);
    if (!hConnect) {
        DWORD err = GetLastError();
        WinHttpCloseHandle(hSession);
        res.error = "WinHttpConnect failed (" + std::to_string(err) + ")";
        return res;
    }

    std::wstring wMethod = utf8ToWide(method);
    std::wstring wPath = utf8ToWide(parsed.pathAndQuery);
    DWORD flags = parsed.isHttps ? WINHTTP_FLAG_SECURE : 0;
    HINTERNET hReq = WinHttpOpenRequest(hConnect, wMethod.c_str(), wPath.c_str(), nullptr, WINHTTP_NO_REFERER, WINHTTP_DEFAULT_ACCEPT_TYPES, flags);
    if (!hReq) {
        DWORD err = GetLastError();
        WinHttpCloseHandle(hConnect);
        WinHttpCloseHandle(hSession);
        res.error = "WinHttpOpenRequest failed (" + std::to_string(err) + ")";
        return res;
    }

    // Always disable WinHTTP's internal cookie jar so manual Cookie headers are never clobbered
    DWORD disableFlags = WINHTTP_DISABLE_COOKIES | (disableRedirects ? WINHTTP_DISABLE_REDIRECTS : 0);
    WinHttpSetOption(hReq, WINHTTP_OPTION_DISABLE_FEATURE, &disableFlags, sizeof(disableFlags));

    // Automatically decompress gzip/deflate JSON responses
    DWORD decompFlags = WINHTTP_DECOMPRESSION_FLAG_ALL;
    WinHttpSetOption(hReq, WINHTTP_OPTION_DECOMPRESSION, &decompFlags, sizeof(decompFlags));

    std::wstring reqHeaders;
    for (const auto& kv : headers) {
        reqHeaders += utf8ToWide(kv.first) + L": " + utf8ToWide(kv.second) + L"\r\n";
    }
    const void* bodyPtr = body.empty() ? WINHTTP_NO_REQUEST_DATA : body.data();
    DWORD bodyLen = static_cast<DWORD>(body.size());
    BOOL sent = WinHttpSendRequest(
        hReq,
        reqHeaders.empty() ? WINHTTP_NO_ADDITIONAL_HEADERS : reqHeaders.c_str(),
        reqHeaders.empty() ? 0 : static_cast<DWORD>(-1L),
        const_cast<void*>(bodyPtr),
        bodyLen,
        bodyLen,
        0
    );
    if (!sent || !WinHttpReceiveResponse(hReq, nullptr)) {
        DWORD err = GetLastError();
        WinHttpCloseHandle(hReq);
        WinHttpCloseHandle(hConnect);
        WinHttpCloseHandle(hSession);
        res.error = "network error " + std::to_string(err);
        return res;
    }

    DWORD status = 0;
    DWORD statusLen = sizeof(status);
    WinHttpQueryHeaders(hReq, WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER, WINHTTP_HEADER_NAME_BY_INDEX, &status, &statusLen, WINHTTP_NO_HEADER_INDEX);
    res.status = static_cast<int>(status);

    // Content-Type
    {
        DWORD len = 0;
        WinHttpQueryHeaders(hReq, WINHTTP_QUERY_CONTENT_TYPE, WINHTTP_HEADER_NAME_BY_INDEX, nullptr, &len, WINHTTP_NO_HEADER_INDEX);
        if (GetLastError() == ERROR_INSUFFICIENT_BUFFER && len > 0) {
            std::wstring buf(len / sizeof(wchar_t), L'\0');
            if (WinHttpQueryHeaders(hReq, WINHTTP_QUERY_CONTENT_TYPE, WINHTTP_HEADER_NAME_BY_INDEX, buf.data(), &len, WINHTTP_NO_HEADER_INDEX)) {
                while (!buf.empty() && buf.back() == L'\0') buf.pop_back();
                res.contentType = wideToUtf8(buf);
            }
        }
    }

    // Location
    {
        DWORD len = 0;
        WinHttpQueryHeaders(hReq, WINHTTP_QUERY_LOCATION, WINHTTP_HEADER_NAME_BY_INDEX, nullptr, &len, WINHTTP_NO_HEADER_INDEX);
        if (GetLastError() == ERROR_INSUFFICIENT_BUFFER && len > 0) {
            std::wstring buf(len / sizeof(wchar_t), L'\0');
            if (WinHttpQueryHeaders(hReq, WINHTTP_QUERY_LOCATION, WINHTTP_HEADER_NAME_BY_INDEX, buf.data(), &len, WINHTTP_NO_HEADER_INDEX)) {
                while (!buf.empty() && buf.back() == L'\0') buf.pop_back();
                res.location = wideToUtf8(buf);
            }
        }
    }

    // Set-Cookie headers (multi-value)
    {
        DWORD idx = 0;
        for (;;) {
            DWORD len = 0;
            WinHttpQueryHeaders(hReq, WINHTTP_QUERY_SET_COOKIE, WINHTTP_HEADER_NAME_BY_INDEX, nullptr, &len, &idx);
            if (GetLastError() == ERROR_INSUFFICIENT_BUFFER && len > 0) {
                DWORD queryIdx = idx;
                std::wstring buf(len / sizeof(wchar_t), L'\0');
                if (WinHttpQueryHeaders(hReq, WINHTTP_QUERY_SET_COOKIE, WINHTTP_HEADER_NAME_BY_INDEX, buf.data(), &len, &idx)) {
                    while (!buf.empty() && buf.back() == L'\0') buf.pop_back();
                    res.setCookies.push_back(wideToUtf8(buf));
                } else {
                    break;
                }
                if (idx == queryIdx) ++idx;
            } else {
                break;
            }
        }
    }

    if (toLowerAscii(method) != "head") {
        std::string buf;
        buf.reserve(16384);
        for (;;) {
            DWORD avail = 0;
            if (!WinHttpQueryDataAvailable(hReq, &avail) || avail == 0) break;
            size_t oldSize = buf.size();
            buf.resize(oldSize + avail);
            DWORD read = 0;
            if (!WinHttpReadData(hReq, buf.data() + oldSize, avail, &read) || read == 0) {
                buf.resize(oldSize);
                break;
            }
            buf.resize(oldSize + read);
        }
        res.body = std::move(buf);
    }

    res.ok = true;
    WinHttpCloseHandle(hReq);
    WinHttpCloseHandle(hConnect);
    WinHttpCloseHandle(hSession);
    return res;
}

SimpleHttpResponse winHttpRequest(
    const std::string& method,
    const std::string& url,
    const std::vector<std::pair<std::string, std::string>>& headers,
    const std::string& body,
    bool disableRedirects,
    DWORD timeoutMs
) {
    ParsedUrl parsed = parseHttpUrl(url);
    if (!parsed.valid) {
        SimpleHttpResponse res;
        res.error = "invalid url";
        return res;
    }

    SimpleHttpResponse res = winHttpRequestOnce(
        WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY, method, parsed, headers, body, disableRedirects, timeoutMs
    );
    if (!res.ok) {
        // Campus networks with broken WPAD/auto-proxy can fail; retry directly without proxy
        SimpleHttpResponse directRes = winHttpRequestOnce(
            WINHTTP_ACCESS_TYPE_NO_PROXY, method, parsed, headers, body, disableRedirects, timeoutMs
        );
        if (directRes.ok) return directRes;
    }
    return res;
}

} // namespace ft
