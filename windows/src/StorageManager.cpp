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

static const std::array<const char*, 9> kSharedPrefKeys = {
    "theme", "defaultSpeed", "subtitleEnabled", "sidebarOpen",
    "layoutMode", "videoFit", "enhanceLevel", "audioEnhance", "onboardingCompleted"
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

static void copyDirectoryRecursive(const std::wstring& srcDir, const std::wstring& dstDir) {
    ensureDir(dstDir);
    std::wstring pattern = joinPath(srcDir, L"*");
    WIN32_FIND_DATAW fd{};
    HANDLE h = FindFirstFileW(pattern.c_str(), &fd);
    if (h == INVALID_HANDLE_VALUE) return;
    do {
        std::wstring name = fd.cFileName;
        if (name == L"." || name == L"..") continue;
        std::wstring srcPath = joinPath(srcDir, name);
        std::wstring dstPath = joinPath(dstDir, name);
        if (fd.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) {
            copyDirectoryRecursive(srcPath, dstPath);
        } else {
            CopyFileW(srcPath.c_str(), dstPath.c_str(), TRUE);
        }
    } while (FindNextFileW(h, &fd));
    FindClose(h);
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
    ensureDir(baseDir_);
    ensureDir(usersDir_);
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
std::wstring StorageManager::offlineVideosDirFor(const std::string& userId) const {
    return joinPath(offlineRootDirFor(userId), L"videos");
}
std::wstring StorageManager::offlineTmpDirFor(const std::string& userId) const {
    return joinPath(offlineRootDirFor(userId), L"tmp");
}
std::wstring StorageManager::offlineIndexPathFor(const std::string& userId) const {
    return joinPath(offlineRootDirFor(userId), L"index.json");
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
json StorageManager::legacyDataSummaryLocked() const {
    std::string migRaw = readFileBytes(legacyMigrationPath_);
    if (!migRaw.empty()) {
        try {
            json mig = json::parse(migRaw);
            if (mig.is_object()) {
                std::string claimedBy = mig.value("claimedBy", "");
                if (!claimedBy.empty()) {
                    return {{"hasUnclaimed", false}, {"claimedBy", claimedBy}, {"notesCount", 0}, {"offlineCount", 0}, {"searchIndexCount", 0}, {"hasLearningPrefs", false}};
                }
                if (mig.value("dismissed", false)) {
                    return {{"hasUnclaimed", false}, {"dismissed", true}, {"notesCount", 0}, {"offlineCount", 0}, {"searchIndexCount", 0}, {"hasLearningPrefs", false}};
                }
            }
        } catch (...) {}
    }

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
    return {
        {"hasUnclaimed", hasUnclaimed},
        {"notesCount", notesCount},
        {"offlineCount", offlineCount},
        {"searchIndexCount", searchIndexCount},
        {"hasLearningPrefs", hasLearningPrefs},
    };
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

json StorageManager::setActiveAccount(
    const std::string& userId,
    const std::string& userName,
    const std::string& orgaName,
    bool persistLastActive,
    bool clearLastActive
) {
    std::string target = trimAscii(userId);
    std::lock_guard<std::mutex> lk(ioMu_);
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

    json shared = readSharedPrefsDictLocked();
    if (clearLastActive) {
        shared.erase("lastActiveAccount");
    } else if (!activeUserId_.empty() && persistLastActive) {
        json entry = {
            {"id", activeUserId_},
            {"userName", userName},
            {"orgaName", orgaName},
            {"updatedAt", static_cast<double>(nowUnixMillis())},
        };
        shared["lastActiveAccount"] = entry;
        json known = json::array();
        known.push_back(entry);
        if (shared.contains("knownAccounts") && shared["knownAccounts"].is_array()) {
            for (const auto& k : shared["knownAccounts"]) {
                if (k.is_object() && k.value("id", "") != activeUserId_ && known.size() < 10) {
                    known.push_back(k);
                }
            }
        }
        shared["knownAccounts"] = std::move(known);
    }
    writeSharedPrefsDictLocked(shared);

    return {
        {"activeUserId", activeUserId_.empty() ? json(nullptr) : json(activeUserId_)},
        {"lastActiveAccount", shared.contains("lastActiveAccount") ? shared["lastActiveAccount"] : json(nullptr)},
        {"knownAccounts", (shared.contains("knownAccounts") && shared["knownAccounts"].is_array()) ? shared["knownAccounts"] : json::array()},
        {"legacyData", legacyDataSummaryLocked()},
    };
}

StorageApiResult StorageManager::claimLegacyData() {
    std::lock_guard<std::mutex> lk(ioMu_);
    if (activeUserId_.empty()) {
        return makeErr(403, "no_active_account", "未登录账号，无法导入旧版数据");
    }
    json summary = legacyDataSummaryLocked();
    if (!summary.value("hasUnclaimed", false)) {
        return makeOk({{"claimed", false}, {"message", "没有待导入的旧版数据"}});
    }

    std::string uid = activeUserId_;
    ensureUserDirs(uid);
    std::wstring backupName = L"legacy_backup_" + std::to_wstring(nowUnixSeconds());
    std::wstring backupDir = joinPath(baseDir_, backupName);
    if (!ensureDir(backupDir)) {
        return makeErr(500, "backup_failed", "创建旧版数据备份目录失败");
    }

    // 1. Backup prefs & merge learning prefs
    if (fileExists(prefsPath_)) {
        CopyFileW(prefsPath_.c_str(), joinPath(backupDir, L"prefs.json").c_str(), FALSE);
    }
    json rootShared = readSharedPrefsDictLocked();
    json userPrefs = json::object();
    std::string upRaw = readFileBytes(userPrefsPathFor(uid));
    if (!upRaw.empty()) {
        try {
            json p = json::parse(upRaw);
            if (p.is_object()) userPrefs = std::move(p);
        } catch (...) {}
    }
    for (const char* k : kLearningPrefKeys) {
        if (!rootShared.contains(k)) continue;
        if (rootShared[k].is_array() && !rootShared[k].empty() && !userPrefs.contains(k)) {
            userPrefs[k] = rootShared[k];
        } else if (rootShared[k].is_object() && !rootShared[k].empty()) {
            if (!userPrefs.contains(k) || !userPrefs[k].is_object()) userPrefs[k] = json::object();
            for (auto it = rootShared[k].begin(); it != rootShared[k].end(); ++it) {
                if (!userPrefs[k].contains(it.key())) userPrefs[k][it.key()] = it.value();
            }
        }
    }
    if (!writeFileAtomic(userPrefsPathFor(uid), userPrefs.dump())) {
        return makeErr(500, "migration_failed", "写入用户偏好失败");
    }

    // 2. Backup & copy notes/
    std::wstring rootNotes = joinPath(baseDir_, L"notes");
    if (dirExists(rootNotes)) {
        copyDirectoryRecursive(rootNotes, joinPath(backupDir, L"notes"));
        std::wstring dstNotes = notesDirFor(uid);
        for (const auto& f : listFilesInDir(rootNotes, L"")) {
            std::wstring dst = joinPath(dstNotes, baseName(f));
            CopyFileW(f.c_str(), dst.c_str(), TRUE); // failIfExists = TRUE
        }
    }

    // 3. Backup & copy search_index/
    std::wstring rootIdx = joinPath(baseDir_, L"search_index");
    if (dirExists(rootIdx)) {
        copyDirectoryRecursive(rootIdx, joinPath(backupDir, L"search_index"));
        std::wstring dstIdx = searchIndexDirFor(uid);
        for (const auto& f : listFilesInDir(rootIdx, L"")) {
            std::wstring dst = joinPath(dstIdx, baseName(f));
            CopyFileW(f.c_str(), dst.c_str(), TRUE);
        }
    }

    // 4. Backup & copy offline/
    std::wstring rootOff = joinPath(baseDir_, L"offline");
    if (dirExists(rootOff)) {
        copyDirectoryRecursive(rootOff, joinPath(backupDir, L"offline"));
        std::wstring dstVideos = offlineVideosDirFor(uid);
        for (const auto& srcDir : {joinPath(rootOff, L"videos"), rootOff}) {
            if (!dirExists(srcDir)) continue;
            for (const auto& f : listFilesInDir(srcDir, L"mp4")) {
                std::wstring dst = joinPath(dstVideos, baseName(f));
                CopyFileW(f.c_str(), dst.c_str(), TRUE);
            }
        }
        std::string offRaw = readFileBytes(joinPath(rootOff, L"index.json"));
        if (!offRaw.empty()) {
            try {
                json arr = json::parse(offRaw);
                if (arr.is_array()) {
                    for (const auto& item : arr) {
                        if (!item.is_object()) continue;
                        OfflineRecord r = OfflineRecord::fromJson(item);
                        if (!r.courId.empty() && offlineRecords_.find(r.courId) == offlineRecords_.end()) {
                            if (r.status == "downloading") {
                                r.status = "paused";
                                r.stage = "已暂停";
                            }
                            offlineRecords_[r.courId] = std::move(r);
                        }
                    }
                    saveOfflineIndexLocked(uid);
                }
            } catch (...) {}
        }
    }

    json marker = {
        {"claimedBy", uid},
        {"claimedAt", static_cast<double>(nowUnixMillis())},
        {"backupDir", wideToUtf8(backupName)},
    };
    if (!writeFileAtomic(legacyMigrationPath_, marker.dump())) {
        return makeErr(500, "migration_failed", "保存迁移记录失败");
    }

    return makeOk({
        {"claimed", true},
        {"backupDir", wideToUtf8(backupName)},
        {"legacyData", {{"hasUnclaimed", false}, {"claimedBy", uid}, {"notesCount", 0}, {"offlineCount", 0}, {"searchIndexCount", 0}, {"hasLearningPrefs", false}}},
    });
}

bool StorageManager::dismissLegacyData() {
    std::lock_guard<std::mutex> lk(ioMu_);
    json marker = {
        {"dismissed", true},
        {"dismissedAt", static_cast<double>(nowUnixMillis())},
    };
    return writeFileAtomic(legacyMigrationPath_, marker.dump());
}

// MARK: - Prefs & User Data
std::string StorageManager::readPrefs() {
    std::lock_guard<std::mutex> lk(ioMu_);
    json shared = readSharedPrefsDictLocked();
    for (const char* lkKey : kLearningPrefKeys) shared.erase(lkKey);
    if (!activeUserId_.empty()) {
        std::string upRaw = readFileBytes(userPrefsPathFor(activeUserId_));
        if (!upRaw.empty()) {
            try {
                json userObj = json::parse(upRaw);
                if (userObj.is_object()) {
                    for (const char* lkKey : kLearningPrefKeys) {
                        if (userObj.contains(lkKey)) shared[lkKey] = userObj[lkKey];
                    }
                }
            } catch (...) {}
        }
    }
    return shared.dump();
}

StorageApiResult StorageManager::writePrefs(const std::string& data) {
    json incoming;
    try {
        incoming = json::parse(data);
        if (!incoming.is_object()) return makeErr(400, "invalid_json", "偏好数据格式无效");
    } catch (...) {
        return makeErr(400, "invalid_json", "偏好数据格式无效");
    }

    std::lock_guard<std::mutex> lk(ioMu_);
    json shared = readSharedPrefsDictLocked();
    for (auto it = incoming.begin(); it != incoming.end(); ++it) {
        if (isSharedPrefKey(it.key())) shared[it.key()] = it.value();
    }
    if (!writeSharedPrefsDictLocked(shared)) {
        return makeErr(500, "write_failed", "保存偏好设置失败");
    }

    bool hasLearning = false;
    for (auto it = incoming.begin(); it != incoming.end(); ++it) {
        if (isLearningPrefKey(it.key())) { hasLearning = true; break; }
    }
    if (hasLearning) {
        if (activeUserId_.empty()) {
            return makeOk({{"ok", true}, {"sharedOnly", true}});
        }
        ensureUserDirs(activeUserId_);
        std::wstring upPath = userPrefsPathFor(activeUserId_);
        json userObj = json::object();
        std::string raw = readFileBytes(upPath);
        if (!raw.empty()) {
            try {
                json p = json::parse(raw);
                if (p.is_object()) userObj = std::move(p);
            } catch (...) {}
        }
        for (auto it = incoming.begin(); it != incoming.end(); ++it) {
            if (isLearningPrefKey(it.key())) userObj[it.key()] = it.value();
        }
        if (!writeFileAtomic(upPath, userObj.dump())) {
            return makeErr(500, "write_failed", "保存学习数据失败");
        }
    }
    return makeOk({{"ok", true}});
}

StorageApiResult StorageManager::readUserData() {
    std::lock_guard<std::mutex> lk(ioMu_);
    if (activeUserId_.empty()) {
        return makeOk({
            {"favorites", json::array()},
            {"favoriteLectures", json::array()},
            {"courseRemarks", json::object()},
            {"watchProgress", json::object()},
        });
    }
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

StorageApiResult StorageManager::writeUserData(const std::string& data) {
    json incoming;
    try {
        incoming = json::parse(data);
        if (!incoming.is_object()) return makeErr(400, "invalid_json", "学习数据格式无效");
    } catch (...) {
        return makeErr(400, "invalid_json", "学习数据格式无效");
    }
    std::lock_guard<std::mutex> lk(ioMu_);
    if (activeUserId_.empty()) {
        return makeErr(403, "no_active_account", "未登录账号，禁止写入学习数据");
    }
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
std::string StorageManager::readAllSearchIndices() {
    std::lock_guard<std::mutex> lk(ioMu_);
    if (activeUserId_.empty()) return R"({"courses":{}})";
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
    return json({{"courses", std::move(courses)}}).dump();
}

StorageApiResult StorageManager::writeSearchIndex(const std::string& teclId, const std::string& data) {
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
    if (activeUserId_.empty()) return makeErr(403, "no_active_account", "未登录账号，禁止写入索引");
    ensureUserDirs(activeUserId_);
    obj["teclId"] = trimmed;
    if (!writeFileAtomic(searchIndexFileFor(trimmed, activeUserId_), obj.dump())) {
        return makeErr(500, "write_failed", "写入索引文件失败");
    }
    return makeOk({{"ok", true}});
}

StorageApiResult StorageManager::clearAllSearchIndices() {
    std::lock_guard<std::mutex> lk(ioMu_);
    if (activeUserId_.empty()) return makeErr(403, "no_active_account", "未登录账号，禁止清空索引");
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

StorageApiResult StorageManager::listNotes(const std::string& courId) {
    std::lock_guard<std::mutex> lk(ioMu_);
    if (activeUserId_.empty()) return makeOk({{"notes", json::array()}});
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

json StorageManager::listAllNotes() {
    std::lock_guard<std::mutex> lk(ioMu_);
    if (activeUserId_.empty()) return json::array();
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
    return out;
}

StorageApiResult StorageManager::createNote(const std::string& courId, const json& payload) {
    std::string uid;
    std::wstring uNotesDir;
    std::wstring file;
    {
        std::lock_guard<std::mutex> lk(ioMu_);
        if (activeUserId_.empty()) return makeErr(403, "no_active_account", "未登录账号，禁止保存笔记");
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
    if (activeUserId_ != uid) {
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

StorageApiResult StorageManager::updateNote(const std::string& courId, const std::string& noteId, const std::string& text) {
    std::lock_guard<std::mutex> lk(ioMu_);
    if (activeUserId_.empty()) return makeErr(403, "no_active_account", "未登录账号，禁止编辑笔记");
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

StorageApiResult StorageManager::deleteNote(const std::string& courId, const std::string& noteId) {
    std::lock_guard<std::mutex> lk(ioMu_);
    if (activeUserId_.empty()) return makeErr(403, "no_active_account", "未登录账号，禁止删除笔记");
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

std::wstring StorageManager::noteImagePath(const std::string& fileName) {
    std::lock_guard<std::mutex> lk(ioMu_);
    if (activeUserId_.empty()) return {};
    std::wstring safe = baseName(utf8ToWide(fileName));
    if (safe.empty() || fileExtensionLower(safe) != L"png") return {};
    std::wstring full = joinPath(notesDirFor(activeUserId_), safe);
    return fileExists(full) ? full : L"";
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

json StorageManager::saveMarkdownBundleWithDialog(
    const std::string& defaultName,
    const std::string& content,
    const std::vector<std::string>& imageNames
) {
    std::vector<std::pair<std::wstring, std::wstring>> validImages;
    for (const auto& raw : imageNames) {
        std::wstring safe = baseName(utf8ToWide(raw));
        std::wstring full = noteImagePath(wideToUtf8(safe));
        if (!full.empty()) validImages.emplace_back(safe, full);
    }

    std::wstring base = utf8ToWide(defaultName);
    if (fileExtensionLower(base) == L"md" && base.size() > 3) base.resize(base.size() - 3);
    std::wstring cleanBase = sanitizeWindowsFilename(base, L"补天笔记导出");

    if (validImages.empty()) {
        std::wstring filter = makeFilter(L"Markdown 笔记 (*.md)\0*.md\0所有文件 (*.*)\0*.*\0");
        std::wstring dest = showSaveDialog(cleanBase + L".md", L"导出 Markdown 笔记", filter);
        if (dest.empty()) return {{"saved", false}, {"cancelled", true}};
        if (!writeFileAtomic(dest, content)) {
            return {{"saved", false}, {"cancelled", false}, {"error", "写入 Markdown 文件失败"}};
        }
        revealInExplorer(dest);
        return {{"saved", true}, {"cancelled", false}};
    }

    std::wstring parentDir = showPickFolderDialog(L"选择保存目录（将创建同名笔记文件夹，含 Markdown 和 images/ 截图）");
    if (parentDir.empty()) return {{"saved", false}, {"cancelled", true}};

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
        return {{"saved", false}, {"cancelled", false}, {"error", "创建导出目录失败"}};
    }

    std::wstring mdName = sanitizeWindowsFilename(baseName(targetDir), L"笔记") + L".md";
    std::wstring mdPath = joinPath(targetDir, mdName);
    if (!writeFileAtomic(mdPath, content)) {
        return {{"saved", false}, {"cancelled", false}, {"error", "写入 Markdown 文件失败"}};
    }
    int copied = 0;
    for (const auto& item : validImages) {
        if (!CopyFileW(item.second.c_str(), joinPath(imagesDir, item.first).c_str(), FALSE)) {
            return {{"saved", false}, {"cancelled", false}, {"error", "复制截图文件失败"}};
        }
        ++copied;
    }
    revealInExplorer(mdPath);
    return {{"saved", true}, {"cancelled", false}, {"imagesCopied", copied}};
}

std::string StorageManager::buildNotesHtmlDocument(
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
        if (item.contains("imageName") && item["imageName"].is_string()) {
            std::wstring p = noteImagePath(item["imageName"].get<std::string>());
            if (!p.empty()) {
                std::string bytes = readFileBytes(p);
                if (!bytes.empty()) {
                    imgTag = "<img src=\"data:image/png;base64," + base64Encode(bytes) +
                             "\" alt=\"课堂截图 " + escapeHtml(timeLabel) + "\" />";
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

bool StorageManager::exportNotesHTMLWithDialog(
    const std::string& defaultName,
    const std::string& courseName,
    const std::string& lectureTitle,
    const std::string& teacherName,
    const json& notes
) {
    std::wstring name = utf8ToWide(defaultName);
    if (fileExtensionLower(name) != L"html") name += L".html";
    std::wstring filter = makeFilter(L"网页笔记 (*.html)\0*.html\0所有文件 (*.*)\0*.*\0");
    std::wstring dest = showSaveDialog(name, L"导出单文件网页笔记（图文一体）", filter);
    if (dest.empty()) return false;
    std::string html = buildNotesHtmlDocument(courseName, lectureTitle, teacherName, notes);
    bool ok = writeFileAtomic(dest, html);
    if (ok) revealInExplorer(dest);
    return ok;
}

bool StorageManager::exportNotesPDFWithDialog(
    const std::string& defaultName,
    const std::string& courseName,
    const std::string& lectureTitle,
    const std::string& teacherName,
    const json& notes
) {
    std::wstring name = utf8ToWide(defaultName);
    if (fileExtensionLower(name) != L"pdf") name += L".pdf";
    std::wstring filter = makeFilter(L"PDF 文档 (*.pdf)\0*.pdf\0所有文件 (*.*)\0*.*\0");
    std::wstring dest = showSaveDialog(name, L"导出 PDF 笔记（图文一体）", filter);
    if (dest.empty()) return false;
    if (!printHtmlToPdf_) return false;

    std::wstring html = utf8ToWide(buildNotesHtmlDocument(courseName, lectureTitle, teacherName, notes));
    bool ok = printHtmlToPdf_(html, dest);
    if (ok) revealInExplorer(dest);
    return ok;
}

bool StorageManager::downloadAndSavePDF(const std::string& urlString, const std::string& defaultName) {
    std::string target = urlString;
    if (target.rfind("/api/", 0) == 0) {
        target = "https://ft.nuaa.edu.cn/jy-application-resourcemanage" + target.substr(4);
    }
    ParsedUrl parsed = parseHttpUrl(target);
    if (!parsed.valid || !isAllowedNuaaHost(parsed.host)) return false;

    std::vector<std::pair<std::string, std::string>> headers = {
        {"Referer", "https://ft.nuaa.edu.cn/jy-application-resourcemanage-ui/"},
    };
    std::string cookie = CookieStore::shared().headerForUrl(parsed.host, parsed.pathAndQuery, parsed.isHttps);
    if (!cookie.empty()) headers.emplace_back("Cookie", cookie);

    SimpleHttpResponse res = winHttpRequest("GET", target, headers, "", false, 30000);
    if (!res.ok || res.status != 200 || res.body.empty()) return false;

    std::wstring filter = makeFilter(L"PDF / 课程资料 (*.*)\0*.*\0");
    std::wstring dest = showSaveDialog(utf8ToWide(defaultName), L"保存课程资料", filter);
    if (dest.empty()) return false;
    bool ok = writeFileAtomic(dest, res.body);
    if (ok) revealInExplorer(dest);
    return ok;
}

bool StorageManager::openOfflineFolder(const std::string& fileName) {
    std::wstring dir;
    {
        std::lock_guard<std::mutex> lk(ioMu_);
        if (activeUserId_.empty()) return false;
        ensureUserDirs(activeUserId_);
        dir = offlineVideosDirFor(activeUserId_);
    }
    if (!fileName.empty()) {
        std::wstring p = offlineVideoPath(fileName);
        if (!p.empty()) {
            revealInExplorer(p);
            return true;
        }
    }
    auto fn = [dir]() {
        ShellExecuteW(nullptr, L"explore", dir.c_str(), nullptr, nullptr, SW_SHOWDEFAULT);
    };
    if (dispatchUi_) dispatchUi_(fn);
    else fn();
    return true;
}

// MARK: - Offline Video Downloads (P1-04 track probe, P1-05 validation & staging atomic replace, P2-02 concurrency)
void StorageManager::loadOfflineIndexLocked(const std::string& userId) {
    std::wstring indexPath = offlineIndexPathFor(userId);
    std::wstring videosDir = offlineVideosDirFor(userId);
    std::wstring rootDir = offlineRootDirFor(userId);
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
            if (rec.status == "downloading") {
                if (!rec.primaryUrl.empty()) {
                    rec.status = "paused";
                    rec.stage = "已暂停";
                } else {
                    rec.status = "error";
                    rec.stage = "需重新下载";
                    rec.error = "上次下载已中断且缺少续传信息，请重新下载";
                }
                rec.speedBytesPerSec = 0.0;
                dirty = true;
            } else if (rec.status == "done") {
                std::wstring safeP = baseName(utf8ToWide(rec.fileName));
                std::wstring p1 = joinPath(videosDir, safeP);
                std::wstring p2 = joinPath(rootDir, safeP);
                std::wstring actualP = fileExists(p1) ? p1 : (fileExists(p2) ? p2 : L"");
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
                    std::wstring s1 = joinPath(videosDir, safeS);
                    std::wstring s2 = joinPath(rootDir, safeS);
                    std::wstring actualS = fileExists(s1) ? s1 : (fileExists(s2) ? s2 : L"");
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

void StorageManager::saveOfflineIndexLocked(const std::string& userId) const {
    std::vector<OfflineRecord> list;
    list.reserve(offlineRecords_.size());
    for (const auto& kv : offlineRecords_) list.push_back(kv.second);
    std::sort(list.begin(), list.end(), [](const OfflineRecord& a, const OfflineRecord& b) {
        return a.createdAt > b.createdAt;
    });
    json arr = json::array();
    for (const auto& r : list) arr.push_back(r.toJson());
    writeFileAtomic(offlineIndexPathFor(userId), arr.dump());
}

std::vector<OfflineRecord> StorageManager::listOffline() {
    std::lock_guard<std::mutex> lk(ioMu_);
    if (activeUserId_.empty()) return {};
    std::vector<OfflineRecord> list;
    list.reserve(offlineRecords_.size());
    for (const auto& kv : offlineRecords_) list.push_back(kv.second);
    std::sort(list.begin(), list.end(), [](const OfflineRecord& a, const OfflineRecord& b) {
        return a.createdAt > b.createdAt;
    });
    return list;
}

std::wstring StorageManager::offlineVideoPath(const std::string& fileName) {
    std::lock_guard<std::mutex> lk(ioMu_);
    if (activeUserId_.empty()) return {};
    std::wstring safe = baseName(utf8ToWide(fileName));
    if (safe.empty() || fileExtensionLower(safe) != L"mp4") return {};
    std::wstring full = joinPath(offlineVideosDirFor(activeUserId_), safe);
    if (fileExists(full)) return full;
    std::wstring legacy = joinPath(offlineRootDirFor(activeUserId_), safe);
    return fileExists(legacy) ? legacy : L"";
}

StorageApiResult StorageManager::startOfflineDownload(const json& payload) {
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

    std::string baseTok = sanitizeToken(courId);
    std::string suffix = (viewMode == "dual") ? "dual_ppt" : ((viewMode == "teacher") ? "teacher" : "ppt");
    std::string fileName = baseTok + "_" + suffix + "_" + quality + ".mp4";

    std::string secondaryUrl;
    std::string secondaryFileName;
    std::string secondaryLocalUrl;
    if (viewMode == "dual" && payload.contains("secondaryUrl") && payload["secondaryUrl"].is_string()) {
        std::string s = payload["secondaryUrl"].get<std::string>();
        if (isAllowedNuaaURL(s)) {
            secondaryUrl = s;
            secondaryFileName = baseTok + "_dual_teacher_" + quality + ".mp4";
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
        if (activeUserId_.empty()) return makeErr(403, "no_active_account", "未登录账号，无法开始下载");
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
        DeleteFileW(ctx->primaryPart.c_str());
        DeleteFileW(ctx->primaryStaging.c_str());
        if (!secondaryUrl.empty()) {
            ctx->needSecondary = true;
            ctx->secondaryDest = joinPath(videosDir, utf8ToWide(secondaryFileName));
            ctx->secondaryPart = joinPath(tmpDir, utf8ToWide(baseTok + "_secondary.part"));
            ctx->secondaryStaging = joinPath(tmpDir, utf8ToWide(baseTok + "_secondary.staging.mp4"));
            DeleteFileW(ctx->secondaryPart.c_str());
            DeleteFileW(ctx->secondaryStaging.c_str());
        }
        if (!audioUrl.empty()) {
            ctx->needAudio = true;
            ctx->audioPart = joinPath(tmpDir, utf8ToWide(baseTok + "_audio.part"));
            DeleteFileW(ctx->audioPart.c_str());
        }
        ctx->lastSampleSec = monotonicSec();
        runId = ctx->desiredRunId.fetch_add(1) + 1;

        offlineRecords_[courId] = rec;
        activeJobs_[courId] = ctx;
        saveOfflineIndexLocked(uid);
    }

    launchJobWorker(ctx, runId);
    return makeOk({{"record", rec.toJson()}});
}

StorageApiResult StorageManager::pauseOffline(const std::string& courId) {
    std::lock_guard<std::mutex> lk(ioMu_);
    if (activeUserId_.empty()) return makeErr(403, "no_active_account", "未登录账号");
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

StorageApiResult StorageManager::resumeOffline(const std::string& courId) {
    std::shared_ptr<JobContext> ctx;
    uint64_t runId = 0;
    OfflineRecord out;
    {
        std::lock_guard<std::mutex> lk(ioMu_);
        if (activeUserId_.empty()) return makeErr(403, "no_active_account", "未登录账号");
        auto it = offlineRecords_.find(courId);
        if (it == offlineRecords_.end() || it->second.status != "paused") {
            return makeErr(404, "not_paused", "没有可恢复的暂停任务");
        }
        std::string uid = activeUserId_;
        ensureUserDirs(uid);
        auto jit = activeJobs_.find(courId);
        if (jit != activeJobs_.end() && !jit->second->deleted && !jit->second->completed) {
            ctx = jit->second;
        } else {
            const OfflineRecord& rec = it->second;
            if (rec.primaryUrl.empty() || !isAllowedNuaaURL(rec.primaryUrl)) {
                return makeErr(409, "cannot_resume", "缺少续传地址，请重新下载");
            }
            std::string baseTok = sanitizeToken(courId);
            std::wstring videosDir = offlineVideosDirFor(uid);
            std::wstring tmpDir = offlineTmpDirFor(uid);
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
            ctx->primaryDone = rec.primaryDone && fileExists(ctx->primaryPart);
            if (!rec.secondaryUrl.empty() && !rec.secondaryFileName.empty()) {
                ctx->needSecondary = true;
                ctx->secondaryDest = joinPath(videosDir, baseName(utf8ToWide(rec.secondaryFileName)));
                ctx->secondaryPart = joinPath(tmpDir, utf8ToWide(baseTok + "_secondary.part"));
                ctx->secondaryStaging = joinPath(tmpDir, utf8ToWide(baseTok + "_secondary.staging.mp4"));
                ctx->secondaryDone = rec.secondaryDone && fileExists(ctx->secondaryPart);
            }
            if (!rec.audioUrl.empty()) {
                ctx->needAudio = true;
                ctx->audioPart = joinPath(tmpDir, utf8ToWide(baseTok + "_audio.part"));
                ctx->audioDone = rec.audioDone && fileExists(ctx->audioPart);
            }
            activeJobs_[courId] = ctx;
        }
        ctx->failed = false;
        runId = ctx->desiredRunId.fetch_add(1) + 1;
        {
            std::lock_guard<std::mutex> clk(ctx->mu);
            ctx->lastSampleSec = monotonicSec();
            ctx->lastSampleBytes = ctx->totalReceivedLocked();
            ctx->smoothedSpeed = 0.0;
        }
        it->second.status = "downloading";
        it->second.stage = "下载中";
        it->second.speedBytesPerSec = 0.0;
        it->second.error.clear();
        out = it->second;
        saveOfflineIndexLocked(uid);
    }
    launchJobWorker(ctx, runId);
    return makeOk({{"record", out.toJson()}});
}

StorageApiResult StorageManager::retryOffline(const std::string& courId) {
    json payload;
    {
        std::lock_guard<std::mutex> lk(ioMu_);
        if (activeUserId_.empty()) return makeErr(403, "no_active_account", "未登录账号");
        auto it = offlineRecords_.find(courId);
        if (it == offlineRecords_.end()) return makeErr(404, "not_found", "未找到该离线任务");
        const OfflineRecord& rec = it->second;
        if (rec.primaryUrl.empty()) return makeErr(409, "missing_url", "缺少原始下载地址，请从课程页面重新下载");
        payload = {
            {"courId", rec.courId},
            {"teclId", rec.teclId},
            {"courseName", rec.courseName},
            {"lectureTitle", rec.lectureTitle},
            {"teacherName", rec.teacherName},
            {"primaryUrl", rec.primaryUrl},
            {"viewMode", rec.viewMode.empty() ? "ppt" : rec.viewMode},
            {"quality", rec.quality.empty() ? "original" : rec.quality},
        };
        if (!rec.secondaryUrl.empty()) payload["secondaryUrl"] = rec.secondaryUrl;
        if (!rec.audioUrl.empty()) payload["teacherAudioUrl"] = rec.audioUrl;
        if (!rec.courBeginTime.empty()) payload["courBeginTime"] = rec.courBeginTime;
        if (rec.hasDurationSec) payload["durationSec"] = rec.durationSec;
    }
    return startOfflineDownload(payload);
}

StorageApiResult StorageManager::deleteOffline(const std::string& courId) {
    std::shared_ptr<JobContext> job;
    OfflineRecord rec;
    bool hadRec = false;
    std::string uid;
    {
        std::lock_guard<std::mutex> lk(ioMu_);
        if (activeUserId_.empty()) return makeErr(403, "no_active_account", "未登录账号");
        uid = activeUserId_;
        if (auto jit = activeJobs_.find(courId); jit != activeJobs_.end()) {
            job = jit->second;
            job->deleted = true;
            job->desiredRunId.fetch_add(1);
            activeJobs_.erase(jit);
        }
        if (auto it = offlineRecords_.find(courId); it != offlineRecords_.end()) {
            rec = it->second;
            hadRec = true;
            offlineRecords_.erase(it);
            saveOfflineIndexLocked(uid);
        }
    }
    std::wstring videosDir = offlineVideosDirFor(uid);
    auto cleanup = [job, rec, hadRec, videosDir]() {
        if (job) {
            std::lock_guard<std::mutex> wlk(job->workerMu);
            DeleteFileW(job->primaryPart.c_str());
            DeleteFileW(job->primaryStaging.c_str());
            if (!job->secondaryPart.empty()) DeleteFileW(job->secondaryPart.c_str());
            if (!job->secondaryStaging.empty()) DeleteFileW(job->secondaryStaging.c_str());
            if (!job->audioPart.empty()) DeleteFileW(job->audioPart.c_str());
        }
        if (hadRec) {
            if (!rec.fileName.empty()) {
                DeleteFileW(joinPath(videosDir, baseName(utf8ToWide(rec.fileName))).c_str());
            }
            if (!rec.secondaryFileName.empty()) {
                DeleteFileW(joinPath(videosDir, baseName(utf8ToWide(rec.secondaryFileName))).c_str());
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

void StorageManager::updateOfflineStage(const std::string& courId, const std::string& ownerUserId, const std::string& stage, double progress) {
    std::lock_guard<std::mutex> lk(ioMu_);
    if (activeUserId_ != ownerUserId) return;
    auto it = offlineRecords_.find(courId);
    if (it == offlineRecords_.end()) return;
    it->second.stage = stage;
    it->second.speedBytesPerSec = 0.0;
    it->second.progress = std::max(it->second.progress, std::min(0.99, progress));
}

void StorageManager::markOfflineError(const std::string& courId, const std::string& ownerUserId, const std::string& message) {
    std::lock_guard<std::mutex> lk(ioMu_);
    if (activeUserId_ != ownerUserId) return;
    activeJobs_.erase(courId);
    auto it = offlineRecords_.find(courId);
    if (it == offlineRecords_.end() || it->second.status == "done") return;
    it->second.status = "error";
    it->second.stage = "失败";
    it->second.error = message;
    it->second.speedBytesPerSec = 0.0;
    saveOfflineIndexLocked(ownerUserId);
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
        WinHttpCloseHandle(hReq); WinHttpCloseHandle(hConnect); WinHttpCloseHandle(hSession);
        if (getFileSize(partPath) < 1024 || isTextOrHtmlFileHeader(partPath)) {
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
    int64_t totalExpected = (contentLen > 0) ? (startOffset + contentLen) : 0;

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
        if (activeUserId_ != ctx->ownerUserId) return;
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

    FlushFileBuffers(hFile);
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
        std::unique_lock<std::mutex> workerLock(ctx->workerMu);
        auto isStale = [&]() -> bool {
            return ctx->deleted.load() || ctx->completed.load() || ctx->desiredRunId.load() != runId;
        };
        if (isStale() || ctx->failed.load()) return;

        auto runRole = [&](const std::string& role, const std::string& url, const std::wstring& partPath, bool& doneFlag) {
            if (doneFlag || isStale() || ctx->failed.load()) return;
            std::string err;
            if (downloadFileWithRange(ctx, runId, role, url, partPath, err)) {
                {
                    std::lock_guard<std::mutex> clk(ctx->mu);
                    doneFlag = true;
                }
                std::lock_guard<std::mutex> lk(ioMu_);
                if (activeUserId_ == ctx->ownerUserId) {
                    if (auto it = offlineRecords_.find(ctx->courId); it != offlineRecords_.end()) {
                        if (role == "primary") it->second.primaryDone = true;
                        else if (role == "secondary") it->second.secondaryDone = true;
                        else it->second.audioDone = true;
                        saveOfflineIndexLocked(ctx->ownerUserId);
                    }
                }
            } else if (!isStale()) {
                if (!ctx->failed.exchange(true)) {
                    markOfflineError(ctx->courId, ctx->ownerUserId, err.empty() ? "下载失败" : err);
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
        if (!rawPInfo.valid) {
            cleanupAllTemps();
            markOfflineError(ctx->courId, ctx->ownerUserId, "主视频无效：" + (rawPInfo.error.empty() ? "无法读取视频轨道" : rawPInfo.error));
            return;
        }

        bool wantsTranscode = (ctx->quality == "720p" || ctx->quality == "540p" || ctx->quality == "480p");
        bool wantMuxAudio = ctx->needAudio && !ctx->audioPart.empty() && fileExists(ctx->audioPart) &&
                            !rawPInfo.hasAudio && hasAudioTrack(ctx->audioPart);
        bool expectAudio = rawPInfo.hasAudio || wantMuxAudio;

        updateOfflineStage(ctx->courId, ctx->ownerUserId, wantsTranscode ? "压缩转码中" : (wantMuxAudio ? "合成人声音轨" : "校验保存中"), 0.68);
        double span1 = ctx->needSecondary ? 0.16 : 0.28;
        bool pOk = transcodeVideo(
            ctx->primaryPart,
            wantMuxAudio ? ctx->audioPart : L"",
            ctx->primaryStaging,
            ctx->quality,
            [&](double r) {
                updateOfflineStage(ctx->courId, ctx->ownerUserId, wantsTranscode ? "压缩转码中" : "合成保存中", 0.68 + r * span1);
            },
            isStale
        );

        if (isStale()) {
            cleanupStaging();
            return;
        }
        if (!pOk) {
            cleanupAllTemps();
            markOfflineError(ctx->courId, ctx->ownerUserId, wantMuxAudio ? "人声音轨合成失败，已取消覆盖原有缓存" : (wantsTranscode ? "主视频压缩转码失败" : "主视频导出失败"));
            return;
        }

        VideoResolutionInfo pFinalInfo = validateVideoFile(ctx->primaryStaging);
        if (!pFinalInfo.valid) {
            cleanupAllTemps();
            markOfflineError(ctx->courId, ctx->ownerUserId, "主视频校验失败：" + (pFinalInfo.error.empty() ? "无有效视频轨道" : pFinalInfo.error));
            return;
        }
        if (expectAudio && !pFinalInfo.hasAudio) {
            cleanupAllTemps();
            markOfflineError(ctx->courId, ctx->ownerUserId, "合成后的视频缺少音轨，请重试");
            return;
        }

        // 2. Validate and process secondary stream if dual mode (BOTH must succeed!)
        VideoResolutionInfo sFinalInfo;
        if (ctx->needSecondary) {
            if (ctx->secondaryPart.empty() || !fileExists(ctx->secondaryPart)) {
                cleanupAllTemps();
                markOfflineError(ctx->courId, ctx->ownerUserId, "双屏副视频下载缺失，请重新下载");
                return;
            }
            VideoResolutionInfo rawSInfo = validateVideoFile(ctx->secondaryPart);
            if (!rawSInfo.valid) {
                cleanupAllTemps();
                markOfflineError(ctx->courId, ctx->ownerUserId, "双屏副视频无效：" + (rawSInfo.error.empty() ? "无法读取视频轨道" : rawSInfo.error));
                return;
            }
            updateOfflineStage(ctx->courId, ctx->ownerUserId, wantsTranscode ? "压缩教师画面" : "校验教师画面", 0.84);
            bool sOk = transcodeVideo(
                ctx->secondaryPart,
                L"",
                ctx->secondaryStaging,
                ctx->quality,
                [&](double r) {
                    updateOfflineStage(ctx->courId, ctx->ownerUserId, wantsTranscode ? "压缩教师画面" : "保存教师画面", 0.84 + r * 0.12);
                },
                isStale
            );
            if (isStale()) {
                cleanupStaging();
                return;
            }
            if (!sOk) {
                cleanupAllTemps();
                markOfflineError(ctx->courId, ctx->ownerUserId, "双屏副视频处理失败，已保留原有缓存");
                return;
            }
            sFinalInfo = validateVideoFile(ctx->secondaryStaging);
            if (!sFinalInfo.valid) {
                cleanupAllTemps();
                markOfflineError(ctx->courId, ctx->ownerUserId, "双屏副视频校验失败：" + (sFinalInfo.error.empty() ? "无有效视频轨道" : sFinalInfo.error));
                return;
            }
        }

        if (isStale()) {
            cleanupStaging();
            return;
        }

        // 3. Atomically replace final destination files ONLY after all validations succeed
        if (!moveFileReplaceSafe(ctx->primaryStaging, ctx->primaryDest)) {
            cleanupAllTemps();
            markOfflineError(ctx->courId, ctx->ownerUserId, "替换正式主视频文件失败");
            return;
        }
        int64_t secSize = 0;
        if (ctx->needSecondary) {
            if (!moveFileReplaceSafe(ctx->secondaryStaging, ctx->secondaryDest)) {
                cleanupAllTemps();
                markOfflineError(ctx->courId, ctx->ownerUserId, "替换正式副视频文件失败");
                return;
            }
            secSize = std::max<int64_t>(0, getFileSize(ctx->secondaryDest));
        }

        cleanupAllTemps();
        ctx->completed = true;

        int64_t priSize = std::max<int64_t>(0, getFileSize(ctx->primaryDest));
        int64_t totalSize = priSize + secSize;

        std::lock_guard<std::mutex> lk(ioMu_);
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
                saveOfflineIndexLocked(ctx->ownerUserId);
            }
        }
    }).detach();
}

} // namespace ft
