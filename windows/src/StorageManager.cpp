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
#include <chrono>
#include <condition_variable>
#include <thread>

using json = nlohmann::json;

namespace ft {

static double monotonicSec() {
    using namespace std::chrono;
    return duration<double>(steady_clock::now().time_since_epoch()).count();
}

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
    if (!primaryUrl.empty()) j["primaryUrl"] = primaryUrl;
    if (!secondaryUrl.empty()) j["secondaryUrl"] = secondaryUrl;
    if (!audioUrl.empty()) j["audioUrl"] = audioUrl;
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
    if (j.contains("primaryUrl") && j["primaryUrl"].is_string()) r.primaryUrl = j["primaryUrl"];
    if (j.contains("secondaryUrl") && j["secondaryUrl"].is_string()) r.secondaryUrl = j["secondaryUrl"];
    if (j.contains("audioUrl") && j["audioUrl"].is_string()) r.audioUrl = j["audioUrl"];
    return r;
}

StorageManager& StorageManager::shared() {
    static StorageManager instance;
    return instance;
}

StorageManager::StorageManager() {
    baseDir_ = getAppDataDir();
    prefsPath_ = joinPath(baseDir_, L"prefs.json");
    searchIndexDir_ = joinPath(baseDir_, L"search_index");
    notesDir_ = joinPath(baseDir_, L"notes");
    offlineRootDir_ = joinPath(baseDir_, L"offline");
    offlineDir_ = joinPath(offlineRootDir_, L"videos");
    offlineTmpDir_ = joinPath(offlineRootDir_, L"tmp");
    offlineIndexPath_ = joinPath(offlineRootDir_, L"index.json");

    ensureDir(searchIndexDir_);
    ensureDir(notesDir_);
    ensureDir(offlineRootDir_);
    ensureDir(offlineDir_);
    ensureDir(offlineTmpDir_);

    std::lock_guard<std::mutex> lk(ioMu_);
    loadOfflineIndexLocked();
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

// MARK: - Prefs
std::string StorageManager::readPrefs() {
    std::lock_guard<std::mutex> lk(ioMu_);
    std::string raw = readFileBytes(prefsPath_);
    return raw.empty() ? "{}" : raw;
}

bool StorageManager::writePrefs(const std::string& data) {
    try {
        auto parsed = json::parse(data);
        if (!parsed.is_object()) return false;
    } catch (...) {
        return false;
    }
    std::lock_guard<std::mutex> lk(ioMu_);
    return writeFileAtomic(prefsPath_, data);
}

// MARK: - Search Index
std::wstring StorageManager::searchIndexFileFor(const std::string& teclId) const {
    return joinPath(searchIndexDir_, utf8ToWide(sanitizeToken(teclId)) + L".json");
}

std::string StorageManager::readAllSearchIndices() {
    std::lock_guard<std::mutex> lk(ioMu_);
    json courses = json::object();
    for (const auto& file : listFilesInDir(searchIndexDir_, L"json")) {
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

bool StorageManager::writeSearchIndex(const std::string& teclId, const std::string& data) {
    std::string trimmed = trimAscii(teclId);
    if (trimmed.empty()) return false;
    json obj;
    try {
        obj = json::parse(data);
        if (!obj.is_object()) return false;
    } catch (...) {
        return false;
    }
    obj["teclId"] = trimmed;
    std::lock_guard<std::mutex> lk(ioMu_);
    ensureDir(searchIndexDir_);
    return writeFileAtomic(searchIndexFileFor(trimmed), obj.dump());
}

bool StorageManager::clearAllSearchIndices() {
    std::lock_guard<std::mutex> lk(ioMu_);
    bool ok = true;
    for (const auto& file : listFilesInDir(searchIndexDir_, L"json")) {
        if (!DeleteFileW(file.c_str())) ok = false;
    }
    return ok;
}

// MARK: - Notes
std::wstring StorageManager::notesFileFor(const std::string& courId) const {
    return joinPath(notesDir_, utf8ToWide(sanitizeToken(courId)) + L".json");
}

json StorageManager::listNotes(const std::string& courId) {
    std::lock_guard<std::mutex> lk(ioMu_);
    std::string raw = readFileBytes(notesFileFor(courId));
    if (raw.empty()) return json::array();
    try {
        json arr = json::parse(raw);
        return arr.is_array() ? arr : json::array();
    } catch (...) {
        return json::array();
    }
}

json StorageManager::listAllNotes() {
    std::lock_guard<std::mutex> lk(ioMu_);
    std::vector<json> all;
    for (const auto& file : listFilesInDir(notesDir_, L"json")) {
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

json StorageManager::createNote(const std::string& courId, const json& payload) {
    std::string noteId = generateNoteId();
    double timeSec = payload.value("timeSec", 0.0);
    std::string text = payload.value("text", "");

    std::string imageName;
    std::string imageUrl;
    if (payload.contains("imageDataUrl") && payload["imageDataUrl"].is_string()) {
        std::string dataUrl = payload["imageDataUrl"].get<std::string>();
        const std::string prefix = "data:image/png;base64,";
        if (dataUrl.rfind(prefix, 0) == 0) {
            std::vector<uint8_t> png = base64Decode(dataUrl.substr(prefix.size()));
            if (!png.empty()) {
                imageName = sanitizeToken(courId) + "_" + noteId + ".png";
                writeFileAtomic(joinPath(notesDir_, utf8ToWide(imageName)), png.data(), png.size());
                imageUrl = "/local/note-image/" + imageName;
            }
        }
    }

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
    std::wstring file = notesFileFor(courId);
    json existing = json::array();
    std::string raw = readFileBytes(file);
    if (!raw.empty()) {
        try {
            json parsed = json::parse(raw);
            if (parsed.is_array()) existing = std::move(parsed);
        } catch (...) {}
    }
    existing.insert(existing.begin(), note);
    writeFileAtomic(file, existing.dump());
    return note;
}

json StorageManager::updateNote(const std::string& courId, const std::string& noteId, const std::string& text) {
    std::lock_guard<std::mutex> lk(ioMu_);
    std::wstring file = notesFileFor(courId);
    std::string raw = readFileBytes(file);
    if (raw.empty()) return nullptr;
    try {
        json arr = json::parse(raw);
        if (!arr.is_array()) return nullptr;
        for (auto& item : arr) {
            if (item.is_object() && item.value("id", "") == noteId) {
                item["text"] = text;
                item["updatedAt"] = static_cast<double>(nowUnixMillis());
                json updated = item;
                writeFileAtomic(file, arr.dump());
                return updated;
            }
        }
    } catch (...) {}
    return nullptr;
}

void StorageManager::deleteNote(const std::string& courId, const std::string& noteId) {
    std::lock_guard<std::mutex> lk(ioMu_);
    std::wstring file = notesFileFor(courId);
    std::string raw = readFileBytes(file);
    if (raw.empty()) return;
    try {
        json arr = json::parse(raw);
        if (!arr.is_array()) return;
        json kept = json::array();
        for (auto& item : arr) {
            if (item.is_object() && item.value("id", "") == noteId) {
                if (item.contains("imageName") && item["imageName"].is_string()) {
                    std::wstring safe = baseName(utf8ToWide(item["imageName"].get<std::string>()));
                    DeleteFileW(joinPath(notesDir_, safe).c_str());
                }
            } else {
                kept.push_back(std::move(item));
            }
        }
        writeFileAtomic(file, kept.dump());
    } catch (...) {}
}

std::wstring StorageManager::noteImagePath(const std::string& fileName) {
    std::wstring safe = baseName(utf8ToWide(fileName));
    if (safe.empty() || fileExtensionLower(safe) != L"png") return {};
    std::wstring full = joinPath(notesDir_, safe);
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

bool StorageManager::saveMarkdownBundleWithDialog(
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

    if (validImages.empty()) {
        std::wstring filter = makeFilter(L"Markdown 笔记 (*.md)\0*.md\0所有文件 (*.*)\0*.*\0");
        std::wstring dest = showSaveDialog(utf8ToWide(defaultName), L"导出 Markdown 笔记", filter);
        if (dest.empty()) return false;
        bool ok = writeFileAtomic(dest, content);
        if (ok) revealInExplorer(dest);
        return ok;
    }

    std::wstring base = utf8ToWide(defaultName);
    if (fileExtensionLower(base) == L"md" && base.size() > 3) base.resize(base.size() - 3);
    std::wstring folderName = sanitizeWindowsFilename(base, L"补天笔记导出");
    std::wstring parentDir = showPickFolderDialog(L"选择保存目录（将创建同名笔记文件夹，含 笔记.md 和 images/）");
    if (parentDir.empty()) return false;

    std::wstring targetDir = joinPath(parentDir, folderName);
    std::wstring imagesDir = joinPath(targetDir, L"images");
    if (!ensureDir(imagesDir)) return false;

    std::wstring mdPath = joinPath(targetDir, L"笔记.md");
    if (!writeFileAtomic(mdPath, content)) return false;
    for (const auto& item : validImages) {
        CopyFileW(item.second.c_str(), joinPath(imagesDir, item.first).c_str(), FALSE);
    }
    revealInExplorer(mdPath);
    return true;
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
    ensureDir(offlineDir_);
    if (!fileName.empty()) {
        std::wstring p = offlineVideoPath(fileName);
        if (!p.empty()) {
            revealInExplorer(p);
            return true;
        }
    }
    auto fn = [dir = offlineDir_]() {
        ShellExecuteW(nullptr, L"explore", dir.c_str(), nullptr, nullptr, SW_SHOWDEFAULT);
    };
    if (dispatchUi_) dispatchUi_(fn);
    else fn();
    return true;
}

// MARK: - Offline Video Downloads
void StorageManager::loadOfflineIndexLocked() {
    std::string raw = readFileBytes(offlineIndexPath_);
    if (raw.empty()) return;
    try {
        json arr = json::parse(raw);
        if (!arr.is_array()) return;
        offlineRecords_.clear();
        for (const auto& item : arr) {
            if (!item.is_object()) continue;
            OfflineRecord rec = OfflineRecord::fromJson(item);
            if (rec.courId.empty()) continue;
            // App restarted while downloading => mark paused so user can resume cleanly
            if (rec.status == "downloading") {
                rec.status = "paused";
                rec.stage = "已暂停";
                rec.speedBytesPerSec = 0.0;
            }
            offlineRecords_[rec.courId] = std::move(rec);
        }
    } catch (...) {}
}

void StorageManager::saveOfflineIndexLocked() const {
    std::vector<OfflineRecord> list;
    list.reserve(offlineRecords_.size());
    for (const auto& kv : offlineRecords_) list.push_back(kv.second);
    std::sort(list.begin(), list.end(), [](const OfflineRecord& a, const OfflineRecord& b) {
        return a.createdAt > b.createdAt;
    });
    json arr = json::array();
    for (const auto& r : list) arr.push_back(r.toJson());
    writeFileAtomic(offlineIndexPath_, arr.dump());
}

std::vector<OfflineRecord> StorageManager::listOffline() {
    std::lock_guard<std::mutex> lk(ioMu_);
    std::vector<OfflineRecord> list;
    list.reserve(offlineRecords_.size());
    for (const auto& kv : offlineRecords_) list.push_back(kv.second);
    std::sort(list.begin(), list.end(), [](const OfflineRecord& a, const OfflineRecord& b) {
        return a.createdAt > b.createdAt;
    });
    return list;
}

std::wstring StorageManager::offlineVideoPath(const std::string& fileName) {
    std::wstring safe = baseName(utf8ToWide(fileName));
    if (safe.empty() || fileExtensionLower(safe) != L"mp4") return {};
    std::wstring full = joinPath(offlineDir_, safe);
    if (fileExists(full)) return full;
    std::wstring legacy = joinPath(offlineRootDir_, safe);
    return fileExists(legacy) ? legacy : L"";
}

bool StorageManager::startOfflineDownload(const json& payload, OfflineRecord& outRecord) {
    std::string courId = payload.value("courId", "");
    std::string primaryUrl = payload.value("primaryUrl", payload.value("rawUrl", ""));
    if (courId.empty() || !isAllowedNuaaURL(primaryUrl)) return false;

    std::string viewMode = payload.value("viewMode", "ppt");
    std::string quality = payload.value("quality", "original");
    std::string viewLabel = (viewMode == "dual") ? "双屏" : ((viewMode == "teacher") ? "仅教师/黑板" : "仅 PPT");
    std::string qualityLabel = (quality == "original") ? "原画" : ((quality == "540p") ? "540P" : ((quality == "480p") ? "480P" : "720P"));

    std::string baseTok = sanitizeToken(courId);
    std::string suffix = (viewMode == "dual") ? "dual_ppt" : ((viewMode == "teacher") ? "teacher" : "ppt");
    std::string fileName = baseTok + "_" + suffix + "_" + quality + ".mp4";
    std::wstring primaryDest = joinPath(offlineDir_, utf8ToWide(fileName));

    std::string secondaryUrl;
    std::string secondaryFileName;
    std::string secondaryLocalUrl;
    std::wstring secondaryDest;
    if (viewMode == "dual" && payload.contains("secondaryUrl") && payload["secondaryUrl"].is_string()) {
        std::string s = payload["secondaryUrl"].get<std::string>();
        if (isAllowedNuaaURL(s)) {
            secondaryUrl = s;
            secondaryFileName = baseTok + "_dual_teacher_" + quality + ".mp4";
            secondaryLocalUrl = "/local/offline-video/" + secondaryFileName;
            secondaryDest = joinPath(offlineDir_, utf8ToWide(secondaryFileName));
        }
    }

    std::string audioUrl;
    if (viewMode == "ppt" && payload.contains("teacherAudioUrl") && payload["teacherAudioUrl"].is_string()) {
        std::string a = payload["teacherAudioUrl"].get<std::string>();
        if (a != primaryUrl && isAllowedNuaaURL(a)) {
            audioUrl = a;
        }
    }

    OfflineRecord rec;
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
    rec.primaryUrl = primaryUrl;
    rec.secondaryUrl = secondaryUrl;
    rec.audioUrl = audioUrl;

    auto ctx = std::make_shared<JobContext>();
    ctx->courId = courId;
    ctx->viewMode = viewMode;
    ctx->quality = quality;
    ctx->primaryUrl = primaryUrl;
    ctx->secondaryUrl = secondaryUrl;
    ctx->audioUrl = audioUrl;
    ctx->primaryDest = primaryDest;
    ctx->secondaryDest = secondaryDest;
    ctx->primaryPart = joinPath(offlineTmpDir_, utf8ToWide(baseTok + "_primary.part"));
    DeleteFileW(ctx->primaryPart.c_str());
    if (!secondaryUrl.empty()) {
        ctx->needSecondary = true;
        ctx->secondaryPart = joinPath(offlineTmpDir_, utf8ToWide(baseTok + "_secondary.part"));
        DeleteFileW(ctx->secondaryPart.c_str());
    }
    if (!audioUrl.empty()) {
        ctx->needAudio = true;
        ctx->audioPart = joinPath(offlineTmpDir_, utf8ToWide(baseTok + "_audio.part"));
        DeleteFileW(ctx->audioPart.c_str());
    }
    ctx->lastSampleSec = monotonicSec();

    {
        std::lock_guard<std::mutex> lk(ioMu_);
        if (auto it = activeJobs_.find(courId); it != activeJobs_.end()) {
            it->second->cancelled = true;
            it->second->paused = true;
        }
        offlineRecords_[courId] = rec;
        activeJobs_[courId] = ctx;
        saveOfflineIndexLocked();
    }

    outRecord = rec;
    launchJobWorker(ctx);
    return true;
}

bool StorageManager::pauseOffline(const std::string& courId, OfflineRecord& outRecord) {
    std::lock_guard<std::mutex> lk(ioMu_);
    auto it = offlineRecords_.find(courId);
    if (it == offlineRecords_.end() || it->second.status != "downloading") return false;
    if (auto jit = activeJobs_.find(courId); jit != activeJobs_.end()) {
        jit->second->paused = true;
    }
    it->second.status = "paused";
    it->second.stage = "已暂停";
    it->second.speedBytesPerSec = 0.0;
    outRecord = it->second;
    saveOfflineIndexLocked();
    return true;
}

bool StorageManager::resumeOffline(const std::string& courId, OfflineRecord& outRecord) {
    std::shared_ptr<JobContext> ctx;
    {
        std::lock_guard<std::mutex> lk(ioMu_);
        auto it = offlineRecords_.find(courId);
        if (it == offlineRecords_.end() || it->second.status != "paused") return false;
        auto jit = activeJobs_.find(courId);
        if (jit != activeJobs_.end()) {
            ctx = jit->second;
        } else {
            // Reconstruct JobContext after app restart using persisted source URLs & .part files
            const OfflineRecord& rec = it->second;
            if (rec.primaryUrl.empty() || !isAllowedNuaaURL(rec.primaryUrl)) return false;
            std::string baseTok = sanitizeToken(courId);
            ctx = std::make_shared<JobContext>();
            ctx->courId = courId;
            ctx->viewMode = rec.viewMode.empty() ? "ppt" : rec.viewMode;
            ctx->quality = rec.quality.empty() ? "original" : rec.quality;
            ctx->primaryUrl = rec.primaryUrl;
            ctx->secondaryUrl = rec.secondaryUrl;
            ctx->audioUrl = rec.audioUrl;
            ctx->primaryDest = joinPath(offlineDir_, baseName(utf8ToWide(rec.fileName)));
            ctx->primaryPart = joinPath(offlineTmpDir_, utf8ToWide(baseTok + "_primary.part"));
            if (!rec.secondaryUrl.empty() && !rec.secondaryFileName.empty()) {
                ctx->needSecondary = true;
                ctx->secondaryDest = joinPath(offlineDir_, baseName(utf8ToWide(rec.secondaryFileName)));
                ctx->secondaryPart = joinPath(offlineTmpDir_, utf8ToWide(baseTok + "_secondary.part"));
            }
            if (!rec.audioUrl.empty()) {
                ctx->needAudio = true;
                ctx->audioPart = joinPath(offlineTmpDir_, utf8ToWide(baseTok + "_audio.part"));
            }
            activeJobs_[courId] = ctx;
        }
        ctx->paused = false;
        ctx->cancelled = false;
        ctx->failed = false;
        {
            std::lock_guard<std::mutex> clk(ctx->mu);
            ctx->lastSampleSec = monotonicSec();
            ctx->lastSampleBytes = ctx->totalReceivedLocked();
            ctx->smoothedSpeed = 0.0;
        }
        it->second.status = "downloading";
        it->second.stage = "下载中";
        it->second.speedBytesPerSec = 0.0;
        outRecord = it->second;
        saveOfflineIndexLocked();
    }
    launchJobWorker(ctx);
    return true;
}

void StorageManager::deleteOffline(const std::string& courId) {
    std::shared_ptr<JobContext> job;
    OfflineRecord rec;
    bool hadRec = false;
    {
        std::lock_guard<std::mutex> lk(ioMu_);
        if (auto jit = activeJobs_.find(courId); jit != activeJobs_.end()) {
            job = jit->second;
            job->cancelled = true;
            job->paused = true;
            activeJobs_.erase(jit);
        }
        if (auto it = offlineRecords_.find(courId); it != offlineRecords_.end()) {
            rec = it->second;
            hadRec = true;
            offlineRecords_.erase(it);
            saveOfflineIndexLocked();
        }
    }
    if (job) {
        DeleteFileW(job->primaryPart.c_str());
        if (!job->secondaryPart.empty()) DeleteFileW(job->secondaryPart.c_str());
        if (!job->audioPart.empty()) DeleteFileW(job->audioPart.c_str());
    }
    if (hadRec) {
        if (!rec.fileName.empty()) {
            DeleteFileW(joinPath(offlineDir_, baseName(utf8ToWide(rec.fileName))).c_str());
        }
        if (!rec.secondaryFileName.empty()) {
            DeleteFileW(joinPath(offlineDir_, baseName(utf8ToWide(rec.secondaryFileName))).c_str());
        }
    }
}

void StorageManager::updateOfflineStage(const std::string& courId, const std::string& stage, double progress) {
    std::lock_guard<std::mutex> lk(ioMu_);
    auto it = offlineRecords_.find(courId);
    if (it == offlineRecords_.end()) return;
    it->second.stage = stage;
    it->second.speedBytesPerSec = 0.0;
    it->second.progress = std::max(it->second.progress, std::min(0.99, progress));
}

void StorageManager::markOfflineError(const std::string& courId, const std::string& message) {
    std::lock_guard<std::mutex> lk(ioMu_);
    activeJobs_.erase(courId);
    auto it = offlineRecords_.find(courId);
    if (it == offlineRecords_.end()) return;
    it->second.status = "error";
    it->second.stage = "失败";
    it->second.error = message;
    it->second.speedBytesPerSec = 0.0;
    saveOfflineIndexLocked();
}

bool StorageManager::downloadFileWithRange(
    const std::shared_ptr<JobContext>& ctx,
    const std::string& role,
    const std::string& urlStr,
    const std::wstring& partPath,
    std::string& outError
) {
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
        hSession = WinHttpOpen(browserUserAgent(), accessType, WINHTTP_NO_PROXY_NAME, WINHTTP_NO_PROXY_BYPASS, 0);
        if (!hSession) {
            lastNetErr = GetLastError();
            continue;
        }
        WinHttpSetTimeouts(hSession, 30000, 30000, 30000, 60000);

        hConnect = WinHttpConnect(hSession, utf8ToWide(parsed.host).c_str(), parsed.port, 0);
        if (!hConnect) {
            lastNetErr = GetLastError();
            WinHttpCloseHandle(hSession);
            hSession = nullptr;
            continue;
        }

        DWORD flags = parsed.isHttps ? WINHTTP_FLAG_SECURE : 0;
        hReq = WinHttpOpenRequest(hConnect, L"GET", utf8ToWide(parsed.pathAndQuery).c_str(), nullptr, WINHTTP_NO_REFERER, WINHTTP_DEFAULT_ACCEPT_TYPES, flags);
        if (!hReq) {
            lastNetErr = GetLastError();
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
        lastNetErr = GetLastError();
        WinHttpCloseHandle(hReq);
        WinHttpCloseHandle(hConnect);
        WinHttpCloseHandle(hSession);
        hReq = nullptr;
        hConnect = nullptr;
        hSession = nullptr;
    }

    if (!connected) {
        outError = "网络请求失败 (" + std::to_string(lastNetErr) + ")";
        return false;
    }

    DWORD status = 0, statusLen = sizeof(status);
    WinHttpQueryHeaders(hReq, WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER, WINHTTP_HEADER_NAME_BY_INDEX, &status, &statusLen, WINHTTP_NO_HEADER_INDEX);
    if (status == 416) {
        // Already completely downloaded
        WinHttpCloseHandle(hReq);
        WinHttpCloseHandle(hConnect);
        WinHttpCloseHandle(hSession);
        return true;
    }
    if (status != 200 && status != 206) {
        outError = "服务器返回 HTTP " + std::to_string(status);
        WinHttpCloseHandle(hReq);
        WinHttpCloseHandle(hConnect);
        WinHttpCloseHandle(hSession);
        return false;
    }

    bool append = (status == 206 && existingBytes > 0);
    int64_t startOffset = append ? existingBytes : 0;
    int64_t contentLen = 0;
    {
        wchar_t clBuf[64]{};
        DWORD clLen = sizeof(clBuf);
        if (WinHttpQueryHeaders(hReq, WINHTTP_QUERY_CONTENT_LENGTH, WINHTTP_HEADER_NAME_BY_INDEX, clBuf, &clLen, WINHTTP_NO_HEADER_INDEX)) {
            contentLen = _wtoi64(clBuf);
        }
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
        WinHttpCloseHandle(hReq);
        WinHttpCloseHandle(hConnect);
        WinHttpCloseHandle(hSession);
        return false;
    }
    if (append) {
        SetFilePointerEx(hFile, LARGE_INTEGER{}, nullptr, FILE_END);
    }

    auto recordBytes = [&](int64_t received) {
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
        if (auto it = offlineRecords_.find(ctx->courId); it != offlineRecords_.end() && it->second.status == "downloading") {
            it->second.receivedBytes = sumRecv;
            it->second.totalBytes = sumExp;
            it->second.speedBytesPerSec = speed;
            it->second.stage = "下载中";
            double scaled = (ctx->quality == "original") ? (ratio * 0.92) : (ratio * 0.65);
            it->second.progress = std::max(it->second.progress, std::min(0.99, scaled));
        }
    };

    recordBytes(startOffset);

    std::vector<uint8_t> buf(64 * 1024);
    int64_t received = startOffset;
    bool ok = true;
    while (!ctx->paused && !ctx->cancelled && !ctx->failed) {
        DWORD read = 0;
        if (!WinHttpReadData(hReq, buf.data(), static_cast<DWORD>(buf.size()), &read)) {
            outError = "读取视频流中断";
            ok = false;
            break;
        }
        if (read == 0) break;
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

    if (ctx->paused || ctx->cancelled) return false;
    return ok;
}

void StorageManager::launchJobWorker(const std::shared_ptr<JobContext>& ctx) {
    std::thread([this, ctx]() {
        // Serialize workers per job so rapid Pause -> Resume waits for old .part handles to close
        std::unique_lock<std::mutex> workerLock(ctx->workerMu);
        if (ctx->paused || ctx->cancelled || ctx->failed) return;

        auto runRole = [&](const std::string& role, const std::string& url, const std::wstring& partPath, bool& doneFlag) {
            if (doneFlag || ctx->paused || ctx->cancelled || ctx->failed) return;
            std::string err;
            if (downloadFileWithRange(ctx, role, url, partPath, err)) {
                std::lock_guard<std::mutex> clk(ctx->mu);
                doneFlag = true;
            } else if (!ctx->paused && !ctx->cancelled) {
                if (!ctx->failed.exchange(true)) {
                    markOfflineError(ctx->courId, err.empty() ? "下载失败" : err);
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

        if (ctx->paused || ctx->cancelled || ctx->failed) return;

        bool wantsTranscode = (ctx->quality == "720p" || ctx->quality == "540p" || ctx->quality == "480p");
        updateOfflineStage(ctx->courId, wantsTranscode ? "压缩转码中" : (ctx->needAudio ? "合成人声音轨" : "封装保存中"), 0.68);

        double span1 = ctx->needSecondary ? 0.16 : 0.30;
        bool pOk = transcodeVideo(
            ctx->primaryPart,
            ctx->needAudio ? ctx->audioPart : L"",
            ctx->primaryDest,
            ctx->quality,
            [&](double r) {
                updateOfflineStage(ctx->courId, wantsTranscode ? "压缩转码中" : "封装保存中", 0.68 + r * span1);
            }
        );

        DeleteFileW(ctx->primaryPart.c_str());
        if (!ctx->audioPart.empty()) DeleteFileW(ctx->audioPart.c_str());

        if (!pOk) {
            if (!ctx->secondaryPart.empty()) DeleteFileW(ctx->secondaryPart.c_str());
            markOfflineError(ctx->courId, "视频导出失败");
            return;
        }

        int64_t secSize = 0;
        if (ctx->needSecondary && !ctx->secondaryPart.empty() && !ctx->secondaryDest.empty()) {
            updateOfflineStage(ctx->courId, wantsTranscode ? "压缩教师画面" : "保存教师画面", 0.84);
            bool sOk = transcodeVideo(
                ctx->secondaryPart,
                L"",
                ctx->secondaryDest,
                ctx->quality,
                [&](double r) {
                    updateOfflineStage(ctx->courId, wantsTranscode ? "压缩教师画面" : "保存教师画面", 0.84 + r * 0.14);
                }
            );
            DeleteFileW(ctx->secondaryPart.c_str());
            if (sOk) {
                int64_t sz = getFileSize(ctx->secondaryDest);
                if (sz > 0) secSize = sz;
            }
        }

        int64_t priSize = std::max<int64_t>(0, getFileSize(ctx->primaryDest));
        int64_t totalSize = priSize + secSize;
        VideoResolutionInfo resInfo = inspectVideoResolution(ctx->primaryDest);

        std::lock_guard<std::mutex> lk(ioMu_);
        activeJobs_.erase(ctx->courId);
        if (auto it = offlineRecords_.find(ctx->courId); it != offlineRecords_.end()) {
            it->second.status = "done";
            it->second.stage = "已完成";
            it->second.speedBytesPerSec = 0.0;
            it->second.progress = 1.0;
            it->second.receivedBytes = totalSize;
            it->second.totalBytes = totalSize;
            if (resInfo.valid) {
                it->second.actualResolution = resInfo.resolution;
                it->second.qualityLabel = resInfo.label;
            }
            saveOfflineIndexLocked();
        }
    }).detach();
}

} // namespace ft
