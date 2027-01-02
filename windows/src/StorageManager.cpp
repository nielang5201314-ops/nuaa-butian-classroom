#include "StorageManager.h"
#include "Common.h"
#include "CookieStore.h"
#include "MediaTranscoder.h"

#include <commdlg.h>
#include <shlobj.h>
#include <shobjidl.h>
#include <shellapi.h>
#include <winhttp.h>
#include <algorithm>
#include <array>
#include <chrono>
#include <condition_variable>
#include <set>
#include <thread>

using json = nlohmann::json;

namespace ft {

namespace {

static const std::array<const char*, 11> kSharedPrefKeys = {
    "theme", "defaultSpeed", "subtitleEnabled", "sidebarOpen",
    "layoutMode", "videoFit", "enhanceLevel", "audioEnhance",
    "autoCheckUpdate", "videoPreload", "onboardingCompleted"
};

static const std::array<const char*, 4> kLearningPrefKeys = {
    "favorites", "favoriteLectures", "courseRemarks", "watchProgress"
};

static bool isLearningPrefKey(const std::string& k) {
    for (const char* lk : kLearningPrefKeys) {
        if (k == lk) return true;
    }
    return false;
}

static bool isSharedPrefKey(const std::string& k) {
    for (const char* sk : kSharedPrefKeys) {
        if (k == sk) return true;
    }
    return false;
}

static double monotonicSec() {
    using namespace std::chrono;
    return duration<double>(steady_clock::now().time_since_epoch()).count();
}

static StorageApiResult makeErr(int status, const std::string& code, const std::string& msg) {
    StorageApiResult r;
    r.ok = false;
    r.statusCode = status;
    r.errorCode = code;
    r.errorMessage = msg;
    return r;
}

static StorageApiResult makeOk(json body = json::object()) {
    StorageApiResult r;
    r.ok = true;
    r.statusCode = 200;
    r.body = std::move(body);
    return r;
}

static std::string queryWinHttpHeaderStr(HINTERNET hReq, DWORD headerId) {
    DWORD len = 0;
    WinHttpQueryHeaders(hReq, headerId, WINHTTP_HEADER_NAME_BY_INDEX, nullptr, &len, WINHTTP_NO_HEADER_INDEX);
    if (GetLastError() == ERROR_INSUFFICIENT_BUFFER && len > 0) {
        std::wstring buf(len / sizeof(wchar_t), L'\0');
        if (WinHttpQueryHeaders(hReq, headerId, WINHTTP_HEADER_NAME_BY_INDEX, buf.data(), &len, WINHTTP_NO_HEADER_INDEX)) {
            while (!buf.empty() && buf.back() == L'\0') buf.pop_back();
            return wideToUtf8(buf);
        }
    }
    return {};
}

static bool isDisallowedMediaContentType(const std::string& ctRaw) {
    std::string ct = toLowerAscii(ctRaw);
    return ct.find("text/html") != std::string::npos ||
           ct.find("application/json") != std::string::npos ||
           ct.find("text/plain") != std::string::npos ||
           ct.find("application/xml") != std::string::npos ||
           ct.find("text/xml") != std::string::npos;
}

static bool moveFileReplaceSafe(const std::wstring& src, const std::wstring& dst) {
    size_t sep = dst.find_last_of(L"\\/");
    if (sep != std::wstring::npos) {
        ensureDir(dst.substr(0, sep));
    }
    return MoveFileExW(src.c_str(), dst.c_str(), MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH) != FALSE;
}

static bool copyDirectoryRecursive(const std::wstring& srcDir, const std::wstring& dstDir) {
    if (!ensureDir(dstDir)) return false;
    bool ok = true;
    std::wstring pattern = joinPath(srcDir, L"*");
    WIN32_FIND_DATAW fd{};
    HANDLE h = FindFirstFileW(pattern.c_str(), &fd);
    if (h == INVALID_HANDLE_VALUE) return GetLastError() == ERROR_FILE_NOT_FOUND;
    do {
        std::wstring name = fd.cFileName;
        if (name == L"." || name == L"..") continue;
        std::wstring srcPath = joinPath(srcDir, name);
        std::wstring dstPath = joinPath(dstDir, name);
        if (fd.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) {
            ok = false;
        } else if (fd.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) {
            if (!copyDirectoryRecursive(srcPath, dstPath)) ok = false;
        } else {
            if (!CopyFileW(srcPath.c_str(), dstPath.c_str(), TRUE)) ok = false;
        }
    } while (FindNextFileW(h, &fd));
    if (GetLastError() != ERROR_NO_MORE_FILES) ok = false;
    FindClose(h);
    return ok;
}

static bool dirExists(const std::wstring& path) {
    DWORD attrs = GetFileAttributesW(path.c_str());
    return attrs != INVALID_FILE_ATTRIBUTES && (attrs & FILE_ATTRIBUTE_DIRECTORY);
}

} // namespace

json OfflineRecord::toJson() const {
    json j = {
        {"courId", courId},
        {"teclId", teclId},
        {"courseName", courseName},
        {"lectureTitle", lectureTitle},
        {"teacherName", teacherName},
        {"fileName", fileName},
        {"localUrl", localUrl},
        {"progress", progress},
        {"status", status},
        {"totalBytes", totalBytes},
        {"receivedBytes", receivedBytes},
        {"createdAt", createdAt},
    };
    if (!secondaryFileName.empty()) j["secondaryFileName"] = secondaryFileName;
    if (!secondaryLocalUrl.empty()) j["secondaryLocalUrl"] = secondaryLocalUrl;
    if (!viewMode.empty()) j["viewMode"] = viewMode;
    if (!viewLabel.empty()) j["viewLabel"] = viewLabel;
    if (!quality.empty()) j["quality"] = quality;
    if (!qualityLabel.empty()) j["qualityLabel"] = qualityLabel;
    if (!actualResolution.empty()) j["actualResolution"] = actualResolution;
    j["speedBytesPerSec"] = speedBytesPerSec;
    if (!stage.empty()) j["stage"] = stage;
    if (!error.empty()) j["error"] = error;
    if (!courBeginTime.empty()) j["courBeginTime"] = courBeginTime;
    if (hasDurationSec) j["durationSec"] = durationSec;
    if (!primaryRole.empty()) j["primaryRole"] = primaryRole;
    if (!secondaryRole.empty()) j["secondaryRole"] = secondaryRole;
    if (hasPrimaryHasAudio) j["primaryHasAudio"] = primaryHasAudio;
    if (hasSecondaryHasAudio) j["secondaryHasAudio"] = secondaryHasAudio;
    if (!primaryUrl.empty()) j["primaryUrl"] = primaryUrl;
    if (!secondaryUrl.empty()) j["secondaryUrl"] = secondaryUrl;
    if (!audioUrl.empty()) j["audioUrl"] = audioUrl;
    j["primaryDone"] = primaryDone;
    j["secondaryDone"] = secondaryDone;
    j["audioDone"] = audioDone;
    if (!storageDir.empty()) j["storageDir"] = storageDir;
    return j;
}

OfflineRecord OfflineRecord::fromJson(const json& j) {
    OfflineRecord r;
    r.courId = j.value("courId", "");
    r.teclId = j.value("teclId", "");
    r.courseName = j.value("courseName", "");
    r.lectureTitle = j.value("lectureTitle", "");
    r.teacherName = j.value("teacherName", "");
    r.fileName = j.value("fileName", "");
    r.localUrl = j.value("localUrl", "");
    if (j.contains("secondaryFileName") && j["secondaryFileName"].is_string()) r.secondaryFileName = j["secondaryFileName"];
    if (j.contains("secondaryLocalUrl") && j["secondaryLocalUrl"].is_string()) r.secondaryLocalUrl = j["secondaryLocalUrl"];
    if (j.contains("viewMode") && j["viewMode"].is_string()) r.viewMode = j["viewMode"];
    if (j.contains("viewLabel") && j["viewLabel"].is_string()) r.viewLabel = j["viewLabel"];
    if (j.contains("quality") && j["quality"].is_string()) r.quality = j["quality"];
    if (j.contains("qualityLabel") && j["qualityLabel"].is_string()) r.qualityLabel = j["qualityLabel"];
    if (j.contains("actualResolution") && j["actualResolution"].is_string()) r.actualResolution = j["actualResolution"];
    r.speedBytesPerSec = j.value("speedBytesPerSec", 0.0);
    if (j.contains("stage") && j["stage"].is_string()) r.stage = j["stage"];
    r.progress = j.value("progress", 0.0);
    r.status = j.value("status", "error");
    r.totalBytes = j.value("totalBytes", int64_t(0));
    r.receivedBytes = j.value("receivedBytes", int64_t(0));
    if (j.contains("error") && j["error"].is_string()) r.error = j["error"];
    r.createdAt = j.value("createdAt", 0.0);
    if (j.contains("courBeginTime") && j["courBeginTime"].is_string()) r.courBeginTime = j["courBeginTime"];
    if (j.contains("durationSec") && j["durationSec"].is_number()) {
        r.durationSec = j["durationSec"].get<double>();
        r.hasDurationSec = true;
    }
    if (j.contains("primaryRole") && j["primaryRole"].is_string()) r.primaryRole = j["primaryRole"];
    if (j.contains("secondaryRole") && j["secondaryRole"].is_string()) r.secondaryRole = j["secondaryRole"];
    if (j.contains("primaryHasAudio") && j["primaryHasAudio"].is_boolean()) {
        r.primaryHasAudio = j["primaryHasAudio"].get<bool>();
        r.hasPrimaryHasAudio = true;
    }
    if (j.contains("secondaryHasAudio") && j["secondaryHasAudio"].is_boolean()) {
        r.secondaryHasAudio = j["secondaryHasAudio"].get<bool>();
        r.hasSecondaryHasAudio = true;
    }
    if (j.contains("primaryUrl") && j["primaryUrl"].is_string()) r.primaryUrl = j["primaryUrl"];
    if (j.contains("secondaryUrl") && j["secondaryUrl"].is_string()) r.secondaryUrl = j["secondaryUrl"];
    if (j.contains("audioUrl") && j["audioUrl"].is_string()) r.audioUrl = j["audioUrl"];
    r.primaryDone = j.value("primaryDone", false);
    r.secondaryDone = j.value("secondaryDone", false);
    r.audioDone = j.value("audioDone", false);
    if (j.contains("storageDir") && j["storageDir"].is_string()) r.storageDir = j["storageDir"];
    return r;
}

StorageManager& StorageManager::shared() {
    static StorageManager instance;
    return instance;
}

StorageManager::StorageManager() {
    baseDir_ = getAppDataDir();
    prefsPath_ = joinPath(baseDir_, L"prefs.json");
    usersDir_ = joinPath(baseDir_, L"users");
    legacyMigrationPath_ = joinPath(baseDir_, L"legacy_migration.json");
    diagnosticsLogPath_ = joinPath(joinPath(baseDir_, L"logs"), L"diagnostics.log");
    ensureDir(baseDir_);
    ensureDir(usersDir_);
    ensureDir(joinPath(baseDir_, L"logs"));

    json prefs = readSharedPrefsDictLocked();
    if (prefs.contains("offlineCacheDir") && prefs["offlineCacheDir"].is_string()) {
        std::string rawDir = trimAscii(prefs["offlineCacheDir"].get<std::string>());
        if (!rawDir.empty()) {
            std::wstring wdir = utf8ToWide(rawDir);
            if (dirExists(wdir)) customOfflineCacheDir_ = wdir;
        }
    }
    // Do NOT auto-bind or delete legacy root data!
}

void StorageManager::setUiHooks(
    HWND ownerHwnd,
    std::function<void(std::function<void()>)> dispatchUi,
    std::function<bool(const std::wstring& html, const std::wstring& destPdf)> printHtmlToPdf
) {
    ownerHwnd_ = ownerHwnd;
    dispatchUi_ = std::move(dispatchUi);
    printHtmlToPdf_ = std::move(printHtmlToPdf);
}

bool StorageManager::runOnUiSync(std::function<void()> fn) {
    if (!dispatchUi_) {
        fn();
        return true;
    }
    std::mutex mu;
    std::condition_variable cv;
    bool done = false;
    dispatchUi_([&]() {
        fn();
        std::lock_guard<std::mutex> lk(mu);
        done = true;
        cv.notify_one();
    });
    std::unique_lock<std::mutex> lk(mu);
    cv.wait(lk, [&]() { return done; });
    return true;
}

// MARK: - Path helpers (per-account isolated)
std::wstring StorageManager::userDirFor(const std::string& userId) const {
    return joinPath(usersDir_, utf8ToWide(sanitizeToken(userId)));
}
std::wstring StorageManager::userPrefsPathFor(const std::string& userId) const {
    return joinPath(userDirFor(userId), L"user_prefs.json");
}
std::wstring StorageManager::notesDirFor(const std::string& userId) const {
    return joinPath(userDirFor(userId), L"notes");
}
std::wstring StorageManager::notesFileFor(const std::string& courId, const std::string& userId) const {
    return joinPath(notesDirFor(userId), utf8ToWide(sanitizeToken(courId)) + L".json");
}
std::wstring StorageManager::searchIndexDirFor(const std::string& userId) const {
    return joinPath(userDirFor(userId), L"search_index");
}
std::wstring StorageManager::searchIndexFileFor(const std::string& teclId, const std::string& userId) const {
    return joinPath(searchIndexDirFor(userId), utf8ToWide(sanitizeToken(teclId)) + L".json");
}
std::wstring StorageManager::offlineRootDirFor(const std::string& userId) const {
    return joinPath(userDirFor(userId), L"offline");
}
std::wstring StorageManager::defaultOfflineVideosDirFor(const std::string& userId) const {
    return joinPath(offlineRootDirFor(userId), L"videos");
}
std::wstring StorageManager::defaultOfflineTmpDirFor(const std::string& userId) const {
    return joinPath(offlineRootDirFor(userId), L"tmp");
}
std::wstring StorageManager::offlineVideosDirFor(const std::string& userId) const {
    if (!customOfflineCacheDir_.empty()) {
        return joinPath(joinPath(customOfflineCacheDir_, utf8ToWide(sanitizeToken(userId))), L"videos");
    }
    return defaultOfflineVideosDirFor(userId);
}
std::wstring StorageManager::offlineTmpDirFor(const std::string& userId) const {
    if (!customOfflineCacheDir_.empty()) {
        return joinPath(joinPath(customOfflineCacheDir_, utf8ToWide(sanitizeToken(userId))), L"tmp");
    }
    return defaultOfflineTmpDirFor(userId);
}
std::wstring StorageManager::offlineIndexPathFor(const std::string& userId) const {
    return joinPath(offlineRootDirFor(userId), L"index.json");
}

std::vector<std::wstring> StorageManager::candidateOfflineVideoDirsLocked(const std::string& userId, const std::string& fileName) const {
    std::vector<std::wstring> dirs;
    std::wstring safe = baseName(utf8ToWide(fileName));
    for (const auto& kv : offlineRecords_) {
        const auto& r = kv.second;
        bool match = (!r.fileName.empty() && baseName(utf8ToWide(r.fileName)) == safe) ||
                     (!r.secondaryFileName.empty() && baseName(utf8ToWide(r.secondaryFileName)) == safe);
        if (match && !r.storageDir.empty()) {
            dirs.push_back(utf8ToWide(r.storageDir));
            break;
        }
    }
    dirs.push_back(offlineVideosDirFor(userId));
    dirs.push_back(defaultOfflineVideosDirFor(userId));
    dirs.push_back(offlineRootDirFor(userId));
    std::vector<std::wstring> dedup;
    std::set<std::wstring> seen;
    for (const auto& d : dirs) {
        if (seen.insert(toLowerWide(d)).second) dedup.push_back(d);
    }
    return dedup;
}

// MARK: - Privacy-Safe Diagnostic Logging
void StorageManager::appendDiagnosticLog(const std::string& level, const std::string& category, const std::string& message) {
    std::string uid;
    {
        std::lock_guard<std::mutex> lk(ioMu_);
        uid = activeUserId_;
    }

    std::string lvl = level;
    std::transform(lvl.begin(), lvl.end(), lvl.begin(), [](unsigned char c) { return static_cast<char>(std::toupper(c)); });
    if (lvl.size() > 8) lvl.resize(8);

    std::string cat = category;
    std::replace(cat.begin(), cat.end(), '\r', ' ');
    std::replace(cat.begin(), cat.end(), '\n', ' ');
    if (cat.size() > 32) cat.resize(32);

    std::string clean = redactDiagnosticText(message, uid);
    std::replace(clean.begin(), clean.end(), '\r', ' ');
    std::replace(clean.begin(), clean.end(), '\n', ' ');
    if (clean.size() > 1000) clean = clean.substr(0, 1000) + "...";

    std::string line = "[" + formatCurrentDateTime() + "] [" + lvl + "] [" + cat + "] " + clean + "\n";

    std::lock_guard<std::mutex> dlk(diagMu_);
    ensureDir(joinPath(baseDir_, L"logs"));
    HANDLE h = CreateFileW(diagnosticsLogPath_.c_str(), FILE_APPEND_DATA, FILE_SHARE_READ | FILE_SHARE_WRITE, nullptr, OPEN_ALWAYS, FILE_ATTRIBUTE_NORMAL, nullptr);
    if (h != INVALID_HANDLE_VALUE) {
        DWORD written = 0;
        WriteFile(h, line.data(), static_cast<DWORD>(line.size()), &written, nullptr);
        CloseHandle(h);
    }

    constexpr int64_t kMaxBytes = 512 * 1024;
    constexpr size_t kKeepBytes = 256 * 1024;
    if (getFileSize(diagnosticsLogPath_) > kMaxBytes) {
        std::string all = readFileBytes(diagnosticsLogPath_);
        if (all.size() > kKeepBytes) {
            size_t start = all.size() - kKeepBytes;
            size_t nl = all.find('\n', start);
            std::string tail = (nl != std::string::npos) ? all.substr(nl + 1) : all.substr(start);
            writeFileAtomic(diagnosticsLogPath_, "[... older logs trimmed ...]\n" + tail);
        }
    }
}

std::string StorageManager::buildDiagnosticsReport(const std::string& clientSummary, const std::string& clientLogs) {
    std::string uid;
    bool isCustom = false;
    std::wstring cacheRoot;
    {
        std::lock_guard<std::mutex> lk(ioMu_);
        uid = activeUserId_;
        isCustom = !customOfflineCacheDir_.empty();
        cacheRoot = isCustom ? customOfflineCacheDir_ : baseDir_;
    }

    std::string nativeRaw;
    {
        std::lock_guard<std::mutex> dlk(diagMu_);
        nativeRaw = readFileBytes(diagnosticsLogPath_);
    }

    std::string report;
    report += "========================================\n";
    report += "补天云课堂 诊断日志（已自动脱敏）\n";
    report += "========================================\n";
    report += "导出时间: " + formatCurrentDateTime() + "\n";
    report += "应用版本: " FEITIAN_CURRENT_APP_VERSION "\n";
    report += "系统环境: Windows (x64)\n";
    report += std::string("缓存模式: ") + (isCustom ? "自定义目录\n" : "默认目录\n");
    report += "缓存根路径: " + redactDiagnosticText(wideToUtf8(cacheRoot), uid) + "\n";

    std::string cleanSummary = trimAscii(redactDiagnosticText(clientSummary, uid));
    if (!cleanSummary.empty()) {
        report += "\n----- 前端环境摘要 -----\n" + cleanSummary + "\n";
    }
    std::string cleanClientLogs = trimAscii(redactDiagnosticText(clientLogs, uid));
    report += "\n----- 前端诊断日志 -----\n" + (cleanClientLogs.empty() ? std::string("(无)") : cleanClientLogs) + "\n";
    std::string cleanNativeLogs = trimAscii(redactDiagnosticText(nativeRaw, uid));
    report += "\n----- 原生服务日志 -----\n" + (cleanNativeLogs.empty() ? std::string("(无)") : cleanNativeLogs) + "\n";
    return report;
}

StorageApiResult StorageManager::exportDiagnosticsWithDialog(const std::string& clientSummary, const std::string& clientLogs) {
    std::string report = buildDiagnosticsReport(clientSummary, clientLogs);
    std::string ts = formatCurrentDateTime();
    std::string cleanTs;
    for (char c : ts) {
        if (std::isdigit(static_cast<unsigned char>(c))) cleanTs.push_back(c);
    }
    if (cleanTs.size() > 14) cleanTs.resize(14);
    std::wstring defaultName = L"补天云课堂-诊断日志-" + utf8ToWide(cleanTs) + L".log";
    static const wchar_t kLogFilter[] = L"日志文件 (*.log)\0*.log\0文本文件 (*.txt)\0*.txt\0所有文件 (*.*)\0*.*\0";
    std::wstring filter(kLogFilter, (sizeof(kLogFilter) / sizeof(wchar_t)) - 1);
    std::wstring dest = showSaveDialog(defaultName, L"导出脱敏诊断日志", filter);
    if (dest.empty()) return makeOk({{"saved", false}, {"cancelled", true}});
    if (!writeFileAtomic(dest, report)) {
        return makeErr(500, "write_failed", "导出诊断日志失败");
    }
    revealInExplorer(dest);
    return makeOk({{"saved", true}, {"cancelled", false}});
}

StorageApiResult StorageManager::clearDiagnosticLogs() {
    std::lock_guard<std::mutex> dlk(diagMu_);
    DeleteFileW(diagnosticsLogPath_.c_str());
    return makeOk({{"ok", true}});
}

// MARK: - Custom Offline Cache Directory
json StorageManager::offlineCacheDirInfoLocked(const std::string& userId) const {
    bool isCustom = !customOfflineCacheDir_.empty();
    json j = {
        {"customDir", isCustom ? json(wideToUtf8(customOfflineCacheDir_)) : json(nullptr)},
        {"isCustom", isCustom},
    };
    if (!userId.empty()) {
        j["defaultDir"] = wideToUtf8(defaultOfflineVideosDirFor(userId));
        j["effectiveDir"] = wideToUtf8(offlineVideosDirFor(userId));
    } else {
        j["defaultDir"] = wideToUtf8(usersDir_);
        j["effectiveDir"] = isCustom ? wideToUtf8(customOfflineCacheDir_) : wideToUtf8(usersDir_);
    }
    return j;
}

bool StorageManager::hasActiveDownloadsLocked() const {
    if (!activeJobs_.empty()) return true;
    for (const auto& kv : offlineRecords_) {
        if (kv.second.status == "downloading") return true;
    }
    return false;
}

StorageApiResult StorageManager::getOfflineCacheDirInfo(const AccountSession& expected) {
    std::lock_guard<std::mutex> lk(ioMu_);
    if (!expected.matches(activeUserId_, sessionId_)) return sessionErrorLocked();
    return makeOk(offlineCacheDirInfoLocked(activeUserId_));
}

StorageApiResult StorageManager::setCustomOfflineCacheDir(const AccountSession& expected, const std::string& path) {
    std::wstring chosen;
    std::string diagnosticMessage;
    StorageApiResult result;
    // An empty path is the valid reset-to-default operation. Start in the
    // success state and replace it only when validation or persistence fails.
    result.ok = true;
    result.statusCode = 200;
    {
        std::lock_guard<std::mutex> lk(ioMu_);
        if (!expected.matches(activeUserId_, sessionId_)) return sessionErrorLocked();
        if (hasActiveDownloadsLocked()) {
            return makeErr(409, "download_in_progress", "当前有正在进行的离线下载，请先暂停或等待完成后再更改缓存目录");
        }
        std::string trimmed = trimAscii(path);
        if (!trimmed.empty()) {
            chosen = utf8ToWide(trimmed);
            if (!ensureDir(chosen)) {
                diagnosticMessage = "Failed to create cache dir: " + trimmed;
                result = makeErr(400, "dir_not_writable", "所选目录不可写或无法创建，请换一个有写入权限的文件夹");
            } else {
                std::wstring probe = joinPath(chosen, L".feitian_write_probe_" + utf8ToWide(generateNoteId()));
                HANDLE h = CreateFileW(probe.c_str(), GENERIC_WRITE, 0, nullptr, CREATE_ALWAYS, FILE_ATTRIBUTE_TEMPORARY, nullptr);
                if (h == INVALID_HANDLE_VALUE) {
                    diagnosticMessage = "Directory not writable: " + trimmed;
                    result = makeErr(400, "dir_not_writable", "所选目录不可写或无法创建，请换一个有写入权限的文件夹");
                } else {
                    DWORD written = 0;
                    BOOL okWrite = WriteFile(h, "ok", 2, &written, nullptr);
                    CloseHandle(h);
                    DeleteFileW(probe.c_str());
                    if (!okWrite) {
                        diagnosticMessage = "Directory not writable: " + trimmed;
                        result = makeErr(400, "dir_not_writable", "所选目录不可写或无法创建，请换一个有写入权限的文件夹");
                    }
                }
            }
            if (!result.ok) {
                // Log after releasing ioMu_. appendDiagnosticLog acquires it.
            }
        }
        if (!result.ok) {
            // handled below
        } else {
            json prefs = readSharedPrefsDictLocked();
            if (!chosen.empty()) {
                prefs["offlineCacheDir"] = wideToUtf8(chosen);
            } else {
                prefs.erase("offlineCacheDir");
            }
            if (!writeSharedPrefsDictLocked(prefs)) {
                result = makeErr(500, "write_failed", "保存缓存目录设置失败");
            } else {
                customOfflineCacheDir_ = chosen;
                ensureUserDirs(activeUserId_);
                json body = offlineCacheDirInfoLocked(activeUserId_);
                body["changed"] = true;
                body["cancelled"] = false;
                result = makeOk(std::move(body));
                diagnosticMessage = !chosen.empty() ? ("Updated custom cache dir to " + wideToUtf8(chosen)) : "Reset cache dir to default";
            }
        }
    }
    if (!diagnosticMessage.empty()) {
        appendDiagnosticLog(result.ok ? "INFO" : "ERROR", "cache-dir", diagnosticMessage);
    }
    return result;
}

StorageApiResult StorageManager::pickCustomOfflineCacheDir(const AccountSession& expected) {
    json currentBody;
    {
        std::lock_guard<std::mutex> lk(ioMu_);
        if (!expected.matches(activeUserId_, sessionId_)) return sessionErrorLocked();
        if (hasActiveDownloadsLocked()) {
            return makeErr(409, "download_in_progress", "当前有正在进行的离线下载，请先暂停或等待完成后再更改缓存目录");
        }
        currentBody = offlineCacheDirInfoLocked(activeUserId_);
    }
    std::wstring picked = showPickFolderDialog(L"选择离线视频缓存目录");
    if (picked.empty()) {
        currentBody["changed"] = false;
        currentBody["cancelled"] = true;
        return makeOk(std::move(currentBody));
    }
    return setCustomOfflineCacheDir(expected, wideToUtf8(picked));
}

void StorageManager::ensureUserDirs(const std::string& userId) const {
    ensureDir(userDirFor(userId));
    ensureDir(notesDirFor(userId));
    ensureDir(searchIndexDirFor(userId));
    ensureDir(offlineRootDirFor(userId));
    ensureDir(offlineVideosDirFor(userId));
    ensureDir(offlineTmpDirFor(userId));
}

// MARK: - Shared Prefs helpers
json StorageManager::readSharedPrefsDictLocked() const {
    std::string raw = readFileBytes(prefsPath_);
    if (raw.empty()) return json::object();
    try {
        json obj = json::parse(raw);
        return obj.is_object() ? obj : json::object();
    } catch (...) {
        return json::object();
    }
}

bool StorageManager::writeSharedPrefsDictLocked(const json& obj) const {
    return writeFileAtomic(prefsPath_, obj.dump());
}

// MARK: - Account Context & Legacy Migration (P1-01)
// Missing files are allowed on first run. Never replace an unreadable file
// with an empty object: it may hold the original owner or learning data.
static bool readJsonFile(const std::wstring& path, json& value, bool optional = false) {
    std::string bytes;
    auto st = readFileBytesStrict(path, bytes);
    if (st == FileReadStatus::NotFound) return optional;
    if (st != FileReadStatus::Ok) return false;
    auto parsed = json::parse(bytes, nullptr, false);
    if (parsed.type() != value.type()) return false;
    value = std::move(parsed);
    return true;
}

StorageApiResult StorageManager::sessionErrorLocked() const {
    if (activeUserId_.empty()) return makeErr(403, "no_active_account", "未绑定本地账号");
    return makeErr(409, "account_mismatch", "账号或会话已切换，请重新加载");
}

json StorageManager::legacyDataSummaryLocked() const {
    json hidden = {{"hasUnclaimed", false}, {"notesCount", 0}, {"offlineCount", 0},
                   {"searchIndexCount", 0}, {"hasLearningPrefs", false}};
    json marker = json::object();
    if (!readJsonFile(legacyMigrationPath_, marker, true)) return hidden;
    bool supplement = false;
    try {
        auto state = legacy::claimState(marker, activeUserId_);
        if (state == legacy::Claim::OtherAccount || state == legacy::Claim::Complete) {
            hidden["claimedBy"] = marker.at("claimedBy");
            return hidden;
        }
        supplement = state == legacy::Claim::Supplement;
    } catch (...) { return hidden; }
    if (legacyDismissed_) return hidden;

    int notesCount = static_cast<int>(listFilesInDir(joinPath(baseDir_, L"notes"), L"json").size());
    int searchIndexCount = static_cast<int>(listFilesInDir(joinPath(baseDir_, L"search_index"), L"json").size());
    int offlineCount = 0;
    std::wstring rootOff = joinPath(baseDir_, L"offline");
    std::string offRaw = readFileBytes(joinPath(rootOff, L"index.json"));
    if (!offRaw.empty()) {
        try {
            json arr = json::parse(offRaw);
            if (arr.is_array()) offlineCount = static_cast<int>(arr.size());
        } catch (...) {}
    }
    if (offlineCount == 0) {
        offlineCount += static_cast<int>(listFilesInDir(joinPath(rootOff, L"videos"), L"mp4").size());
        offlineCount += static_cast<int>(listFilesInDir(rootOff, L"mp4").size());
    }

    bool hasLearningPrefs = false;
    json shared = readSharedPrefsDictLocked();
    for (const char* k : kLearningPrefKeys) {
        if (shared.contains(k)) {
            if (shared[k].is_array() && !shared[k].empty()) { hasLearningPrefs = true; break; }
            if (shared[k].is_object() && !shared[k].empty()) { hasLearningPrefs = true; break; }
        }
    }

    bool hasUnclaimed = notesCount > 0 || searchIndexCount > 0 || offlineCount > 0 || hasLearningPrefs;
    json summary = {
        {"hasUnclaimed", hasUnclaimed}, {"notesCount", notesCount}, {"offlineCount", offlineCount},
        {"searchIndexCount", searchIndexCount}, {"hasLearningPrefs", hasLearningPrefs},
    };
    if (supplement) {
        summary["canSupplement"] = hasUnclaimed;
        summary["previousIncomplete"] = true;
        summary["claimedBy"] = activeUserId_;
        if (marker.contains("failedItems")) summary["failedItems"] = marker["failedItems"];
    }
    return summary;
}

json StorageManager::getAccountState() {
    std::lock_guard<std::mutex> lk(ioMu_);
    json shared = readSharedPrefsDictLocked();
    return {
        {"activeUserId", activeUserId_.empty() ? json(nullptr) : json(activeUserId_)},
        {"lastActiveAccount", shared.contains("lastActiveAccount") ? shared["lastActiveAccount"] : json(nullptr)},
        {"knownAccounts", (shared.contains("knownAccounts") && shared["knownAccounts"].is_array()) ? shared["knownAccounts"] : json::array()},
        {"legacyData", legacyDataSummaryLocked()},
    };
}

StorageApiResult StorageManager::setActiveAccount(
    const std::string& userId,
    const std::string& userName,
    const std::string& orgaName,
    bool persistLastActive,
    bool clearLastActive
) {
    std::string target = trimAscii(userId);
    std::lock_guard<std::mutex> lk(ioMu_);
    GUID id{};
    wchar_t uuid[40]{};
    if (FAILED(CoCreateGuid(&id)) || !StringFromGUID2(id, uuid, 40))
        return makeErr(500, "session_failed", "无法创建本地会话");
    json shared = json::object();
    if (!readJsonFile(prefsPath_, shared, true))
        return makeErr(500, "read_failed", "无法读取本地账号设置，已保留原文件");
    if (clearLastActive) {
        shared.erase("lastActiveAccount");
    } else if (!target.empty() && persistLastActive) {
        json entry = {
            {"id", target},
            {"userName", userName},
            {"orgaName", orgaName},
            {"updatedAt", static_cast<double>(nowUnixMillis())},
        };
        shared["lastActiveAccount"] = entry;
        json known = json::array();
        known.push_back(entry);
        if (shared.contains("knownAccounts") && shared["knownAccounts"].is_array()) {
            for (const auto& k : shared["knownAccounts"]) {
                if (k.is_object() && k.value("id", "") != target && known.size() < 10) {
                    known.push_back(k);
                }
            }
        }
        shared["knownAccounts"] = std::move(known);
    }
    if ((clearLastActive || (persistLastActive && !target.empty())) && !writeSharedPrefsDictLocked(shared))
        return makeErr(500, "write_failed", "本地账号设置保存失败");
    sessionId_ = wideToUtf8(uuid);
    legacyDismissed_ = false;
    if (activeUserId_ != target) {
        if (!activeUserId_.empty()) {
            // Pause running downloads belonging to the previous account before switching context
            for (auto& kv : activeJobs_) {
                kv.second->desiredRunId.fetch_add(1);
            }
            for (auto& kv : offlineRecords_) {
                if (kv.second.status == "downloading") {
                    kv.second.status = "paused";
                    kv.second.stage = "已暂停";
                    kv.second.speedBytesPerSec = 0.0;
                }
            }
            saveOfflineIndexLocked(activeUserId_);
        }
        activeJobs_.clear();
        offlineRecords_.clear();
        activeUserId_ = target;
        if (!activeUserId_.empty()) {
            ensureUserDirs(activeUserId_);
            loadOfflineIndexLocked(activeUserId_);
        }
    }

    return makeOk({
        {"activeUserId", activeUserId_.empty() ? json(nullptr) : json(activeUserId_)},
        {"sessionId", sessionId_},
        {"lastActiveAccount", shared.contains("lastActiveAccount") ? shared["lastActiveAccount"] : json(nullptr)},
        {"knownAccounts", (shared.contains("knownAccounts") && shared["knownAccounts"].is_array()) ? shared["knownAccounts"] : json::array()},
        {"legacyData", legacyDataSummaryLocked()},
    });
}

StorageApiResult StorageManager::claimLegacyData(const AccountSession& expected) {
    std::lock_guard<std::mutex> lk(ioMu_);
    if (!expected.matches(activeUserId_, sessionId_)) return sessionErrorLocked();
    const auto& uid = activeUserId_;
    json old = json::object();
    if (!readJsonFile(legacyMigrationPath_, old, true))
        return makeErr(409, "corrupt_marker", "无法读取旧版数据归属记录，已停止导入");
    try {
        if (legacy::claimState(old, uid) == legacy::Claim::OtherAccount)
            return makeErr(409, "already_claimed_by_other", "旧版数据已由其他账号认领");
    } catch (...) {
        return makeErr(409, "corrupt_marker", "旧版数据归属记录损坏，已停止导入");
    }
    json summary = legacyDataSummaryLocked();
    if (!summary.value("hasUnclaimed", false))
        return makeOk({{"claimed", false}, {"legacyData", summary}});

    ensureUserDirs(uid);
    std::vector<std::string> failures;
    json counts = {{"favorites", 0}, {"favoriteLectures", 0}, {"images", 0},
                   {"notes", 0}, {"indices", 0}, {"offline", 0}};
    // Reserve ownership before changing any account data, including on failed
    // imports or interruption. Never trust an old v1 marker as proof of backup.
    const std::wstring backupName = L"legacy_backup_" + std::to_wstring(nowUnixMillis());
    const auto backupDir = joinPath(baseDir_, backupName);
    json marker = {{"claimedBy", uid}, {"claimedAt", nowUnixMillis()}, {"schemaVersion", 2},
                   {"completed", false}, {"backupDir", wideToUtf8(backupName)}};
    if (!writeFileAtomic(legacyMigrationPath_, marker.dump()))
        return makeErr(500, "migration_failed", "无法保存认领记录，尚未导入");
    auto finish = [&]() {
        bool completed = failures.empty();
        marker["completed"] = completed;
        if (!completed) marker["failedItems"] = failures;
        if (!writeFileAtomic(legacyMigrationPath_, marker.dump()))
            return makeErr(500, "migration_failed", "保存迁移记录失败，可由当前账号重试");
        json body = {{"claimed", completed}, {"partial", !completed}, {"failedItems", failures},
                     {"imported", counts}, {"backupDir", wideToUtf8(backupName)},
                     {"legacyData", legacyDataSummaryLocked()}};
        if (completed) return makeOk(std::move(body));
        auto err = makeErr(500, "partial_migration_failed", failures.front() + "。原文件已保留，可重试补导。");
        err.body = std::move(body);
        return err;
    };

    if (!CreateDirectoryW(backupDir.c_str(), nullptr)) {
        failures.push_back("无法创建旧版数据备份目录");
        return finish();
    }
    const auto rootNotes = joinPath(baseDir_, L"notes");
    const auto rootSearch = joinPath(baseDir_, L"search_index");
    const auto rootOffline = joinPath(baseDir_, L"offline");
    if (fileExists(prefsPath_) && !CopyFileW(prefsPath_.c_str(), joinPath(backupDir, L"prefs.json").c_str(), TRUE))
        failures.push_back("备份 prefs.json 失败");
    for (auto dir : {rootNotes, rootSearch, rootOffline}) {
        if (dirExists(dir) && !copyDirectoryRecursive(dir, joinPath(backupDir, baseName(dir))))
            failures.push_back("备份目录失败：" + wideToUtf8(baseName(dir)));
    }
    if (!failures.empty()) return finish();

    auto mergeFile = [&](const std::wstring& src, const std::wstring& dst, const json& empty, auto merge) {
        auto name = wideToUtf8(baseName(src));
        json original = empty, existing = empty;
        if (!readJsonFile(src, original) || !readJsonFile(dst, existing, true)) {
            failures.push_back("读取旧文件或目标文件失败：" + name);
            return;
        }
        try {
            json merged = merge(existing, original);
            if (merged == existing && fileExists(dst)) return;
            if (!writeFileAtomic(dst, merged.dump())) {
                failures.push_back("写入文件失败：" + name);
                return;
            }
            if (src == prefsPath_) {
                for (auto k : {"favorites", "favoriteLectures"}) {
                    if (merged.contains(k)) counts[k] = merged[k].size() - (existing.contains(k) ? existing[k].size() : 0);
                }
            } else if (merged.is_array()) {
                counts["notes"] = counts["notes"].get<size_t>() + merged.size() - existing.size();
            } else {
                counts["indices"] = counts["indices"].get<size_t>() + 1;
            }
        } catch (const std::exception&) {
            failures.push_back("合并失败，原文件已保留：" + name);
        }
    };
    if (fileExists(prefsPath_))
        mergeFile(prefsPath_, userPrefsPathFor(uid), json::object(), legacy::mergePreferences);

    // On conflicts retain both PNGs and point only the newly imported notes
    // at the renamed image. Repeating a partial import reuses byte-identical files.
    const auto dstNotes = notesDirFor(uid);
    std::map<std::string, std::string> images;
    for (const auto& src : listFilesInDir(rootNotes, L"png")) {
        const auto name = baseName(src);
        const auto stem = name.substr(0, name.size() - 4);
        std::string bytes;
        if (readFileBytesStrict(src, bytes) != FileReadStatus::Ok || bytes.empty()) {
            failures.push_back("读取旧版截图失败：" + wideToUtf8(name));
            continue;
        }
        for (int n = 0; ; ++n) {
            auto candidate = n == 0 ? name : L"legacy_" + stem + (n > 1 ? L"_" + std::to_wstring(n) : L"") + L".png";
            auto dst = joinPath(dstNotes, candidate);
            std::string other;
            auto st = readFileBytesStrict(dst, other);
            if (st == FileReadStatus::Ok && other != bytes) continue;
            if (st == FileReadStatus::Failed || (st == FileReadStatus::NotFound && !writeFileAtomic(dst, bytes))) {
                failures.push_back("保存截图失败：" + wideToUtf8(name));
                break;
            }
            if (st == FileReadStatus::NotFound) counts["images"] = counts["images"].get<size_t>() + 1;
            images[wideToUtf8(name)] = wideToUtf8(candidate);
            break;
        }
    }
    for (const auto& src : listFilesInDir(rootNotes, L"json")) {
        mergeFile(src, joinPath(dstNotes, baseName(src)), json::array(),
                  [&](const json& dst, const json& oldNotes) { return legacy::mergeNotes(dst, oldNotes, images); });
    }
    for (const auto& src : listFilesInDir(rootSearch, L"json"))
        mergeFile(src, joinPath(searchIndexDirFor(uid), baseName(src)), json::object(), legacy::mergeIndex);

    const auto dstVideos = offlineVideosDirFor(uid);
    for (const auto& dir : {joinPath(rootOffline, L"videos"), rootOffline}) {
        for (const auto& src : listFilesInDir(dir, L"mp4")) {
            auto dst = joinPath(dstVideos, baseName(src));
            if (fileExists(dst)) continue;
            // A failed transfer must not leave a short destination that is
            // mistaken for an already-imported video on the next attempt.
            auto staging = dst + L".import";
            if (!CopyFileW(src.c_str(), staging.c_str(), FALSE) || !MoveFileExW(staging.c_str(), dst.c_str(), MOVEFILE_WRITE_THROUGH)) {
                DeleteFileW(staging.c_str());
                failures.push_back("复制缓存文件失败：" + wideToUtf8(baseName(src)));
            }
        }
    }
    json records = json::array(), current = json::array();
    if (!readJsonFile(joinPath(rootOffline, L"index.json"), records, true) ||
        !readJsonFile(offlineIndexPathFor(uid), current, true)) {
        failures.push_back("读取缓存索引失败");
    } else if (!records.empty()) {
        std::vector<std::string> added;
        for (auto& item : records) {
            try {
                OfflineRecord rec = OfflineRecord::fromJson(item);
                if (rec.courId.empty()) throw std::runtime_error("缺少课次 ID");
                if (offlineRecords_.count(rec.courId)) continue;
                auto exists = [&](const std::string& name) {
                    return !name.empty() && fileExists(joinPath(dstVideos, baseName(utf8ToWide(name))));
                };
                if (rec.status == "done" && (!exists(rec.fileName) ||
                    (!rec.secondaryFileName.empty() && !exists(rec.secondaryFileName)))) {
                    failures.push_back("缓存文件缺失：" + rec.courId);
                    continue;
                }
                if (rec.status == "downloading") {
                    rec.status = "paused";
                    rec.stage = "已暂停";
                }
                added.push_back(rec.courId);
                offlineRecords_[rec.courId] = std::move(rec);
            } catch (...) {
                failures.push_back("旧版缓存记录无效");
            }
        }
        if (!added.empty() && !saveOfflineIndexLocked(uid)) {
            for (const auto& key : added) offlineRecords_.erase(key);
            failures.push_back("保存缓存索引失败");
        } else {
            counts["offline"] = added.size();
        }
    }
    return finish();
}

StorageApiResult StorageManager::dismissLegacyData(const AccountSession& expected) {
    std::lock_guard<std::mutex> lk(ioMu_);
    if (!expected.matches(activeUserId_, sessionId_)) return sessionErrorLocked();
    // Dismiss this session only. A reminder must never erase a partial claim.
    legacyDismissed_ = true;
    return makeOk({{"ok", true}});
}

StorageApiResult StorageManager::readPrefs(const AccountSession& expected, bool sharedOnly) {
    std::lock_guard<std::mutex> lk(ioMu_);
    if (!sharedOnly && !expected.matches(activeUserId_, sessionId_)) return sessionErrorLocked();
    json shared = json::object(), result = json::object();
    if (!readJsonFile(prefsPath_, shared, true))
        return makeErr(500, "read_failed", "无法读取本地设置");
    for (auto key : kSharedPrefKeys) if (shared.contains(key)) result[key] = shared[key];
    if (!sharedOnly) {
        json data = json::object();
        if (!readJsonFile(userPrefsPathFor(activeUserId_), data, true))
            return makeErr(500, "read_failed", "无法读取学习数据，已保留原文件");
        for (auto key : kLearningPrefKeys) if (data.contains(key)) result[key] = data[key];
    }
    return makeOk(std::move(result));
}

StorageApiResult StorageManager::writePrefs(const AccountSession& expected, const std::string& data) {
    json incoming;
    try {
        incoming = json::parse(data);
        if (!incoming.is_object()) return makeErr(400, "invalid_json", "偏好数据格式无效");
    } catch (...) {
        return makeErr(400, "invalid_json", "偏好数据格式无效");
    }

    std::lock_guard<std::mutex> lk(ioMu_);
    bool hasLearning = false;
    for (auto key : kLearningPrefKeys) hasLearning |= incoming.contains(key);
    if (hasLearning && !expected.matches(activeUserId_, sessionId_)) return sessionErrorLocked();
    json shared = json::object();
    if (!readJsonFile(prefsPath_, shared, true))
        return makeErr(500, "read_failed", "无法读取原有设置，已保留原文件");
    for (auto it = incoming.begin(); it != incoming.end(); ++it) {
        if (isSharedPrefKey(it.key())) shared[it.key()] = it.value();
    }
    if (!writeSharedPrefsDictLocked(shared)) return makeErr(500, "write_failed", "保存偏好设置失败");
    if (hasLearning) {
        ensureUserDirs(activeUserId_);
        std::wstring upPath = userPrefsPathFor(activeUserId_);
        json userObj = json::object();
        if (!readJsonFile(upPath, userObj, true))
            return makeErr(500, "read_failed", "无法读取学习数据，已保留原文件");
        for (auto it = incoming.begin(); it != incoming.end(); ++it) {
            if (isLearningPrefKey(it.key())) userObj[it.key()] = it.value();
        }
        if (!writeFileAtomic(upPath, userObj.dump())) {
            return makeErr(500, "write_failed", "保存学习数据失败");
        }
    }
    return makeOk({{"ok", true}});
}

StorageApiResult StorageManager::readUserData(const AccountSession& expected) {
    std::lock_guard<std::mutex> lk(ioMu_);
    if (!expected.matches(activeUserId_, sessionId_)) return sessionErrorLocked();
    std::string raw;
    FileReadStatus st = readFileBytesStrict(userPrefsPathFor(activeUserId_), raw);
    if (st == FileReadStatus::NotFound) {
        return makeOk({
            {"favorites", json::array()},
            {"favoriteLectures", json::array()},
            {"courseRemarks", json::object()},
            {"watchProgress", json::object()},
        });
    }
    if (st == FileReadStatus::Failed) {
        return makeErr(500, "read_failed", "读取用户学习数据失败");
    }
    try {
        json obj = json::parse(raw);
        if (!obj.is_object()) return makeErr(409, "corrupt_user_data", "用户学习数据格式异常");
        return makeOk(std::move(obj));
    } catch (...) {
        return makeErr(409, "corrupt_user_data", "用户学习数据解析失败");
    }
}

StorageApiResult StorageManager::writeUserData(const AccountSession& expected, const std::string& data) {
    json incoming;
    try {
        incoming = json::parse(data);
        if (!incoming.is_object()) return makeErr(400, "invalid_json", "学习数据格式无效");
    } catch (...) {
        return makeErr(400, "invalid_json", "学习数据格式无效");
    }
    std::lock_guard<std::mutex> lk(ioMu_);
    if (!expected.matches(activeUserId_, sessionId_)) return sessionErrorLocked();
    ensureUserDirs(activeUserId_);
    json userObj = json::object();
    for (const char* lkKey : kLearningPrefKeys) {
        if (incoming.contains(lkKey)) userObj[lkKey] = incoming[lkKey];
    }
    if (!writeFileAtomic(userPrefsPathFor(activeUserId_), userObj.dump())) {
        return makeErr(500, "write_failed", "保存学习数据失败");
    }
    return makeOk({{"ok", true}});
}

// MARK: - Search Index (per-account isolated)
StorageApiResult StorageManager::readAllSearchIndices(const AccountSession& expected) {
    std::lock_guard<std::mutex> lk(ioMu_);
    if (!expected.matches(activeUserId_, sessionId_)) return sessionErrorLocked();
    json courses = json::object();
    for (const auto& file : listFilesInDir(searchIndexDirFor(activeUserId_), L"json")) {
        std::string raw = readFileBytes(file);
        if (raw.empty()) continue;
        try {
            json obj = json::parse(raw);
            if (!obj.is_object()) continue;
            std::string key = obj.value("teclId", "");
            if (key.empty()) {
                std::wstring bn = baseName(file);
                size_t dot = bn.find_last_of(L'.');
                key = wideToUtf8(dot == std::wstring::npos ? bn : bn.substr(0, dot));
            }
            courses[key] = std::move(obj);
        } catch (...) {}
    }
    return makeOk({{"courses", std::move(courses)}});
}

StorageApiResult StorageManager::writeSearchIndex(const AccountSession& expected, const std::string& teclId, const std::string& data) {
    std::string trimmed = trimAscii(teclId);
    if (trimmed.empty()) return makeErr(400, "invalid_id", "缺少课程 ID");
    json obj;
    try {
        obj = json::parse(data);
        if (!obj.is_object()) return makeErr(400, "invalid_json", "索引数据格式无效");
    } catch (...) {
        return makeErr(400, "invalid_json", "索引数据格式无效");
    }
    std::lock_guard<std::mutex> lk(ioMu_);
    if (!expected.matches(activeUserId_, sessionId_)) return sessionErrorLocked();
    ensureUserDirs(activeUserId_);
    obj["teclId"] = trimmed;
    if (!writeFileAtomic(searchIndexFileFor(trimmed, activeUserId_), obj.dump())) {
        return makeErr(500, "write_failed", "写入索引文件失败");
    }
    return makeOk({{"ok", true}});
}

StorageApiResult StorageManager::clearAllSearchIndices(const AccountSession& expected) {
    std::lock_guard<std::mutex> lk(ioMu_);
    if (!expected.matches(activeUserId_, sessionId_)) return sessionErrorLocked();
    bool ok = true;
    for (const auto& file : listFilesInDir(searchIndexDirFor(activeUserId_), L"json")) {
        if (!DeleteFileW(file.c_str())) ok = false;
    }
    if (!ok) return makeErr(500, "delete_failed", "部分索引文件删除失败");
    return makeOk({{"ok", true}});
}

// MARK: - Notes (P1-01 isolated + P1-02 strict error handling & corruption protection)
std::string StorageManager::backupCorruptNotesFileLocked(const std::wstring& path) const {
    std::wstring bakPath = path + L".corrupt." + std::to_wstring(nowUnixSeconds()) + L".bak";
    if (!fileExists(bakPath)) {
        if (!CopyFileW(path.c_str(), bakPath.c_str(), TRUE)) return {};
    }
    return wideToUtf8(baseName(bakPath));
}

StorageApiResult StorageManager::listNotes(const AccountSession& expected, const std::string& courId) {
    std::lock_guard<std::mutex> lk(ioMu_);
    if (!expected.matches(activeUserId_, sessionId_)) return sessionErrorLocked();
    std::wstring file = notesFileFor(courId, activeUserId_);
    std::string raw;
    FileReadStatus st = readFileBytesStrict(file, raw);
    if (st == FileReadStatus::NotFound) return makeOk({{"notes", json::array()}});
    if (st == FileReadStatus::Failed) return makeErr(500, "read_failed", "读取笔记文件失败");
    if (raw.empty()) {
        std::string bak = backupCorruptNotesFileLocked(file);
        return makeErr(409, "corrupt_notes_file", "笔记文件已损坏，已保留原文件" + (bak.empty() ? "" : "（备份：" + bak + "）"));
    }
    try {
        json arr = json::parse(raw);
        if (!arr.is_array()) {
            std::string bak = backupCorruptNotesFileLocked(file);
            return makeErr(409, "corrupt_notes_file", "笔记文件格式损坏，已保留原文件" + (bak.empty() ? "" : "（备份：" + bak + "）"));
        }
        return makeOk({{"notes", std::move(arr)}});
    } catch (...) {
        std::string bak = backupCorruptNotesFileLocked(file);
        return makeErr(409, "corrupt_notes_file", "笔记文件解析失败，已保留原文件" + (bak.empty() ? "" : "（备份：" + bak + "）"));
    }
}

StorageApiResult StorageManager::listAllNotes(const AccountSession& expected) {
    std::lock_guard<std::mutex> lk(ioMu_);
    if (!expected.matches(activeUserId_, sessionId_)) return sessionErrorLocked();
    std::vector<json> all;
    for (const auto& file : listFilesInDir(notesDirFor(activeUserId_), L"json")) {
        std::wstring bn = baseName(file);
        size_t dot = bn.find_last_of(L'.');
        std::string fallbackCourId = wideToUtf8(dot == std::wstring::npos ? bn : bn.substr(0, dot));
        std::string raw = readFileBytes(file);
        if (raw.empty()) continue;
        try {
            json arr = json::parse(raw);
            if (!arr.is_array()) continue;
            for (auto& item : arr) {
                if (!item.is_object()) continue;
                if (!item.contains("courId") || item["courId"].is_null()) {
                    item["courId"] = fallbackCourId;
                }
                all.push_back(std::move(item));
            }
        } catch (...) {}
    }
    std::sort(all.begin(), all.end(), [](const json& a, const json& b) {
        return a.value("createdAt", 0.0) > b.value("createdAt", 0.0);
    });
    json out = json::array();
    for (auto& item : all) out.push_back(std::move(item));
    return makeOk({{"notes", std::move(out)}});
}

StorageApiResult StorageManager::createNote(const AccountSession& expected, const std::string& courId, const json& payload) {
    std::string uid;
    std::wstring uNotesDir;
    std::wstring file;
    {
        std::lock_guard<std::mutex> lk(ioMu_);
        if (!expected.matches(activeUserId_, sessionId_)) return sessionErrorLocked();
        uid = activeUserId_;
        ensureUserDirs(uid);
        uNotesDir = notesDirFor(uid);
        file = notesFileFor(courId, uid);
    }

    std::string noteId = generateNoteId();
    double timeSec = payload.value("timeSec", 0.0);
    std::string text = payload.value("text", "");

    std::string imageName;
    std::string imageUrl;
    std::wstring writtenImgPath;
    if (payload.contains("imageDataUrl") && payload["imageDataUrl"].is_string()) {
        std::string dataUrl = payload["imageDataUrl"].get<std::string>();
        if (!dataUrl.empty()) {
            const std::string prefix = "data:image/png;base64,";
            if (dataUrl.rfind(prefix, 0) != 0) {
                return makeErr(400, "invalid_image", "截图格式无效（仅支持 PNG）");
            }
            std::vector<uint8_t> png = base64Decode(dataUrl.substr(prefix.size()));
            if (!hasPngHeader(png)) {
                return makeErr(400, "invalid_image", "截图数据损坏，无法保存");
            }
            imageName = sanitizeToken(courId) + "_" + noteId + ".png";
            writtenImgPath = joinPath(uNotesDir, utf8ToWide(imageName));
            if (!writeFileAtomic(writtenImgPath, png.data(), png.size())) {
                return makeErr(500, "image_write_failed", "保存截图失败（请检查磁盘空间或权限）");
            }
            imageUrl = "/local/note-image/" + imageName;
        }
    }

    auto rollbackImg = [&]() {
        if (!writtenImgPath.empty()) DeleteFileW(writtenImgPath.c_str());
    };

    json note = {
        {"id", noteId},
        {"courId", courId},
        {"timeSec", timeSec},
        {"text", text},
        {"createdAt", static_cast<double>(nowUnixMillis())},
    };
    for (const char* k : {"slideTitle", "courseName", "teclId", "teacherName"}) {
        if (payload.contains(k) && payload[k].is_string()) {
            std::string val = payload[k].get<std::string>();
            if (!val.empty()) note[k] = val;
        }
    }
    if (!imageName.empty()) {
        note["imageName"] = imageName;
        note["imageUrl"] = imageUrl;
    }

    std::lock_guard<std::mutex> lk(ioMu_);
    if (!expected.matches(activeUserId_, sessionId_)) {
        rollbackImg();
        return makeErr(409, "account_changed", "账号已切换，已取消保存笔记");
    }

    json existing = json::array();
    std::string raw;
    FileReadStatus st = readFileBytesStrict(file, raw);
    if (st == FileReadStatus::Failed) {
        rollbackImg();
        return makeErr(500, "read_failed", "读取现有笔记失败");
    }
    if (st == FileReadStatus::Ok) {
        if (raw.empty()) {
            rollbackImg();
            std::string bak = backupCorruptNotesFileLocked(file);
            return makeErr(409, "corrupt_notes_file", "现有笔记文件已损坏，已保护原文件未被覆盖" + (bak.empty() ? "" : "（备份：" + bak + "）"));
        }
        try {
            json parsed = json::parse(raw);
            if (!parsed.is_array()) {
                rollbackImg();
                std::string bak = backupCorruptNotesFileLocked(file);
                return makeErr(409, "corrupt_notes_file", "现有笔记文件格式损坏，已保护原文件未被覆盖" + (bak.empty() ? "" : "（备份：" + bak + "）"));
            }
            existing = std::move(parsed);
        } catch (...) {
            rollbackImg();
            std::string bak = backupCorruptNotesFileLocked(file);
            return makeErr(409, "corrupt_notes_file", "现有笔记文件解析失败，已保护原文件未被覆盖" + (bak.empty() ? "" : "（备份：" + bak + "）"));
        }
    }

    existing.insert(existing.begin(), note);
    if (!writeFileAtomic(file, existing.dump())) {
        rollbackImg();
        return makeErr(500, "write_failed", "写入笔记文件失败（请检查磁盘空间或权限）");
    }
    return makeOk({{"note", note}});
}

StorageApiResult StorageManager::updateNote(const AccountSession& expected, const std::string& courId, const std::string& noteId, const std::string& text) {
    std::lock_guard<std::mutex> lk(ioMu_);
    if (!expected.matches(activeUserId_, sessionId_)) return sessionErrorLocked();
    std::wstring file = notesFileFor(courId, activeUserId_);
    std::string raw;
    FileReadStatus st = readFileBytesStrict(file, raw);
    if (st == FileReadStatus::NotFound) return makeErr(404, "not_found", "笔记文件不存在");
    if (st == FileReadStatus::Failed) return makeErr(500, "read_failed", "读取笔记失败");
    json arr;
    try {
        arr = json::parse(raw);
        if (!arr.is_array()) throw std::runtime_error("not array");
    } catch (...) {
        std::string bak = backupCorruptNotesFileLocked(file);
        return makeErr(409, "corrupt_notes_file", "笔记文件已损坏，已保留原文件" + (bak.empty() ? "" : "（备份：" + bak + "）"));
    }
    for (auto& item : arr) {
        if (item.is_object() && item.value("id", "") == noteId) {
            item["text"] = text;
            item["updatedAt"] = static_cast<double>(nowUnixMillis());
            json updated = item;
            if (!writeFileAtomic(file, arr.dump())) {
                return makeErr(500, "write_failed", "保存笔记修改失败");
            }
            return makeOk({{"note", updated}});
        }
    }
    return makeErr(404, "not_found", "未找到该条笔记");
}

StorageApiResult StorageManager::deleteNote(const AccountSession& expected, const std::string& courId, const std::string& noteId) {
    std::lock_guard<std::mutex> lk(ioMu_);
    if (!expected.matches(activeUserId_, sessionId_)) return sessionErrorLocked();
    std::wstring uNotesDir = notesDirFor(activeUserId_);
    std::wstring file = notesFileFor(courId, activeUserId_);
    std::string raw;
    FileReadStatus st = readFileBytesStrict(file, raw);
    if (st == FileReadStatus::NotFound) return makeErr(404, "not_found", "未找到该条笔记");
    if (st == FileReadStatus::Failed) return makeErr(500, "read_failed", "读取笔记失败");
    json arr;
    try {
        arr = json::parse(raw);
        if (!arr.is_array()) throw std::runtime_error("not array");
    } catch (...) {
        std::string bak = backupCorruptNotesFileLocked(file);
        return makeErr(409, "corrupt_notes_file", "笔记文件已损坏，已保留原文件" + (bak.empty() ? "" : "（备份：" + bak + "）"));
    }
    json kept = json::array();
    std::vector<std::wstring> imagesToRemove;
    bool found = false;
    for (auto& item : arr) {
        if (item.is_object() && item.value("id", "") == noteId) {
            found = true;
            if (item.contains("imageName") && item["imageName"].is_string()) {
                std::wstring safe = baseName(utf8ToWide(item["imageName"].get<std::string>()));
                if (!safe.empty()) imagesToRemove.push_back(joinPath(uNotesDir, safe));
            }
        } else {
            kept.push_back(std::move(item));
        }
    }
    if (!found) return makeErr(404, "not_found", "未找到该条笔记");
    // Write JSON BEFORE deleting screenshot images so failure preserves consistency
    if (!writeFileAtomic(file, kept.dump())) {
        return makeErr(500, "write_failed", "删除笔记失败");
    }
    for (const auto& imgPath : imagesToRemove) {
        DeleteFileW(imgPath.c_str());
    }
    return makeOk({{"ok", true}});
}

bool StorageManager::noteImagePath(const AccountSession& expected, const std::string& fileName, std::wstring& outPath, StorageApiResult& outErr) {
    std::lock_guard<std::mutex> lk(ioMu_);
    outPath.clear();
    if (!expected.matches(activeUserId_, sessionId_)) {
        outErr = sessionErrorLocked();
        return false;
    }
    std::wstring safe = baseName(utf8ToWide(fileName));
    if (safe.empty() || fileExtensionLower(safe) != L"png") return true;
    std::wstring full = joinPath(notesDirFor(activeUserId_), safe);
    if (fileExists(full)) outPath = full;
    return true;
}

// MARK: - Dialogs & Export
std::wstring StorageManager::showSaveDialog(const std::wstring& defaultName, const std::wstring& title, const std::wstring& filter) {
    std::wstring chosen;
    runOnUiSync([&]() {
        wchar_t fileBuf[MAX_PATH * 4]{};
        std::wstring cleanName = sanitizeWindowsFilename(defaultName, L"export");
        wcsncpy(fileBuf, cleanName.c_str(), ARRAYSIZE(fileBuf) - 1);

        OPENFILENAMEW ofn{};
        ofn.lStructSize = sizeof(ofn);
        ofn.hwndOwner = ownerHwnd_;
        ofn.lpstrFilter = filter.c_str();
        ofn.lpstrFile = fileBuf;
        ofn.nMaxFile = ARRAYSIZE(fileBuf);
        ofn.lpstrTitle = title.c_str();
        ofn.Flags = OFN_OVERWRITEPROMPT | OFN_PATHMUSTEXIST | OFN_NOCHANGEDIR;
        if (GetSaveFileNameW(&ofn)) {
            chosen = fileBuf;
        }
    });
    return chosen;
}

std::wstring StorageManager::showPickFolderDialog(const std::wstring& title) {
    std::wstring chosen;
    runOnUiSync([&]() {
        IFileOpenDialog* dlg = nullptr;
        if (FAILED(CoCreateInstance(CLSID_FileOpenDialog, nullptr, CLSCTX_INPROC_SERVER, IID_PPV_ARGS(&dlg))) || !dlg) {
            return;
        }
        DWORD opts = 0;
        dlg->GetOptions(&opts);
        dlg->SetOptions(opts | FOS_PICKFOLDERS | FOS_FORCEFILESYSTEM | FOS_NOCHANGEDIR);
        dlg->SetTitle(title.c_str());
        if (SUCCEEDED(dlg->Show(ownerHwnd_))) {
            IShellItem* item = nullptr;
            if (SUCCEEDED(dlg->GetResult(&item)) && item) {
                PWSTR path = nullptr;
                if (SUCCEEDED(item->GetDisplayName(SIGDN_FILESYSPATH, &path)) && path) {
                    chosen = path;
                    CoTaskMemFree(path);
                }
                item->Release();
            }
        }
        dlg->Release();
    });
    return chosen;
}

void StorageManager::revealInExplorer(const std::wstring& path) {
    if (path.empty()) return;
    auto fn = [path]() {
        PIDLIST_ABSOLUTE pidl = ILCreateFromPathW(path.c_str());
        if (pidl) {
            SHOpenFolderAndSelectItems(pidl, 0, nullptr, 0);
            ILFree(pidl);
        } else {
            ShellExecuteW(nullptr, L"open", path.c_str(), nullptr, nullptr, SW_SHOWDEFAULT);
        }
    };
    if (dispatchUi_) dispatchUi_(fn);
    else fn();
}

template <size_t N>
static std::wstring makeFilter(const wchar_t (&arr)[N]) {
    return std::wstring(arr, N - 1);
}

bool StorageManager::saveTextFileWithDialog(const std::string& defaultName, const std::string& content, const std::string& title) {
    std::wstring ext = fileExtensionLower(utf8ToWide(defaultName));
    std::wstring filter = makeFilter(L"所有文件 (*.*)\0*.*\0");
    if (ext == L"srt") filter = makeFilter(L"SRT 字幕 (*.srt)\0*.srt\0所有文件 (*.*)\0*.*\0");
    else if (ext == L"txt") filter = makeFilter(L"文本文件 (*.txt)\0*.txt\0所有文件 (*.*)\0*.*\0");
    else if (ext == L"md") filter = makeFilter(L"Markdown (*.md)\0*.md\0所有文件 (*.*)\0*.*\0");

    std::wstring dest = showSaveDialog(utf8ToWide(defaultName), utf8ToWide(title), filter);
    if (dest.empty()) return false;
    bool ok = writeFileAtomic(dest, content);
    if (ok) revealInExplorer(dest);
    return ok;
}

int StorageManager::saveTextFilesToFolderWithDialog(
    const std::string& folderName,
    const std::vector<std::pair<std::string, std::string>>& files,
    const std::string& title
) {
    if (files.empty()) return 0;
    std::wstring baseFolder = sanitizeWindowsFilename(utf8ToWide(folderName), L"字幕导出");
    std::wstring parentDir = showPickFolderDialog(utf8ToWide(title));
    if (parentDir.empty()) return 0;
    std::wstring targetDir = joinPath(parentDir, baseFolder);
    if (!ensureDir(targetDir)) return 0;

    int written = 0;
    for (const auto& kv : files) {
        std::wstring safeName = sanitizeWindowsFilename(baseName(utf8ToWide(kv.first)), L"file.txt");
        if (writeFileAtomic(joinPath(targetDir, safeName), kv.second)) {
            ++written;
        }
    }
    if (written > 0) revealInExplorer(targetDir);
    return written;
}

static bool isValidPartFile(const std::wstring& path) {
    return fileExists(path) && getFileSize(path) >= 1024 && !isTextOrHtmlFileHeader(path);
}

bool StorageManager::resolveExportNotesDirLocked(
    const AccountSession& expected,
    bool needsImages,
    std::wstring& outDir,
    StorageApiResult& outErr
) const {
    outDir.clear();
    bool hasHeaders = !expected.userId.empty() || !expected.sessionId.empty();
    if (hasHeaders || needsImages) {
        if (!expected.matches(activeUserId_, sessionId_)) {
            outErr = sessionErrorLocked();
            return false;
        }
        outDir = notesDirFor(activeUserId_);
    }
    return true;
}

StorageApiResult StorageManager::saveMarkdownBundleWithDialog(
    const AccountSession& expected,
    const std::string& defaultName,
    const std::string& content,
    const std::vector<std::string>& imageNames
) {
    std::wstring notesDir;
    {
        std::lock_guard<std::mutex> lk(ioMu_);
        StorageApiResult err;
        if (!resolveExportNotesDirLocked(expected, !imageNames.empty(), notesDir, err)) {
            return err;
        }
    }

    std::vector<std::pair<std::wstring, std::wstring>> validImages;
    if (!notesDir.empty()) {
        for (const auto& raw : imageNames) {
            std::wstring safe = baseName(utf8ToWide(raw));
            if (safe.empty() || fileExtensionLower(safe) != L"png") continue;
            std::wstring full = joinPath(notesDir, safe);
            if (fileExists(full)) validImages.emplace_back(safe, full);
        }
    }

    std::wstring base = utf8ToWide(defaultName);
    if (fileExtensionLower(base) == L"md" && base.size() > 3) base.resize(base.size() - 3);
    std::wstring cleanBase = sanitizeWindowsFilename(base, L"补天笔记导出");

    if (validImages.empty()) {
        std::wstring filter = makeFilter(L"Markdown 笔记 (*.md)\0*.md\0所有文件 (*.*)\0*.*\0");
        std::wstring dest = showSaveDialog(cleanBase + L".md", L"导出 Markdown 笔记", filter);
        if (dest.empty()) return makeOk({{"saved", false}, {"cancelled", true}});
        if (!writeFileAtomic(dest, content)) {
            StorageApiResult err = makeErr(500, "export_failed", "写入 Markdown 文件失败");
            err.body = {{"saved", false}, {"cancelled", false}, {"error", "写入 Markdown 文件失败"}};
            return err;
        }
        revealInExplorer(dest);
        return makeOk({{"saved", true}, {"cancelled", false}});
    }

    std::wstring parentDir = showPickFolderDialog(L"选择保存目录（将创建同名笔记文件夹，含 Markdown 和 images/ 截图）");
    if (parentDir.empty()) return makeOk({{"saved", false}, {"cancelled", true}});

    std::wstring targetDir = joinPath(parentDir, cleanBase);
    if (dirExists(targetDir) || fileExists(targetDir)) {
        int idx = 2;
        while (dirExists(joinPath(parentDir, cleanBase + L"_" + std::to_wstring(idx))) ||
               fileExists(joinPath(parentDir, cleanBase + L"_" + std::to_wstring(idx)))) {
            ++idx;
        }
        targetDir = joinPath(parentDir, cleanBase + L"_" + std::to_wstring(idx));
    }
    std::wstring imagesDir = joinPath(targetDir, L"images");
    if (!ensureDir(imagesDir)) {
        StorageApiResult err = makeErr(500, "export_failed", "创建导出目录失败");
        err.body = {{"saved", false}, {"cancelled", false}, {"error", "创建导出目录失败"}};
        return err;
    }

    std::wstring mdName = sanitizeWindowsFilename(baseName(targetDir), L"笔记") + L".md";
    std::wstring mdPath = joinPath(targetDir, mdName);
    if (!writeFileAtomic(mdPath, content)) {
        StorageApiResult err = makeErr(500, "export_failed", "写入 Markdown 文件失败");
        err.body = {{"saved", false}, {"cancelled", false}, {"error", "写入 Markdown 文件失败"}};
        return err;
    }
    int copied = 0;
    for (const auto& item : validImages) {
        if (!CopyFileW(item.second.c_str(), joinPath(imagesDir, item.first).c_str(), FALSE)) {
            StorageApiResult err = makeErr(500, "export_failed", "复制截图文件失败");
            err.body = {{"saved", false}, {"cancelled", false}, {"error", "复制截图文件失败"}};
            return err;
        }
        ++copied;
    }
    revealInExplorer(mdPath);
    return makeOk({{"saved", true}, {"cancelled", false}, {"imagesCopied", copied}});
}

std::string StorageManager::buildNotesHtmlDocument(
    const std::wstring& notesDir,
    const std::string& courseName,
    const std::string& lectureTitle,
    const std::string& teacherName,
    const json& notes
) {
    std::vector<json> sorted;
    if (notes.is_array()) {
        for (const auto& item : notes) {
            if (item.is_object()) sorted.push_back(item);
        }
    }
    std::sort(sorted.begin(), sorted.end(), [](const json& a, const json& b) {
        return a.value("timeSec", 0.0) < b.value("timeSec", 0.0);
    });

    std::string cards;
    for (const auto& item : sorted) {
        double timeSec = item.value("timeSec", 0.0);
        std::string timeLabel = formatClock(timeSec);
        std::string slideTitle = trimAscii(item.value("slideTitle", ""));
        std::string text = trimAscii(item.value("text", ""));

        std::string imgTag;
        if (!notesDir.empty() && item.contains("imageName") && item["imageName"].is_string()) {
            std::wstring safe = baseName(utf8ToWide(item["imageName"].get<std::string>()));
            if (!safe.empty() && fileExtensionLower(safe) == L"png") {
                std::wstring p = joinPath(notesDir, safe);
                if (fileExists(p)) {
                    std::string bytes = readFileBytes(p);
                    if (!bytes.empty()) {
                        imgTag = "<img src=\"data:image/png;base64," + base64Encode(bytes) +
                                 "\" alt=\"课堂截图 " + escapeHtml(timeLabel) + "\" />";
                    }
                }
            }
        }

        std::string escapedText = escapeHtml(text);
        std::string textHtml;
        if (!escapedText.empty()) {
            std::string br;
            for (char c : escapedText) {
                if (c == '\n') br += "<br/>";
                else br.push_back(c);
            }
            textHtml = "<p>" + br + "</p>";
        }
        std::string slideHtml = slideTitle.empty() ? "" : ("<span class=\"slide\">" + escapeHtml(slideTitle) + "</span>");
        cards += "<article class=\"note\"><div class=\"note-head\"><span class=\"badge\">" +
                 escapeHtml(timeLabel) + "</span>" + slideHtml + "</div>" + imgTag + textHtml + "</article>\n";
    }

    std::string meta = escapeHtml(lectureTitle);
    if (!teacherName.empty()) meta += " · 主讲：" + escapeHtml(teacherName);
    meta += " · 导出：" + formatCurrentDateTime() + " · 共 " + std::to_string(sorted.size()) + " 条笔记";

    return R"(<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>)" + escapeHtml(courseName) + R"( · 课堂笔记</title>
  <style>
    @page { size: A4; margin: 14mm 14mm 16mm 14mm; }
    :root { color-scheme: light dark; }
    body { font-family: "Microsoft YaHei UI", "Microsoft YaHei", -apple-system, sans-serif; margin: 0; padding: 32px 20px; background: #F7F7FA; color: #1E1F26; line-height: 1.65; }
    .wrap { max-width: 820px; margin: 0 auto; }
    header { margin-bottom: 24px; padding-bottom: 14px; border-bottom: 1px solid rgba(30,31,38,0.12); }
    h1 { margin: 0 0 8px; font-size: 24px; font-weight: 700; }
    .meta { font-size: 12.5px; color: #646674; }
    .note { background: #FFFFFF; border-radius: 14px; padding: 18px; margin-bottom: 14px; border: 1px solid rgba(30,31,38,0.08); break-inside: avoid; }
    .note-head { display: flex; align-items: center; gap: 10px; margin-bottom: 10px; }
    .badge { display: inline-block; padding: 2px 10px; border-radius: 999px; background: #DEE1F9; color: #3D497A; font-size: 12px; font-weight: 600; font-variant-numeric: tabular-nums; }
    .slide { font-size: 12.5px; color: #646674; }
    img { display: block; width: 100%; max-height: 360px; object-fit: contain; border-radius: 8px; margin: 6px 0 10px; border: 1px solid rgba(30,31,38,0.08); }
    p { margin: 0; font-size: 13.5px; white-space: pre-wrap; }
    @media (prefers-color-scheme: dark) {
      body { background: #0D0E12; color: #E5E4F0; }
      header { border-bottom-color: rgba(229,228,240,0.12); }
      .meta, .slide { color: #9A9BA8; }
      .note { background: #181920; border-color: rgba(229,228,240,0.08); }
      .badge { background: #373A4D; color: #BDC5EE; }
      img { border-color: rgba(229,228,240,0.1); }
    }
    @media print {
      body { background: #FFFFFF !important; color: #1E1F26 !important; padding: 0; }
      .note { background: #FFFFFF !important; border-color: #E2E4EC !important; box-shadow: none; }
      .meta, .slide { color: #5E6270 !important; }
      .badge { background: #E5E8FA !important; color: #343F6D !important; }
    }
  </style>
</head>
<body>
  <div class="wrap">
    <header>
      <h1>)" + escapeHtml(courseName) + R"(</h1>
      <div class="meta">)" + meta + R"(</div>
    </header>
    )" + cards + R"(
  </div>
</body>
</html>)";
}

static bool notesArrayHasImage(const json& notes) {
    if (!notes.is_array()) return false;
    for (const auto& item : notes) {
        if (item.is_object() && item.contains("imageName") && item["imageName"].is_string() &&
            !item["imageName"].get<std::string>().empty()) {
            return true;
        }
    }
    return false;
}

StorageApiResult StorageManager::exportNotesHTMLWithDialog(
    const AccountSession& expected,
    const std::string& defaultName,
    const std::string& courseName,
    const std::string& lectureTitle,
    const std::string& teacherName,
    const json& notes
) {
    std::wstring notesDir;
    {
        std::lock_guard<std::mutex> lk(ioMu_);
        StorageApiResult err;
        if (!resolveExportNotesDirLocked(expected, notesArrayHasImage(notes), notesDir, err)) {
            return err;
        }
    }
    std::wstring name = utf8ToWide(defaultName);
    if (fileExtensionLower(name) != L"html") name += L".html";
    std::wstring filter = makeFilter(L"网页笔记 (*.html)\0*.html\0所有文件 (*.*)\0*.*\0");
    std::wstring dest = showSaveDialog(name, L"导出单文件网页笔记（图文一体）", filter);
    if (dest.empty()) return makeOk({{"saved", false}});
    std::string html = buildNotesHtmlDocument(notesDir, courseName, lectureTitle, teacherName, notes);
    bool ok = writeFileAtomic(dest, html);
    if (ok) revealInExplorer(dest);
    return makeOk({{"saved", ok}});
}

StorageApiResult StorageManager::exportNotesPDFWithDialog(
    const AccountSession& expected,
    const std::string& defaultName,
    const std::string& courseName,
    const std::string& lectureTitle,
    const std::string& teacherName,
    const json& notes
) {
    std::wstring notesDir;
    {
        std::lock_guard<std::mutex> lk(ioMu_);
        StorageApiResult err;
        if (!resolveExportNotesDirLocked(expected, notesArrayHasImage(notes), notesDir, err)) {
            return err;
        }
    }
    std::wstring name = utf8ToWide(defaultName);
    if (fileExtensionLower(name) != L"pdf") name += L".pdf";
    std::wstring filter = makeFilter(L"PDF 文档 (*.pdf)\0*.pdf\0所有文件 (*.*)\0*.*\0");
    std::wstring dest = showSaveDialog(name, L"导出 PDF 笔记（图文一体）", filter);
    if (dest.empty()) return makeOk({{"saved", false}});
    if (!printHtmlToPdf_) return makeOk({{"saved", false}});

    std::wstring html = utf8ToWide(buildNotesHtmlDocument(notesDir, courseName, lectureTitle, teacherName, notes));
    bool ok = printHtmlToPdf_(html, dest);
    if (ok) revealInExplorer(dest);
    return makeOk({{"saved", ok}});
}

StorageApiResult StorageManager::downloadAndSavePDF(const AccountSession& expected, const std::string& urlString, const std::string& defaultName) {
    {
        std::lock_guard<std::mutex> lk(ioMu_);
        if (!expected.matches(activeUserId_, sessionId_)) return sessionErrorLocked();
    }

    std::string target = urlString;
    if (target.rfind("/api/", 0) == 0) {
        target = "https://ft.nuaa.edu.cn/jy-application-resourcemanage" + target.substr(4);
    }
    ParsedUrl parsed = parseHttpUrl(target);
    if (!parsed.valid || !isAllowedNuaaHost(parsed.host)) {
        return makeErr(400, "invalid_url", "无效或不受支持的课件地址");
    }

    auto endsWithCI = [](const std::string& s, const std::string& suffix) {
        if (s.size() < suffix.size()) return false;
        return toLowerAscii(s.substr(s.size() - suffix.size())) == toLowerAscii(suffix);
    };
    std::string pathOnly = parsed.pathAndQuery;
    size_t qpos = pathOnly.find('?');
    if (qpos != std::string::npos) pathOnly.resize(qpos);
    bool expectPDF = endsWithCI(defaultName, ".pdf") ||
                     endsWithCI(pathOnly, ".pdf") ||
                     toLowerAscii(urlString).find("/download/pdf") != std::string::npos;

    std::vector<std::pair<std::string, std::string>> headers = {
        {"Referer", "https://ft.nuaa.edu.cn/jy-application-resourcemanage-ui/"},
    };
    std::string cookie = CookieStore::shared().headerForUrl(parsed.host, parsed.pathAndQuery, parsed.isHttps);
    if (!cookie.empty()) headers.emplace_back("Cookie", cookie);

    SimpleHttpResponse res = winHttpRequest("GET", target, headers, "", true, 30000);
    if (!res.ok) {
        return makeErr(502, "download_failed", "课件下载失败：" + res.error);
    }

    std::string errMsg = validateCoursewareDownloadResponse(res.status, res.location, res.contentType, res.body, expectPDF);
    if (!errMsg.empty()) {
        int status = (res.status == 401 || res.status == 403 || errMsg.find("登录已失效") != std::string::npos) ? 401 : 422;
        return makeErr(status, "invalid_courseware_file", errMsg);
    }

    {
        std::lock_guard<std::mutex> lk(ioMu_);
        if (!expected.matches(activeUserId_, sessionId_)) return sessionErrorLocked();
    }

    std::wstring filter = makeFilter(L"PDF / 课程资料 (*.*)\0*.*\0");
    std::wstring dest = showSaveDialog(utf8ToWide(defaultName), L"保存课程资料", filter);
    if (dest.empty()) return makeOk({{"saved", false}, {"cancelled", true}});
    if (!writeFileAtomic(dest, res.body)) {
        return makeErr(500, "write_failed", "保存课件失败");
    }
    revealInExplorer(dest);
    return makeOk({{"saved", true}, {"cancelled", false}});
}

StorageApiResult StorageManager::openOfflineFolder(const AccountSession& expected, const std::string& fileName) {
    std::wstring dir;
    std::vector<std::wstring> revealCandidates;
    {
        std::lock_guard<std::mutex> lk(ioMu_);
        if (!expected.matches(activeUserId_, sessionId_)) return sessionErrorLocked();
        ensureUserDirs(activeUserId_);
        dir = offlineVideosDirFor(activeUserId_);
        if (!fileName.empty()) revealCandidates = candidateOfflineVideoDirsLocked(activeUserId_, fileName);
    }
    if (!fileName.empty()) {
        std::wstring safe = baseName(utf8ToWide(fileName));
        if (fileExtensionLower(safe) == L"mp4") {
            for (const auto& cdir : revealCandidates) {
                std::wstring p = joinPath(cdir, safe);
                if (fileExists(p)) {
                    revealInExplorer(p);
                    return makeOk({{"ok", true}});
                }
            }
        }
    }
    auto fn = [dir]() {
        ShellExecuteW(nullptr, L"explore", dir.c_str(), nullptr, nullptr, SW_SHOWDEFAULT);
    };
    if (dispatchUi_) dispatchUi_(fn);
    else fn();
    return makeOk({{"ok", true}});
}

// MARK: - Offline Video Downloads (P1-04 track probe, P1-05 validation & staging atomic replace, P2-02 concurrency)
void StorageManager::loadOfflineIndexLocked(const std::string& userId) {
    std::wstring indexPath = offlineIndexPathFor(userId);
    std::wstring videosDir = offlineVideosDirFor(userId);
    std::wstring rootDir = offlineRootDirFor(userId);
    std::wstring tmpDir = offlineTmpDirFor(userId);
    std::string raw = readFileBytes(indexPath);
    if (raw.empty()) return;
    bool dirty = false;
    try {
        json arr = json::parse(raw);
        if (!arr.is_array()) return;
        offlineRecords_.clear();
        for (const auto& item : arr) {
            if (!item.is_object()) continue;
            OfflineRecord rec = OfflineRecord::fromJson(item);
            if (rec.courId.empty()) continue;
            std::vector<std::wstring> recordVideoDirs{videosDir, defaultOfflineVideosDirFor(userId), rootDir};
            std::vector<std::wstring> recordTmpDirs{tmpDir, defaultOfflineTmpDirFor(userId)};
            if (!rec.storageDir.empty()) {
                std::wstring storedVideos = utf8ToWide(rec.storageDir);
                recordVideoDirs.insert(recordVideoDirs.begin(), storedVideos);
                // storageDir points to .../<account>/videos. Its sibling tmp
                // directory is the location used by resumable parts.
                auto slash = storedVideos.find_last_of(L"\\/");
                if (slash != std::wstring::npos) {
                    recordTmpDirs.insert(recordTmpDirs.begin(), joinPath(storedVideos.substr(0, slash), L"tmp"));
                }
            }
            auto dedupDirs = [](std::vector<std::wstring> dirs) {
                std::vector<std::wstring> out;
                std::set<std::wstring> seen;
                for (auto& d : dirs) if (seen.insert(d).second) out.push_back(std::move(d));
                return out;
            };
            recordVideoDirs = dedupDirs(std::move(recordVideoDirs));
            recordTmpDirs = dedupDirs(std::move(recordTmpDirs));
            if (rec.status == "downloading" || rec.status == "paused") {
                std::string tok = sanitizeToken(rec.courId);
                auto checkPart = [&](bool doneFlag, const std::string& role) -> bool {
                    if (!doneFlag) return false;
                    for (const auto& d : recordTmpDirs) {
                        std::wstring p = joinPath(d, utf8ToWide(tok + "_" + role + ".part"));
                        if (!fileExists(p)) continue;
                        if (!isValidPartFile(p)) {
                            DeleteFileW(p.c_str());
                            return false;
                        }
                        return true;
                    }
                    return false;
                };
                bool needSec = !rec.secondaryUrl.empty() || rec.secondaryDone;
                bool needAud = !rec.audioUrl.empty() || rec.audioDone;
                bool pValid = checkPart(rec.primaryDone, "primary");
                bool sValid = needSec ? checkPart(rec.secondaryDone, "secondary") : false;
                bool aValid = needAud ? checkPart(rec.audioDone, "audio") : false;
                OfflineRecoveryDecision decision = reconcileOfflineRecordOnLoad(
                    rec.status, rec.stage, rec.error,
                    rec.primaryDone, pValid, !rec.primaryUrl.empty() && isAllowedNuaaURL(rec.primaryUrl),
                    needSec, rec.secondaryDone, sValid, !rec.secondaryUrl.empty() && isAllowedNuaaURL(rec.secondaryUrl),
                    needAud, rec.audioDone, aValid, !rec.audioUrl.empty() && isAllowedNuaaURL(rec.audioUrl)
                );
                rec.primaryDone = decision.primaryDone;
                rec.secondaryDone = decision.secondaryDone;
                rec.audioDone = decision.audioDone;
                rec.status = decision.status;
                rec.stage = decision.stage;
                rec.error = decision.error;
                if (rec.status == "paused" || rec.status == "error") rec.speedBytesPerSec = 0.0;
                if (decision.dirty) dirty = true;
            } else if (rec.status == "done") {
                std::wstring safeP = baseName(utf8ToWide(rec.fileName));
                std::wstring actualP;
                for (const auto& d : recordVideoDirs) {
                    std::wstring candidate = joinPath(d, safeP);
                    if (fileExists(candidate)) { actualP = candidate; break; }
                }
                if (actualP.empty()) {
                    rec.status = "error";
                    rec.stage = "缓存异常";
                    rec.error = "缓存视频文件缺失，请重新下载";
                    dirty = true;
                } else if (getFileSize(actualP) < 4096 || isTextOrHtmlFileHeader(actualP)) {
                    rec.status = "error";
                    rec.stage = "缓存异常";
                    rec.error = "缓存文件无效或已损坏，请重新下载";
                    dirty = true;
                } else if (!rec.hasDurationSec || !rec.hasPrimaryHasAudio || rec.primaryRole.empty()) {
                    VideoResolutionInfo info = validateVideoFile(actualP);
                    if (!info.valid) {
                        rec.status = "error";
                        rec.stage = "缓存异常";
                        rec.error = info.error.empty() ? "缓存视频无法读取，请重新下载" : info.error;
                        dirty = true;
                    } else {
                        rec.durationSec = info.durationSec;
                        rec.hasDurationSec = true;
                        rec.primaryHasAudio = info.hasAudio;
                        rec.hasPrimaryHasAudio = true;
                        if (rec.primaryRole.empty()) rec.primaryRole = (rec.viewMode == "teacher") ? "teacher" : "ppt";
                        if (!info.resolution.empty()) rec.actualResolution = info.resolution;
                        dirty = true;
                    }
                }
                if (rec.status == "done" && !rec.secondaryFileName.empty()) {
                    std::wstring safeS = baseName(utf8ToWide(rec.secondaryFileName));
                    std::wstring actualS;
                    for (const auto& d : recordVideoDirs) {
                        std::wstring candidate = joinPath(d, safeS);
                        if (fileExists(candidate)) { actualS = candidate; break; }
                    }
                    if (actualS.empty()) {
                        rec.status = "error";
                        rec.stage = "缓存异常";
                        rec.error = "双屏副视频文件缺失，请重新下载";
                        dirty = true;
                    } else if (!rec.hasSecondaryHasAudio || rec.secondaryRole.empty()) {
                        VideoResolutionInfo sInfo = validateVideoFile(actualS);
                        if (!sInfo.valid) {
                            rec.status = "error";
                            rec.stage = "缓存异常";
                            rec.error = "双屏副视频损坏或无效，请重新下载";
                            dirty = true;
                        } else {
                            rec.secondaryHasAudio = sInfo.hasAudio;
                            rec.hasSecondaryHasAudio = true;
                            rec.secondaryRole = "teacher";
                            dirty = true;
                        }
                    }
                }
            }
            offlineRecords_[rec.courId] = std::move(rec);
        }
        if (dirty) saveOfflineIndexLocked(userId);
    } catch (...) {}
}

bool StorageManager::saveOfflineIndexLocked(const std::string& userId) const {
    std::vector<OfflineRecord> list;
    list.reserve(offlineRecords_.size());
    for (const auto& kv : offlineRecords_) list.push_back(kv.second);
    std::sort(list.begin(), list.end(), [](const OfflineRecord& a, const OfflineRecord& b) {
        return a.createdAt > b.createdAt;
    });
    json arr = json::array();
    for (const auto& r : list) arr.push_back(r.toJson());
    return writeFileAtomic(offlineIndexPathFor(userId), arr.dump());
}

StorageApiResult StorageManager::listOffline(const AccountSession& expected) {
    std::lock_guard<std::mutex> lk(ioMu_);
    if (!expected.matches(activeUserId_, sessionId_)) return sessionErrorLocked();
    std::vector<OfflineRecord> list;
    list.reserve(offlineRecords_.size());
    for (const auto& kv : offlineRecords_) list.push_back(kv.second);
    std::sort(list.begin(), list.end(), [](const OfflineRecord& a, const OfflineRecord& b) {
        return a.createdAt > b.createdAt;
    });
    json arr = json::array();
    for (const auto& r : list) arr.push_back(r.toJson());
    return makeOk({{"records", std::move(arr)}});
}

bool StorageManager::offlineVideoPath(const AccountSession& expected, const std::string& fileName, std::wstring& outPath, StorageApiResult& outErr) {
    std::lock_guard<std::mutex> lk(ioMu_);
    outPath.clear();
    if (!expected.matches(activeUserId_, sessionId_)) {
        outErr = sessionErrorLocked();
        return false;
    }
    std::wstring safe = baseName(utf8ToWide(fileName));
    if (safe.empty() || fileExtensionLower(safe) != L"mp4") return true;
    for (const auto& dir : candidateOfflineVideoDirsLocked(activeUserId_, fileName)) {
        std::wstring full = joinPath(dir, safe);
        if (fileExists(full)) {
            outPath = full;
            return true;
        }
    }
    return true;
}

StorageApiResult StorageManager::startOfflineDownload(const AccountSession& expected, const json& payload) {
    std::string courId = payload.value("courId", "");
    std::string primaryUrl = payload.value("primaryUrl", payload.value("rawUrl", ""));
    if (courId.empty() || !isAllowedNuaaURL(primaryUrl)) {
        return makeErr(400, "invalid_url", "无效或不受支持的视频地址");
    }
    if (toLowerAscii(primaryUrl).find(".m3u8") != std::string::npos) {
        return makeErr(400, "hls_unsupported", "暂不支持直接离线缓存该 HLS 播放列表（.m3u8），请使用 MP4 回放流");
    }

    std::string viewMode = payload.value("viewMode", "ppt");
    std::string quality = payload.value("quality", "original");
    std::string viewLabel = (viewMode == "dual") ? "双屏" : ((viewMode == "teacher") ? "仅教师/黑板" : "仅 PPT");
    std::string qualityLabel = (quality == "original") ? "原画" : ((quality == "540p") ? "540P" : ((quality == "480p") ? "480P" : "720P"));

    std::string courseName = payload.value("courseName", "课程回放");
    std::string lectureTitle = payload.value("lectureTitle", "");
    std::string baseTok = sanitizeToken(courId);
    std::string fileName = readableOfflineVideoFileName(courseName, lectureTitle, courId, viewMode, qualityLabel);

    std::string secondaryUrl;
    std::string secondaryFileName;
    std::string secondaryLocalUrl;
    if (viewMode == "dual" && payload.contains("secondaryUrl") && payload["secondaryUrl"].is_string()) {
        std::string s = payload["secondaryUrl"].get<std::string>();
        if (isAllowedNuaaURL(s)) {
            secondaryUrl = s;
            secondaryFileName = readableOfflineVideoFileName(courseName, lectureTitle, courId, viewMode, qualityLabel, true);
            secondaryLocalUrl = "/local/offline-video/" + secondaryFileName;
        }
    }

    std::string audioUrl;
    if (viewMode == "ppt" && payload.contains("teacherAudioUrl") && payload["teacherAudioUrl"].is_string()) {
        std::string a = payload["teacherAudioUrl"].get<std::string>();
        if (a != primaryUrl && isAllowedNuaaURL(a)) {
            audioUrl = a;
        }
    }

    std::shared_ptr<JobContext> ctx;
    uint64_t runId = 0;
    OfflineRecord rec;
    {
        std::lock_guard<std::mutex> lk(ioMu_);
        if (!expected.matches(activeUserId_, sessionId_)) return sessionErrorLocked();
        std::string uid = activeUserId_;
        ensureUserDirs(uid);
        std::wstring videosDir = offlineVideosDirFor(uid);
        std::wstring tmpDir = offlineTmpDirFor(uid);

        if (auto oldIt = activeJobs_.find(courId); oldIt != activeJobs_.end()) {
            oldIt->second->deleted = true;
            oldIt->second->desiredRunId.fetch_add(1);
            activeJobs_.erase(oldIt);
        }

        rec.courId = courId;
        rec.teclId = payload.value("teclId", "");
        rec.courseName = payload.value("courseName", "课程回放");
        rec.lectureTitle = payload.value("lectureTitle", "");
        rec.teacherName = payload.value("teacherName", "");
        rec.fileName = fileName;
        rec.localUrl = "/local/offline-video/" + fileName;
        rec.secondaryFileName = secondaryFileName;
        rec.secondaryLocalUrl = secondaryLocalUrl;
        rec.viewMode = viewMode;
        rec.viewLabel = viewLabel;
        rec.quality = quality;
        rec.qualityLabel = qualityLabel;
        rec.stage = "下载中";
        rec.progress = 0.0;
        rec.status = "downloading";
        rec.createdAt = static_cast<double>(nowUnixMillis());
        rec.courBeginTime = payload.value("courBeginTime", "");
        if (payload.contains("durationSec") && payload["durationSec"].is_number()) {
            rec.durationSec = payload["durationSec"].get<double>();
            rec.hasDurationSec = true;
        }
        rec.primaryRole = (viewMode == "teacher") ? "teacher" : "ppt";
        if (!secondaryFileName.empty()) rec.secondaryRole = "teacher";
        rec.primaryUrl = primaryUrl;
        rec.secondaryUrl = secondaryUrl;
        rec.audioUrl = audioUrl;
        rec.storageDir = wideToUtf8(videosDir);

        ctx = std::make_shared<JobContext>();
        ctx->courId = courId;
        ctx->ownerUserId = uid;
        ctx->viewMode = viewMode;
        ctx->quality = quality;
        ctx->primaryUrl = primaryUrl;
        ctx->secondaryUrl = secondaryUrl;
        ctx->audioUrl = audioUrl;
        ctx->primaryRole = rec.primaryRole;
        ctx->secondaryRole = rec.secondaryRole;
        ctx->primaryDest = joinPath(videosDir, utf8ToWide(fileName));
        ctx->primaryPart = joinPath(tmpDir, utf8ToWide(baseTok + "_primary.part"));
        ctx->primaryStaging = joinPath(tmpDir, utf8ToWide(baseTok + "_primary.staging.mp4"));
        if (!secondaryUrl.empty()) {
            ctx->needSecondary = true;
            ctx->secondaryDest = joinPath(videosDir, utf8ToWide(secondaryFileName));
            ctx->secondaryPart = joinPath(tmpDir, utf8ToWide(baseTok + "_secondary.part"));
            ctx->secondaryStaging = joinPath(tmpDir, utf8ToWide(baseTok + "_secondary.staging.mp4"));
        }
        if (!audioUrl.empty()) {
            ctx->needAudio = true;
            ctx->audioPart = joinPath(tmpDir, utf8ToWide(baseTok + "_audio.part"));
        }
        ctx->workerMu = workerLockForLocked(ctx->primaryPart);
        ctx->fresh = true;
        ctx->lastSampleSec = monotonicSec();
        runId = ctx->desiredRunId.fetch_add(1) + 1;

        offlineRecords_[courId] = rec;
        activeJobs_[courId] = ctx;
        saveOfflineIndexLocked(uid);
    }

    launchJobWorker(ctx, runId);
    appendDiagnosticLog("INFO", "offline-download", "started courId=" + courId + " quality=" + quality + " view=" + viewMode + " streams=" + std::to_string(1 + (!secondaryUrl.empty() ? 1 : 0) + (!audioUrl.empty() ? 1 : 0)));
    return makeOk({{"record", rec.toJson()}});
}

StorageApiResult StorageManager::pauseOffline(const AccountSession& expected, const std::string& courId) {
    std::lock_guard<std::mutex> lk(ioMu_);
    if (!expected.matches(activeUserId_, sessionId_)) return sessionErrorLocked();
    auto it = offlineRecords_.find(courId);
    if (it == offlineRecords_.end() || it->second.status != "downloading") {
        return makeErr(404, "not_downloading", "该任务当前未在下载中");
    }
    if (auto jit = activeJobs_.find(courId); jit != activeJobs_.end()) {
        // Invalidate current running worker atomically (P2-02)
        jit->second->desiredRunId.fetch_add(1);
    }
    it->second.status = "paused";
    it->second.stage = "已暂停";
    it->second.speedBytesPerSec = 0.0;
    OfflineRecord out = it->second;
    saveOfflineIndexLocked(activeUserId_);
    return makeOk({{"record", out.toJson()}});
}

StorageApiResult StorageManager::resumeOffline(
    const AccountSession& expected,
    const std::string& courId,
    const std::string& primaryUrlOverride,
    const std::string& secondaryUrlOverride,
    const std::string& audioUrlOverride
) {
    std::shared_ptr<JobContext> ctx;
    uint64_t runId = 0;
    OfflineRecord out;
    {
        std::lock_guard<std::mutex> lk(ioMu_);
        if (!expected.matches(activeUserId_, sessionId_)) return sessionErrorLocked();
        auto it = offlineRecords_.find(courId);
        if (it == offlineRecords_.end() || it->second.status != "paused") {
            return makeErr(404, "not_paused", "没有可恢复的暂停任务");
        }
        std::string uid = activeUserId_;
        ensureUserDirs(uid);
        if (!primaryUrlOverride.empty() && isAllowedNuaaURL(primaryUrlOverride)) {
            it->second.primaryUrl = primaryUrlOverride;
        }
        if (!secondaryUrlOverride.empty() && isAllowedNuaaURL(secondaryUrlOverride)) {
            it->second.secondaryUrl = secondaryUrlOverride;
        }
        if (!audioUrlOverride.empty() && isAllowedNuaaURL(audioUrlOverride)) {
            it->second.audioUrl = audioUrlOverride;
        }
        auto checkPartValid = [&](bool flag, const std::wstring& partPath) -> bool {
            if (!flag || partPath.empty() || !fileExists(partPath)) return false;
            if (!isValidPartFile(partPath)) {
                DeleteFileW(partPath.c_str());
                return false;
            }
            return true;
        };
        auto jit = activeJobs_.find(courId);
        if (jit != activeJobs_.end() && !jit->second->deleted && !jit->second->completed) {
            ctx = jit->second;
            if (!primaryUrlOverride.empty() && isAllowedNuaaURL(primaryUrlOverride)) {
                ctx->primaryUrl = primaryUrlOverride;
            }
            if (!secondaryUrlOverride.empty() && isAllowedNuaaURL(secondaryUrlOverride)) {
                ctx->secondaryUrl = secondaryUrlOverride;
            }
            if (!audioUrlOverride.empty() && isAllowedNuaaURL(audioUrlOverride)) {
                ctx->audioUrl = audioUrlOverride;
            }
            ctx->primaryDone = checkPartValid(ctx->primaryDone, ctx->primaryPart);
            if (ctx->needSecondary) ctx->secondaryDone = checkPartValid(ctx->secondaryDone, ctx->secondaryPart);
            if (ctx->needAudio) ctx->audioDone = checkPartValid(ctx->audioDone, ctx->audioPart);
        } else {
            const OfflineRecord& rec = it->second;
            std::string baseTok = sanitizeToken(courId);
            std::wstring videosDir = offlineVideosDirFor(uid);
            std::wstring tmpDir = offlineTmpDirFor(uid);
            if (!rec.storageDir.empty()) {
                videosDir = utf8ToWide(rec.storageDir);
                size_t slash = videosDir.find_last_of(L"\\/");
                if (slash != std::wstring::npos && slash > 0) {
                    tmpDir = joinPath(videosDir.substr(0, slash), L"tmp");
                }
                ensureDir(videosDir);
                ensureDir(tmpDir);
            }
            ctx = std::make_shared<JobContext>();
            ctx->courId = courId;
            ctx->ownerUserId = uid;
            ctx->viewMode = rec.viewMode.empty() ? "ppt" : rec.viewMode;
            ctx->quality = rec.quality.empty() ? "original" : rec.quality;
            ctx->primaryUrl = rec.primaryUrl;
            ctx->secondaryUrl = rec.secondaryUrl;
            ctx->audioUrl = rec.audioUrl;
            ctx->primaryRole = rec.primaryRole.empty() ? ((ctx->viewMode == "teacher") ? "teacher" : "ppt") : rec.primaryRole;
            ctx->secondaryRole = rec.secondaryRole;
            ctx->primaryDest = joinPath(videosDir, baseName(utf8ToWide(rec.fileName)));
            ctx->primaryPart = joinPath(tmpDir, utf8ToWide(baseTok + "_primary.part"));
            ctx->primaryStaging = joinPath(tmpDir, utf8ToWide(baseTok + "_primary.staging.mp4"));
            ctx->workerMu = workerLockForLocked(ctx->primaryPart);
            ctx->primaryDone = checkPartValid(rec.primaryDone, ctx->primaryPart);
            if ((!rec.secondaryUrl.empty() || rec.secondaryDone) && !rec.secondaryFileName.empty()) {
                ctx->needSecondary = true;
                ctx->secondaryDest = joinPath(videosDir, baseName(utf8ToWide(rec.secondaryFileName)));
                ctx->secondaryPart = joinPath(tmpDir, utf8ToWide(baseTok + "_secondary.part"));
                ctx->secondaryStaging = joinPath(tmpDir, utf8ToWide(baseTok + "_secondary.staging.mp4"));
                ctx->secondaryDone = checkPartValid(rec.secondaryDone, ctx->secondaryPart);
            }
            if (!rec.audioUrl.empty() || rec.audioDone) {
                ctx->needAudio = true;
                ctx->audioPart = joinPath(tmpDir, utf8ToWide(baseTok + "_audio.part"));
                ctx->audioDone = checkPartValid(rec.audioDone, ctx->audioPart);
            }
            activeJobs_[courId] = ctx;
        }
        bool hasPUrl = !ctx->primaryUrl.empty() && isAllowedNuaaURL(ctx->primaryUrl);
        bool hasSUrl = !ctx->secondaryUrl.empty() && isAllowedNuaaURL(ctx->secondaryUrl);
        bool hasAUrl = !ctx->audioUrl.empty() && isAllowedNuaaURL(ctx->audioUrl);
        if (!canResumeOfflineParts(
                true, ctx->primaryDone, hasPUrl,
                ctx->needSecondary, ctx->secondaryDone, hasSUrl,
                ctx->needAudio, ctx->audioDone, hasAUrl)) {
            activeJobs_.erase(courId);
            it->second.primaryDone = ctx->primaryDone;
            it->second.secondaryDone = ctx->secondaryDone;
            it->second.audioDone = ctx->audioDone;
            it->second.status = "error";
            it->second.stage = "需重新下载";
            it->second.error = "无法恢复下载任务（地址无效或缺失），请重新下载";
            it->second.speedBytesPerSec = 0.0;
            saveOfflineIndexLocked(uid);
            return makeErr(409, "cannot_resume", it->second.error);
        }
        it->second.primaryDone = ctx->primaryDone;
        it->second.secondaryDone = ctx->secondaryDone;
        it->second.audioDone = ctx->audioDone;
        bool allReady = ctx->primaryDone && (!ctx->needSecondary || ctx->secondaryDone) && (!ctx->needAudio || ctx->audioDone);
        ctx->failed = false;
        ctx->fresh = false;
        runId = ctx->desiredRunId.fetch_add(1) + 1;
        it->second.status = "downloading";
        it->second.stage = allReady ? "校验封装中" : "下载中";
        it->second.speedBytesPerSec = 0.0;
        it->second.error.clear();
        out = it->second;
        saveOfflineIndexLocked(uid);
    }
    // Keep the lock order consistent with downloadFileWithRange, which takes
    // ctx->mu before ioMu_. Doing this after releasing ioMu_ avoids a
    // resume-versus-progress deadlock while a download is active.
    {
        std::lock_guard<std::mutex> clk(ctx->mu);
        ctx->lastSampleSec = monotonicSec();
        ctx->lastSampleBytes = ctx->totalReceivedLocked();
        ctx->smoothedSpeed = 0.0;
    }
    launchJobWorker(ctx, runId);
    return makeOk({{"record", out.toJson()}});
}

StorageApiResult StorageManager::retryOffline(
    const AccountSession& expected,
    const std::string& courId,
    const std::string& primaryUrlOverride,
    const std::string& secondaryUrlOverride,
    const std::string& audioUrlOverride
) {
    json payload;
    bool shouldResume = false;
    std::string effectivePrimary;
    std::string effectiveSecondary;
    std::string effectiveAudio;
    {
        std::lock_guard<std::mutex> lk(ioMu_);
        if (!expected.matches(activeUserId_, sessionId_)) return sessionErrorLocked();
        auto it = offlineRecords_.find(courId);
        if (it == offlineRecords_.end()) return makeErr(404, "not_found", "未找到该离线任务");
        OfflineRecord& rec = it->second;
        effectivePrimary = (!primaryUrlOverride.empty() && isAllowedNuaaURL(primaryUrlOverride)) ? primaryUrlOverride : rec.primaryUrl;
        effectiveSecondary = (!secondaryUrlOverride.empty() && isAllowedNuaaURL(secondaryUrlOverride)) ? secondaryUrlOverride : rec.secondaryUrl;
        effectiveAudio = (!audioUrlOverride.empty() && isAllowedNuaaURL(audioUrlOverride)) ? audioUrlOverride : rec.audioUrl;
        if (effectivePrimary.empty()) return makeErr(409, "missing_url", "缺少原始下载地址，请从课程页面重新下载");

        if (rec.status == "error" || rec.status == "paused") {
            std::string uid = activeUserId_;
            std::wstring tmpDir = offlineTmpDirFor(uid);
            std::string baseTok = sanitizeToken(courId);
            if (rec.stage == "缓存异常") {
                for (const char* suffix : {"_primary.part", "_secondary.part", "_audio.part"}) {
                    DeleteFileW(joinPath(tmpDir, utf8ToWide(baseTok + suffix)).c_str());
                }
                rec.primaryDone = false;
                rec.secondaryDone = false;
                rec.audioDone = false;
                rec.receivedBytes = 0;
                rec.progress = 0.0;
                if (auto jit = activeJobs_.find(courId); jit != activeJobs_.end()) {
                    jit->second->deleted = true;
                    jit->second->desiredRunId.fetch_add(1);
                    activeJobs_.erase(jit);
                }
            } else {
                for (const char* suffix : {"_primary.part", "_secondary.part", "_audio.part"}) {
                    std::wstring p = joinPath(tmpDir, utf8ToWide(baseTok + suffix));
                    if (fileExists(p) && isTextOrHtmlFileHeader(p)) {
                        DeleteFileW(p.c_str());
                    }
                }
            }
            rec.primaryUrl = effectivePrimary;
            rec.secondaryUrl = effectiveSecondary;
            rec.audioUrl = effectiveAudio;
            rec.status = "paused";
            rec.stage = "已暂停";
            rec.error.clear();
            rec.speedBytesPerSec = 0.0;
            saveOfflineIndexLocked(uid);
            shouldResume = true;
        } else {
            payload = {
                {"courId", rec.courId},
                {"teclId", rec.teclId},
                {"courseName", rec.courseName},
                {"lectureTitle", rec.lectureTitle},
                {"teacherName", rec.teacherName},
                {"primaryUrl", effectivePrimary},
                {"viewMode", rec.viewMode.empty() ? "ppt" : rec.viewMode},
                {"quality", rec.quality.empty() ? "original" : rec.quality},
            };
            if (!effectiveSecondary.empty()) payload["secondaryUrl"] = effectiveSecondary;
            if (!effectiveAudio.empty()) payload["teacherAudioUrl"] = effectiveAudio;
            if (!rec.courBeginTime.empty()) payload["courBeginTime"] = rec.courBeginTime;
            if (rec.hasDurationSec) payload["durationSec"] = rec.durationSec;
        }
    }
    if (shouldResume) {
        return resumeOffline(expected, courId, effectivePrimary, effectiveSecondary, effectiveAudio);
    }
    return startOfflineDownload(expected, payload);
}

StorageApiResult StorageManager::deleteOffline(const AccountSession& expected, const std::string& courId) {
    std::shared_ptr<JobContext> job;
    std::shared_ptr<std::mutex> partLock;
    OfflineRecord rec;
    bool hadRec = false;
    std::string uid;
    std::string baseTok = sanitizeToken(courId);
    std::wstring tmpDir;
    std::wstring videosDir;
    std::wstring rootDir;
    {
        std::lock_guard<std::mutex> lk(ioMu_);
        if (!expected.matches(activeUserId_, sessionId_)) return sessionErrorLocked();
        uid = activeUserId_;
        tmpDir = offlineTmpDirFor(uid);
        videosDir = offlineVideosDirFor(uid);
        rootDir = offlineRootDirFor(uid);
        std::wstring primaryPart = joinPath(tmpDir, utf8ToWide(baseTok + "_primary.part"));
        if (auto jit = activeJobs_.find(courId); jit != activeJobs_.end()) {
            job = jit->second;
            job->deleted = true;
            job->desiredRunId.fetch_add(1);
            activeJobs_.erase(jit);
        }
        partLock = job ? job->workerMu : workerLockForLocked(primaryPart);
        if (auto it = offlineRecords_.find(courId); it != offlineRecords_.end()) {
            rec = it->second;
            hadRec = true;
            offlineRecords_.erase(it);
            saveOfflineIndexLocked(uid);
        }
    }
    auto cleanup = [this, job, partLock, rec, hadRec, tmpDir, videosDir, rootDir, baseTok, uid, courId]() {
        std::unique_lock<std::mutex> worker(*partLock);
        std::lock_guard<std::mutex> lk(ioMu_);
        if (activeUserId_ == uid && offlineRecords_.count(courId)) return;
        std::vector<std::wstring> tmpDirs = {tmpDir};
        if (hadRec && !rec.storageDir.empty()) {
            std::wstring recVideos = utf8ToWide(rec.storageDir);
            size_t slash = recVideos.find_last_of(L"\\/");
            if (slash != std::wstring::npos && slash > 0) {
                tmpDirs.push_back(joinPath(recVideos.substr(0, slash), L"tmp"));
            }
        }
        for (const auto& td : tmpDirs) {
            for (const char* suffix : {"_primary.part", "_secondary.part", "_audio.part", "_primary.staging.mp4", "_secondary.staging.mp4"}) {
                DeleteFileW(joinPath(td, utf8ToWide(baseTok + suffix)).c_str());
            }
        }
        if (job) {
            if (!job->primaryPart.empty()) DeleteFileW(job->primaryPart.c_str());
            if (!job->primaryStaging.empty()) DeleteFileW(job->primaryStaging.c_str());
            if (!job->secondaryPart.empty()) DeleteFileW(job->secondaryPart.c_str());
            if (!job->secondaryStaging.empty()) DeleteFileW(job->secondaryStaging.c_str());
            if (!job->audioPart.empty()) DeleteFileW(job->audioPart.c_str());
        }
        if (hadRec) {
            std::vector<std::wstring> delDirs = {videosDir, defaultOfflineVideosDirFor(uid), rootDir};
            if (!rec.storageDir.empty()) delDirs.insert(delDirs.begin(), utf8ToWide(rec.storageDir));
            for (const auto& d : delDirs) {
                if (!rec.fileName.empty()) {
                    DeleteFileW(joinPath(d, baseName(utf8ToWide(rec.fileName))).c_str());
                }
                if (!rec.secondaryFileName.empty()) {
                    DeleteFileW(joinPath(d, baseName(utf8ToWide(rec.secondaryFileName))).c_str());
                }
            }
        }
    };
    if (job) {
        std::thread(std::move(cleanup)).detach();
    } else {
        cleanup();
    }
    return makeOk({{"ok", true}});
}

std::shared_ptr<std::mutex> StorageManager::workerLockForLocked(const std::wstring& part) {
    auto& weak = workerLocks_[part];
    auto lock = weak.lock();
    if (!lock) {
        lock = std::make_shared<std::mutex>();
        weak = lock;
    }
    return lock;
}

bool StorageManager::currentJobLocked(const std::shared_ptr<JobContext>& ctx, uint64_t runId) const {
    auto it = activeJobs_.find(ctx->courId);
    return activeUserId_ == ctx->ownerUserId && it != activeJobs_.end() && it->second == ctx &&
           !ctx->deleted && !ctx->completed && ctx->desiredRunId == runId;
}

void StorageManager::updateOfflineStage(const std::shared_ptr<JobContext>& ctx, uint64_t runId, const std::string& stage, double progress) {
    std::lock_guard<std::mutex> lk(ioMu_);
    if (!currentJobLocked(ctx, runId)) return;
    const auto& courId = ctx->courId;
    auto it = offlineRecords_.find(courId);
    if (it == offlineRecords_.end()) return;
    it->second.stage = stage;
    it->second.speedBytesPerSec = 0.0;
    it->second.progress = std::max(it->second.progress, std::min(0.99, progress));
}

void StorageManager::markOfflineError(const std::shared_ptr<JobContext>& ctx, uint64_t runId, const std::string& message) {
    {
        std::lock_guard<std::mutex> lk(ioMu_);
        if (!currentJobLocked(ctx, runId)) return;
        const auto& courId = ctx->courId;
        activeJobs_.erase(courId);
        auto it = offlineRecords_.find(courId);
        if (it == offlineRecords_.end() || it->second.status == "done") return;
        it->second.status = "error";
        it->second.stage = "失败";
        it->second.error = message;
        it->second.speedBytesPerSec = 0.0;
        saveOfflineIndexLocked(ctx->ownerUserId);
    }
    appendDiagnosticLog("ERROR", "offline-download", "failed courId=" + ctx->courId + " reason=" + message);
}

bool StorageManager::downloadFileWithRange(
    const std::shared_ptr<JobContext>& ctx,
    uint64_t runId,
    const std::string& role,
    const std::string& urlStr,
    const std::wstring& partPath,
    std::string& outError
) {
    auto isStale = [&]() -> bool {
        return ctx->deleted.load() || ctx->completed.load() || ctx->desiredRunId.load() != runId;
    };

    ParsedUrl parsed = parseHttpUrl(urlStr);
    if (!parsed.valid || !isAllowedNuaaHost(parsed.host)) {
        outError = "不支持的视频地址";
        return false;
    }

    int64_t existingBytes = getFileSize(partPath);
    if (existingBytes < 0) existingBytes = 0;

    std::wstring hdrs = L"Referer: https://ft.nuaa.edu.cn/\r\n";
    std::string cookie = CookieStore::shared().headerForUrl(parsed.host, parsed.pathAndQuery, parsed.isHttps);
    if (!cookie.empty()) {
        hdrs += L"Cookie: " + utf8ToWide(cookie) + L"\r\n";
    }
    if (existingBytes > 0) {
        hdrs += L"Range: bytes=" + std::to_wstring(existingBytes) + L"-\r\n";
    }

    HINTERNET hSession = nullptr;
    HINTERNET hConnect = nullptr;
    HINTERNET hReq = nullptr;
    DWORD lastNetErr = 0;
    bool connected = false;
    for (DWORD accessType : {static_cast<DWORD>(WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY), static_cast<DWORD>(WINHTTP_ACCESS_TYPE_NO_PROXY)}) {
        if (isStale()) return false;
        hSession = WinHttpOpen(browserUserAgent(), accessType, WINHTTP_NO_PROXY_NAME, WINHTTP_NO_PROXY_BYPASS, 0);
        if (!hSession) { lastNetErr = GetLastError(); continue; }
        WinHttpSetTimeouts(hSession, 30000, 30000, 30000, 60000);
        hConnect = WinHttpConnect(hSession, utf8ToWide(parsed.host).c_str(), parsed.port, 0);
        if (!hConnect) { lastNetErr = GetLastError(); WinHttpCloseHandle(hSession); hSession = nullptr; continue; }
        DWORD flags = parsed.isHttps ? WINHTTP_FLAG_SECURE : 0;
        hReq = WinHttpOpenRequest(hConnect, L"GET", utf8ToWide(parsed.pathAndQuery).c_str(), nullptr, WINHTTP_NO_REFERER, WINHTTP_DEFAULT_ACCEPT_TYPES, flags);
        if (!hReq) { lastNetErr = GetLastError(); WinHttpCloseHandle(hConnect); WinHttpCloseHandle(hSession); hConnect = nullptr; hSession = nullptr; continue; }
        // Disable redirects so login redirects return 302 explicitly
        DWORD disableFlags = WINHTTP_DISABLE_COOKIES | WINHTTP_DISABLE_REDIRECTS;
        WinHttpSetOption(hReq, WINHTTP_OPTION_DISABLE_FEATURE, &disableFlags, sizeof(disableFlags));
        if (WinHttpSendRequest(hReq, hdrs.c_str(), static_cast<DWORD>(-1L), WINHTTP_NO_REQUEST_DATA, 0, 0, 0) &&
            WinHttpReceiveResponse(hReq, nullptr)) {
            connected = true;
            break;
        }
        lastNetErr = GetLastError();
        WinHttpCloseHandle(hReq); WinHttpCloseHandle(hConnect); WinHttpCloseHandle(hSession);
        hReq = nullptr; hConnect = nullptr; hSession = nullptr;
    }

    if (!connected) {
        outError = "网络请求失败 (" + std::to_string(lastNetErr) + ")";
        return false;
    }

    DWORD status = 0, statusLen = sizeof(status);
    WinHttpQueryHeaders(hReq, WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER, WINHTTP_HEADER_NAME_BY_INDEX, &status, &statusLen, WINHTTP_NO_HEADER_INDEX);
    if (status >= 300 && status <= 399) {
        std::string loc = toLowerAscii(queryWinHttpHeaderStr(hReq, WINHTTP_QUERY_LOCATION));
        WinHttpCloseHandle(hReq); WinHttpCloseHandle(hConnect); WinHttpCloseHandle(hSession);
        if (loc.find("authserver") != std::string::npos || loc.find("login") != std::string::npos) {
            outError = "登录已失效，服务器跳转到登录页";
        } else {
            outError = "下载失败：服务器返回重定向 HTTP " + std::to_string(status);
        }
        return false;
    }
    if (status == 401 || status == 403) {
        WinHttpCloseHandle(hReq); WinHttpCloseHandle(hConnect); WinHttpCloseHandle(hSession);
        outError = "登录已失效或无权限访问，请重新登录后重试";
        return false;
    }
    if (status == 416) {
        const auto rawRange = toLowerAscii(trimAscii(queryWinHttpHeaderStr(hReq, WINHTTP_QUERY_CONTENT_RANGE)));
        WinHttpCloseHandle(hReq); WinHttpCloseHandle(hConnect); WinHttpCloseHandle(hSession);
        if (isStale()) return false;
        std::string normalized;
        normalized.reserve(rawRange.size());
        bool prevSpace = false;
        for (char ch : rawRange) {
            if (std::isspace(static_cast<unsigned char>(ch))) {
                if (!prevSpace && !normalized.empty()) normalized.push_back(' ');
                prevSpace = true;
            } else {
                normalized.push_back(ch);
                prevSpace = false;
            }
        }
        if (normalized != "bytes */" + std::to_string(existingBytes) || existingBytes < 1024 || isTextOrHtmlFileHeader(partPath)) {
            DeleteFileW(partPath.c_str());
            outError = "现有临时缓存无效，请重试";
            return false;
        }
        return true;
    }
    if (status != 200 && status != 206) {
        outError = "服务器返回 HTTP " + std::to_string(status);
        WinHttpCloseHandle(hReq); WinHttpCloseHandle(hConnect); WinHttpCloseHandle(hSession);
        return false;
    }

    std::string ct = queryWinHttpHeaderStr(hReq, WINHTTP_QUERY_CONTENT_TYPE);
    if (isDisallowedMediaContentType(ct)) {
        WinHttpCloseHandle(hReq); WinHttpCloseHandle(hConnect); WinHttpCloseHandle(hSession);
        outError = "下载内容不是有效视频（Content-Type: " + ct + "），可能登录已失效";
        return false;
    }
    if (toLowerAscii(ct).find("mpegurl") != std::string::npos) {
        WinHttpCloseHandle(hReq); WinHttpCloseHandle(hConnect); WinHttpCloseHandle(hSession);
        outError = "暂不支持直接离线缓存该 HLS 播放列表";
        return false;
    }

    bool append = (status == 206 && existingBytes > 0);
    int64_t startOffset = append ? existingBytes : 0;
    int64_t contentLen = 0;
    std::string clStr = queryWinHttpHeaderStr(hReq, WINHTTP_QUERY_CONTENT_LENGTH);
    if (!clStr.empty()) {
        try { contentLen = std::stoll(clStr); } catch (...) { contentLen = 0; }
    }
    int64_t totalExpected = (contentLen > 0 && contentLen <= (std::numeric_limits<int64_t>::max)() - startOffset)
        ? (startOffset + contentLen)
        : 0;

    if (status == 206) {
        const auto range = queryWinHttpHeaderStr(hReq, WINHTTP_QUERY_CONTENT_RANGE);
        int64_t length = completeRangeLength(range, existingBytes, contentLen);
        if (length <= 0) {
            WinHttpCloseHandle(hReq); WinHttpCloseHandle(hConnect); WinHttpCloseHandle(hSession);
            outError = "续传范围与缓存不一致或下载不完整，请重新下载";
            return false;
        }
        totalExpected = length;
    }
    if (isStale()) {
        WinHttpCloseHandle(hReq); WinHttpCloseHandle(hConnect); WinHttpCloseHandle(hSession);
        return false;
    }
    HANDLE hFile = CreateFileW(
        partPath.c_str(),
        GENERIC_WRITE,
        0,
        nullptr,
        append ? OPEN_EXISTING : CREATE_ALWAYS,
        FILE_ATTRIBUTE_NORMAL,
        nullptr
    );
    if (hFile == INVALID_HANDLE_VALUE) {
        outError = "无法写入缓存文件";
        WinHttpCloseHandle(hReq); WinHttpCloseHandle(hConnect); WinHttpCloseHandle(hSession);
        return false;
    }
    if (append) {
        SetFilePointerEx(hFile, LARGE_INTEGER{}, nullptr, FILE_END);
    }

    auto recordBytes = [&](int64_t received) {
        if (isStale()) return;
        double ratio = 0.0;
        int64_t sumRecv = 0, sumExp = 0;
        double speed = 0.0;
        {
            std::lock_guard<std::mutex> clk(ctx->mu);
            if (role == "primary") {
                ctx->primaryBytes = received;
                if (totalExpected > 0) ctx->primaryTotal = totalExpected;
            } else if (role == "secondary") {
                ctx->secondaryBytes = received;
                if (totalExpected > 0) ctx->secondaryTotal = totalExpected;
            } else {
                ctx->audioBytes = received;
                if (totalExpected > 0) ctx->audioTotal = totalExpected;
            }
            sumRecv = ctx->totalReceivedLocked();
            sumExp = ctx->totalExpectedLocked();
            double now = monotonicSec();
            double dt = now - ctx->lastSampleSec;
            if (dt >= 0.4) {
                int64_t dBytes = std::max<int64_t>(0, sumRecv - ctx->lastSampleBytes);
                double inst = static_cast<double>(dBytes) / dt;
                ctx->smoothedSpeed = ctx->smoothedSpeed > 0 ? (ctx->smoothedSpeed * 0.65 + inst * 0.35) : inst;
                ctx->lastSampleSec = now;
                ctx->lastSampleBytes = sumRecv;
            }
            speed = ctx->smoothedSpeed;
            ratio = ctx->averageRatioLocked();
        }
        std::lock_guard<std::mutex> lk(ioMu_);
        if (!currentJobLocked(ctx, runId)) return;
        if (auto it = offlineRecords_.find(ctx->courId); it != offlineRecords_.end() && it->second.status == "downloading") {
            it->second.receivedBytes = sumRecv;
            it->second.totalBytes = sumExp;
            it->second.speedBytesPerSec = speed;
            it->second.stage = "下载中";
            double scaled = (ctx->quality == "original") ? (ratio * 0.90) : (ratio * 0.65);
            it->second.progress = std::max(it->second.progress, std::min(0.99, scaled));
        }
    };

    recordBytes(startOffset);

    std::vector<uint8_t> buf(64 * 1024);
    int64_t received = startOffset;
    bool ok = true;
    while (!isStale() && !ctx->failed.load()) {
        DWORD read = 0;
        if (!WinHttpReadData(hReq, buf.data(), static_cast<DWORD>(buf.size()), &read)) {
            outError = "读取视频流中断";
            ok = false;
            break;
        }
        if (read == 0) break;
        if (received == 0 && isTextOrHtmlHeader(std::string(reinterpret_cast<const char*>(buf.data()), std::min<size_t>(read, 512)))) {
            outError = "下载内容为网页或错误响应，而非有效视频";
            ok = false;
            break;
        }
        DWORD written = 0;
        if (!WriteFile(hFile, buf.data(), read, &written, nullptr) || written != read) {
            outError = "写入磁盘失败（可能空间不足）";
            ok = false;
            break;
        }
        received += written;
        recordBytes(received);
    }

    if (ok && !FlushFileBuffers(hFile)) { ok = false; outError = "无法将下载内容写入磁盘"; }
    CloseHandle(hFile);
    WinHttpCloseHandle(hReq);
    WinHttpCloseHandle(hConnect);
    WinHttpCloseHandle(hSession);

    if (isStale()) return false;
    if (!ok) {
        if (received < 1024 || isTextOrHtmlFileHeader(partPath)) {
            DeleteFileW(partPath.c_str());
        }
        return false;
    }
    if (received < 1024) {
        DeleteFileW(partPath.c_str());
        outError = "下载文件过小（" + std::to_string(received) + " 字节），不是有效视频";
        return false;
    }
    if (totalExpected > 0 && received != totalExpected) {
        outError = "文件下载不完整（" + std::to_string(received) + "/" + std::to_string(totalExpected) + " 字节）";
        return false;
    }
    if (isTextOrHtmlFileHeader(partPath)) {
        DeleteFileW(partPath.c_str());
        outError = "下载内容为网页或错误文本，而非有效视频";
        return false;
    }
    return true;
}

void StorageManager::launchJobWorker(const std::shared_ptr<JobContext>& ctx, uint64_t runId) {
    std::thread([this, ctx, runId]() {
        // Strict serialization per job so rapid Pause -> Resume never collides on .part or staging files (P2-02)
        std::unique_lock<std::mutex> workerLock(*ctx->workerMu);
        auto isStale = [&]() -> bool {
            return ctx->deleted.load() || ctx->completed.load() || ctx->desiredRunId.load() != runId;
        };
        if (isStale() || ctx->failed.load()) return;

        // A replaced job may still be releasing its exclusive WinHTTP file handles.
        // Clear old parts only once this job owns the shared per-file lock.
        if (ctx->fresh) {
            for (const auto& path : {ctx->primaryPart, ctx->primaryStaging, ctx->secondaryPart, ctx->secondaryStaging, ctx->audioPart}) {
                if (!path.empty() && fileExists(path) && !DeleteFileW(path.c_str())) {
                    markOfflineError(ctx, runId, "无法清理旧缓存临时文件");
                    return;
                }
            }
            ctx->fresh = false;
        }
        auto runRole = [&](const std::string& role, const std::string& url, const std::wstring& partPath, bool& doneFlag) {
            if (doneFlag || isStale() || ctx->failed.load()) return;
            std::string err;
            if (downloadFileWithRange(ctx, runId, role, url, partPath, err)) {
                {
                    std::lock_guard<std::mutex> clk(ctx->mu);
                    doneFlag = true;
                }
                std::lock_guard<std::mutex> lk(ioMu_);
                if (currentJobLocked(ctx, runId)) {
                    if (auto it = offlineRecords_.find(ctx->courId); it != offlineRecords_.end()) {
                        if (role == "primary") it->second.primaryDone = true;
                        else if (role == "secondary") it->second.secondaryDone = true;
                        else it->second.audioDone = true;
                        saveOfflineIndexLocked(ctx->ownerUserId);
                    }
                }
            } else if (!isStale()) {
                if (!ctx->failed.exchange(true)) {
                    markOfflineError(ctx, runId, err.empty() ? "下载失败" : err);
                }
            }
        };

        std::thread tPrimary([&]() { runRole("primary", ctx->primaryUrl, ctx->primaryPart, ctx->primaryDone); });
        std::thread tSecondary;
        std::thread tAudio;
        if (ctx->needSecondary) {
            tSecondary = std::thread([&]() { runRole("secondary", ctx->secondaryUrl, ctx->secondaryPart, ctx->secondaryDone); });
        }
        if (ctx->needAudio) {
            tAudio = std::thread([&]() { runRole("audio", ctx->audioUrl, ctx->audioPart, ctx->audioDone); });
        }
        tPrimary.join();
        if (tSecondary.joinable()) tSecondary.join();
        if (tAudio.joinable()) tAudio.join();

        if (isStale() || ctx->failed.load()) return;

        auto cleanupStaging = [&]() {
            DeleteFileW(ctx->primaryStaging.c_str());
            if (!ctx->secondaryStaging.empty()) DeleteFileW(ctx->secondaryStaging.c_str());
        };
        auto cleanupAllTemps = [&]() {
            cleanupStaging();
            DeleteFileW(ctx->primaryPart.c_str());
            if (!ctx->secondaryPart.empty()) DeleteFileW(ctx->secondaryPart.c_str());
            if (!ctx->audioPart.empty()) DeleteFileW(ctx->audioPart.c_str());
        };

        // 1. Validate raw primary source before processing
        VideoResolutionInfo rawPInfo = validateVideoFile(ctx->primaryPart);
        if (isStale()) return;
        if (!rawPInfo.valid) {
            cleanupAllTemps();
            markOfflineError(ctx, runId, "主视频无效：" + (rawPInfo.error.empty() ? "无法读取视频轨道" : rawPInfo.error));
            return;
        }

        bool wantsTranscode = (ctx->quality == "720p" || ctx->quality == "540p" || ctx->quality == "480p");
        bool wantMuxAudio = ctx->needAudio && !ctx->audioPart.empty() && fileExists(ctx->audioPart) &&
                            !rawPInfo.hasAudio && hasAudioTrack(ctx->audioPart);
        bool expectAudio = rawPInfo.hasAudio || wantMuxAudio;
        if (ctx->needAudio && !expectAudio) {
            cleanupAllTemps();
            markOfflineError(ctx, runId, "人声音轨无效，已取消覆盖原有缓存");
            return;
        }

        updateOfflineStage(ctx, runId, wantsTranscode ? "压缩转码中" : (wantMuxAudio ? "合成人声音轨" : "校验保存中"), 0.68);
        double span1 = ctx->needSecondary ? 0.16 : 0.28;
        bool pOk = transcodeVideo(
            ctx->primaryPart,
            wantMuxAudio ? ctx->audioPart : L"",
            ctx->primaryStaging,
            ctx->quality,
            [&](double r) {
                updateOfflineStage(ctx, runId, wantsTranscode ? "压缩转码中" : "合成保存中", 0.68 + r * span1);
            },
            isStale
        );

        if (isStale()) {
            cleanupStaging();
            return;
        }
        if (!pOk) {
            cleanupAllTemps();
            markOfflineError(ctx, runId, wantMuxAudio ? "人声音轨合成失败，已取消覆盖原有缓存" : (wantsTranscode ? "主视频压缩转码失败" : "主视频导出失败"));
            return;
        }

        VideoResolutionInfo pFinalInfo = validateVideoFile(ctx->primaryStaging);
        if (isStale()) { cleanupStaging(); return; }
        if (!pFinalInfo.valid) {
            cleanupAllTemps();
            markOfflineError(ctx, runId, "主视频校验失败：" + (pFinalInfo.error.empty() ? "无有效视频轨道" : pFinalInfo.error));
            return;
        }
        if (expectAudio && !pFinalInfo.hasAudio) {
            cleanupAllTemps();
            markOfflineError(ctx, runId, "合成后的视频缺少音轨，请重试");
            return;
        }

        // 2. Validate and process secondary stream if dual mode (BOTH must succeed!)
        VideoResolutionInfo sFinalInfo;
        if (ctx->needSecondary) {
            if (ctx->secondaryPart.empty() || !fileExists(ctx->secondaryPart)) {
                cleanupAllTemps();
                markOfflineError(ctx, runId, "双屏副视频下载缺失，请重新下载");
                return;
            }
            VideoResolutionInfo rawSInfo = validateVideoFile(ctx->secondaryPart);
            if (isStale()) { cleanupStaging(); return; }
            if (!rawSInfo.valid) {
                cleanupAllTemps();
                markOfflineError(ctx, runId, "双屏副视频无效：" + (rawSInfo.error.empty() ? "无法读取视频轨道" : rawSInfo.error));
                return;
            }
            updateOfflineStage(ctx, runId, wantsTranscode ? "压缩教师画面" : "校验教师画面", 0.84);
            bool sOk = transcodeVideo(
                ctx->secondaryPart,
                L"",
                ctx->secondaryStaging,
                ctx->quality,
                [&](double r) {
                    updateOfflineStage(ctx, runId, wantsTranscode ? "压缩教师画面" : "保存教师画面", 0.84 + r * 0.12);
                },
                isStale
            );
            if (isStale()) {
                cleanupStaging();
                return;
            }
            if (!sOk) {
                cleanupAllTemps();
                markOfflineError(ctx, runId, "双屏副视频处理失败，已保留原有缓存");
                return;
            }
            sFinalInfo = validateVideoFile(ctx->secondaryStaging);
            if (isStale()) { cleanupStaging(); return; }
            if (!sFinalInfo.valid || (rawSInfo.hasAudio && !sFinalInfo.hasAudio)) {
                cleanupAllTemps();
                markOfflineError(ctx, runId, "双屏副视频校验失败：" + (sFinalInfo.error.empty() ? "无有效视频轨道" : sFinalInfo.error));
                return;
            }
        }

        if (isStale()) {
            cleanupStaging();
            return;
        }

        // Keep account changes, pause/delete and replacement from interleaving
        // between the final ownership check, file moves and index publication.
        std::unique_lock<std::mutex> publish(ioMu_);
        if (!currentJobLocked(ctx, runId)) { cleanupStaging(); return; }
        if (!moveFileReplaceSafe(ctx->primaryStaging, ctx->primaryDest)) {
            cleanupAllTemps();
            publish.unlock();
            markOfflineError(ctx, runId, "替换正式主视频文件失败");
            return;
        }
        int64_t secSize = 0;
        if (ctx->needSecondary) {
            if (!moveFileReplaceSafe(ctx->secondaryStaging, ctx->secondaryDest)) {
                cleanupAllTemps();
                publish.unlock();
                markOfflineError(ctx, runId, "替换正式副视频文件失败");
                return;
            }
            secSize = std::max<int64_t>(0, getFileSize(ctx->secondaryDest));
        }

        cleanupAllTemps();
        ctx->completed = true;

        int64_t priSize = std::max<int64_t>(0, getFileSize(ctx->primaryDest));
        int64_t totalSize = priSize + secSize;

        activeJobs_.erase(ctx->courId);
        if (activeUserId_ == ctx->ownerUserId) {
            if (auto it = offlineRecords_.find(ctx->courId); it != offlineRecords_.end()) {
                it->second.status = "done";
                it->second.stage = "已完成";
                it->second.error.clear();
                it->second.speedBytesPerSec = 0.0;
                it->second.progress = 1.0;
                it->second.receivedBytes = totalSize;
                it->second.totalBytes = totalSize;
                it->second.durationSec = pFinalInfo.durationSec;
                it->second.hasDurationSec = true;
                it->second.primaryRole = ctx->primaryRole;
                it->second.primaryHasAudio = pFinalInfo.hasAudio;
                it->second.hasPrimaryHasAudio = true;
                if (ctx->needSecondary) {
                    it->second.secondaryRole = ctx->secondaryRole.empty() ? "teacher" : ctx->secondaryRole;
                    it->second.secondaryHasAudio = sFinalInfo.hasAudio;
                    it->second.hasSecondaryHasAudio = true;
                }
                if (!pFinalInfo.resolution.empty()) {
                    it->second.actualResolution = pFinalInfo.resolution;
                    it->second.qualityLabel = pFinalInfo.label;
                }
                it->second.primaryDone = true;
                it->second.secondaryDone = ctx->needSecondary;
                it->second.audioDone = ctx->needAudio;
                if (!saveOfflineIndexLocked(ctx->ownerUserId)) {
                    it->second.status = "error";
                    it->second.stage = "保存失败";
                    it->second.error = "视频已生成，但离线索引写入失败，请检查磁盘空间";
                }
            }
        }
        publish.unlock();
        appendDiagnosticLog("INFO", "offline-download", "finished courId=" + ctx->courId + " quality=" + ctx->quality);
    }).detach();
}

} // namespace ft
