#pragma once

#include <windows.h>
#include <atomic>
#include <cstdint>
#include <functional>
#include <map>
#include <memory>
#include <mutex>
#include <string>
#include <utility>
#include <vector>
#include <nlohmann/json.hpp>

namespace ft {

struct OfflineRecord {
    std::string courId;
    std::string teclId;
    std::string courseName;
    std::string lectureTitle;
    std::string teacherName;
    std::string fileName;
    std::string localUrl;
    std::string secondaryFileName;
    std::string secondaryLocalUrl;
    std::string viewMode;
    std::string viewLabel;
    std::string quality;
    std::string qualityLabel;
    std::string actualResolution;
    double speedBytesPerSec = 0.0;
    std::string stage;
    double progress = 0.0;
    std::string status; // "downloading" | "paused" | "done" | "error"
    int64_t totalBytes = 0;
    int64_t receivedBytes = 0;
    std::string error;
    double createdAt = 0.0;
    // Extended metadata for offline playback & camera/audio selection (P1-03 / P1-04)
    std::string courBeginTime;
    double durationSec = 0.0;
    bool hasDurationSec = false;
    std::string primaryRole;
    std::string secondaryRole;
    bool primaryHasAudio = false;
    bool hasPrimaryHasAudio = false;
    bool secondaryHasAudio = false;
    bool hasSecondaryHasAudio = false;
    // Persisted for resuming paused/interrupted downloads across app restarts
    std::string primaryUrl;
    std::string secondaryUrl;
    std::string audioUrl;
    bool primaryDone = false;
    bool secondaryDone = false;
    bool audioDone = false;

    nlohmann::json toJson() const;
    static OfflineRecord fromJson(const nlohmann::json& j);
};

struct StorageApiResult {
    bool ok = false;
    int statusCode = 500;
    std::string errorCode;
    std::string errorMessage;
    nlohmann::json body = nlohmann::json::object();
};

class StorageManager {
public:
    static StorageManager& shared();

    void setUiHooks(
        HWND ownerHwnd,
        std::function<void(std::function<void()>)> dispatchUi,
        std::function<bool(const std::wstring& html, const std::wstring& destPdf)> printHtmlToPdf
    );

    // Account context & legacy migration (P1-01)
    nlohmann::json getAccountState();
    nlohmann::json setActiveAccount(
        const std::string& userId,
        const std::string& userName,
        const std::string& orgaName,
        bool persistLastActive,
        bool clearLastActive
    );
    StorageApiResult claimLegacyData();
    bool dismissLegacyData();

    // Prefs & user data
    std::string readPrefs();
    StorageApiResult writePrefs(const std::string& data);
    StorageApiResult readUserData();
    StorageApiResult writeUserData(const std::string& data);

    // Search Index
    std::string readAllSearchIndices();
    StorageApiResult writeSearchIndex(const std::string& teclId, const std::string& data);
    StorageApiResult clearAllSearchIndices();

    // Notes (P1-02 strict error handling)
    StorageApiResult listNotes(const std::string& courId);
    nlohmann::json listAllNotes();
    StorageApiResult createNote(const std::string& courId, const nlohmann::json& payload);
    StorageApiResult updateNote(const std::string& courId, const std::string& noteId, const std::string& text);
    StorageApiResult deleteNote(const std::string& courId, const std::string& noteId);
    std::wstring noteImagePath(const std::string& fileName);

    // Exports & Dialogs
    bool saveTextFileWithDialog(const std::string& defaultName, const std::string& content, const std::string& title);
    int saveTextFilesToFolderWithDialog(
        const std::string& folderName,
        const std::vector<std::pair<std::string, std::string>>& files,
        const std::string& title
    );
    nlohmann::json saveMarkdownBundleWithDialog(
        const std::string& defaultName,
        const std::string& content,
        const std::vector<std::string>& imageNames
    );
    bool exportNotesHTMLWithDialog(
        const std::string& defaultName,
        const std::string& courseName,
        const std::string& lectureTitle,
        const std::string& teacherName,
        const nlohmann::json& notes
    );
    bool exportNotesPDFWithDialog(
        const std::string& defaultName,
        const std::string& courseName,
        const std::string& lectureTitle,
        const std::string& teacherName,
        const nlohmann::json& notes
    );
    bool downloadAndSavePDF(const std::string& urlString, const std::string& defaultName);
    bool openOfflineFolder(const std::string& fileName);

    // Offline Video Downloads
    std::vector<OfflineRecord> listOffline();
    StorageApiResult startOfflineDownload(const nlohmann::json& payload);
    StorageApiResult pauseOffline(const std::string& courId);
    StorageApiResult resumeOffline(const std::string& courId);
    StorageApiResult retryOffline(const std::string& courId);
    StorageApiResult deleteOffline(const std::string& courId);
    std::wstring offlineVideoPath(const std::string& fileName);

private:
    StorageManager();

    struct JobContext {
        std::string courId;
        std::string ownerUserId;
        std::string viewMode;
        std::string quality;
        std::string primaryUrl;
        std::string secondaryUrl;
        std::string audioUrl;
        std::string primaryRole;
        std::string secondaryRole;
        std::wstring primaryPart;
        std::wstring secondaryPart;
        std::wstring audioPart;
        std::wstring primaryStaging;
        std::wstring secondaryStaging;
        std::wstring primaryDest;
        std::wstring secondaryDest;
        bool needSecondary = false;
        bool needAudio = false;

        // Strict concurrency control for rapid Pause -> Resume / Delete (P2-02)
        std::atomic<uint64_t> desiredRunId{0};
        std::atomic<bool> completed{false};
        std::atomic<bool> deleted{false};
        std::atomic<bool> failed{false};
        std::mutex workerMu; // serializes workers & final file cleanup per job
        std::mutex mu;
        bool primaryDone = false;
        bool secondaryDone = false;
        bool audioDone = false;
        int64_t primaryBytes = 0;
        int64_t secondaryBytes = 0;
        int64_t audioBytes = 0;
        int64_t primaryTotal = 0;
        int64_t secondaryTotal = 0;
        int64_t audioTotal = 0;
        double lastSampleSec = 0.0;
        int64_t lastSampleBytes = 0;
        double smoothedSpeed = 0.0;

        int64_t totalReceivedLocked() const { return primaryBytes + secondaryBytes + audioBytes; }
        int64_t totalExpectedLocked() const { return primaryTotal + secondaryTotal + audioTotal; }
        double averageRatioLocked() const {
            double count = 1.0 + (needSecondary ? 1.0 : 0.0) + (needAudio ? 1.0 : 0.0);
            double sum = primaryDone ? 1.0 : (primaryTotal > 0 ? std::min(1.0, double(primaryBytes) / double(primaryTotal)) : 0.0);
            if (needSecondary) {
                sum += secondaryDone ? 1.0 : (secondaryTotal > 0 ? std::min(1.0, double(secondaryBytes) / double(secondaryTotal)) : 0.0);
            }
            if (needAudio) {
                sum += audioDone ? 1.0 : (audioTotal > 0 ? std::min(1.0, double(audioBytes) / double(audioTotal)) : 0.0);
            }
            return std::min(1.0, std::max(0.0, sum / count));
        }
    };

    std::wstring userDirFor(const std::string& userId) const;
    std::wstring userPrefsPathFor(const std::string& userId) const;
    std::wstring notesDirFor(const std::string& userId) const;
    std::wstring notesFileFor(const std::string& courId, const std::string& userId) const;
    std::wstring searchIndexDirFor(const std::string& userId) const;
    std::wstring searchIndexFileFor(const std::string& teclId, const std::string& userId) const;
    std::wstring offlineRootDirFor(const std::string& userId) const;
    std::wstring offlineVideosDirFor(const std::string& userId) const;
    std::wstring offlineTmpDirFor(const std::string& userId) const;
    std::wstring offlineIndexPathFor(const std::string& userId) const;
    void ensureUserDirs(const std::string& userId) const;

    nlohmann::json readSharedPrefsDictLocked() const;
    bool writeSharedPrefsDictLocked(const nlohmann::json& obj) const;
    nlohmann::json legacyDataSummaryLocked() const;
    std::string backupCorruptNotesFileLocked(const std::wstring& path) const;

    void loadOfflineIndexLocked(const std::string& userId);
    void saveOfflineIndexLocked(const std::string& userId) const;
    void launchJobWorker(const std::shared_ptr<JobContext>& ctx, uint64_t runId);
    bool downloadFileWithRange(
        const std::shared_ptr<JobContext>& ctx,
        uint64_t runId,
        const std::string& role,
        const std::string& urlStr,
        const std::wstring& partPath,
        std::string& outError
    );
    void updateOfflineStage(const std::string& courId, const std::string& ownerUserId, const std::string& stage, double progress);
    void markOfflineError(const std::string& courId, const std::string& ownerUserId, const std::string& message);

    bool runOnUiSync(std::function<void()> fn);
    std::wstring showSaveDialog(const std::wstring& defaultName, const std::wstring& title, const std::wstring& filter);
    std::wstring showPickFolderDialog(const std::wstring& title);
    void revealInExplorer(const std::wstring& path);
    std::string buildNotesHtmlDocument(
        const std::string& courseName,
        const std::string& lectureTitle,
        const std::string& teacherName,
        const nlohmann::json& notes
    );

    std::wstring baseDir_;
    std::wstring prefsPath_;
    std::wstring usersDir_;
    std::wstring legacyMigrationPath_;

    HWND ownerHwnd_ = nullptr;
    std::function<void(std::function<void()>)> dispatchUi_;
    std::function<bool(const std::wstring& html, const std::wstring& destPdf)> printHtmlToPdf_;

    std::mutex ioMu_;
    std::string activeUserId_;
    std::map<std::string, OfflineRecord> offlineRecords_;
    std::map<std::string, std::shared_ptr<JobContext>> activeJobs_;
};

} // namespace ft
