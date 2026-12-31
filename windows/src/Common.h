#pragma once

#include <windows.h>
#include <winhttp.h>
#include <cstdint>
#include <string>
#include <vector>

namespace ft {

std::wstring utf8ToWide(const std::string& utf8);
std::string wideToUtf8(const std::wstring& wide);

std::string toLowerAscii(std::string s);
std::wstring toLowerWide(std::wstring s);
std::string trimAscii(std::string s);

std::string urlDecode(const std::string& s);
std::string urlEncode(const std::string& s);
std::string queryParam(const std::string& query, const std::string& name);

std::string escapeHtml(const std::string& raw);
std::string formatClock(double seconds);
std::string sanitizeToken(const std::string& raw);
std::wstring sanitizeWindowsFilename(const std::wstring& name, const std::wstring& fallback = L"item");
std::string readableOfflineVideoFileName(const std::string& courseName, const std::string& lectureTitle,
                                        const std::string& courId, const std::string& viewMode,
                                        const std::string& qualityLabel, bool teacherStream = false);

struct ParsedUrl {
    bool valid = false;
    bool isHttps = false;
    std::string scheme;
    std::string host;
    INTERNET_PORT port = 0;
    std::string pathAndQuery;
};

ParsedUrl parseHttpUrl(const std::string& url);
bool isAllowedNuaaHost(const std::string& host);
bool isAllowedNuaaURL(const std::string& url);

std::wstring getExeDir();
std::wstring getAppDataDir();
bool ensureDir(const std::wstring& dirPath);
bool fileExists(const std::wstring& path);
int64_t getFileSize(const std::wstring& path);
bool writeFileAtomic(const std::wstring& path, const void* data, size_t size);
bool writeFileAtomic(const std::wstring& path, const std::string& data);
std::string readFileBytes(const std::wstring& path);
enum class FileReadStatus { Ok, NotFound, Failed };
FileReadStatus readFileBytesStrict(const std::wstring& path, std::string& outBytes);
bool hasPngHeader(const std::vector<uint8_t>& bytes);
bool isTextOrHtmlHeader(const std::string& bytes);
bool isTextOrHtmlFileHeader(const std::wstring& path);
std::vector<std::wstring> listFilesInDir(const std::wstring& dirPath, const std::wstring& extLower);
std::wstring joinPath(const std::wstring& a, const std::wstring& b);
std::wstring baseName(const std::wstring& path);
std::wstring fileExtensionLower(const std::wstring& path);

std::string mimeTypeForExt(const std::wstring& extLower);

bool isSystemDarkMode();
void applyDwmDarkTitlebar(HWND hwnd, bool dark);

std::vector<uint8_t> base64Decode(const std::string& b64);
std::string base64Encode(const uint8_t* data, size_t len);
std::string base64Encode(const std::string& data);

int64_t nowUnixMillis();
int64_t nowUnixSeconds();
std::string formatCurrentDateTime();
std::string generateNoteId();

// Minimal WinHTTP helper for simple API requests
const wchar_t* browserUserAgent();

struct SimpleHttpResponse {
    bool ok = false;
    int status = 0;
    std::string error;
    std::string body;
    std::vector<std::string> setCookies;
    std::string contentType;
    std::string location;
};

SimpleHttpResponse winHttpRequest(
    const std::string& method,
    const std::string& url,
    const std::vector<std::pair<std::string, std::string>>& headers,
    const std::string& body,
    bool disableRedirects = true,
    DWORD timeoutMs = 25000
);

} // namespace ft
