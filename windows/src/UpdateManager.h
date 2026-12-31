#pragma once

#include <functional>
#include <string>

#include <windows.h>

namespace ft {

struct UpdateInfo {
    std::string version;
    std::string releaseNotes;
    std::string installerUrl;
    std::string sha256;
    std::wstring fileName;
};

struct UpdateCheckResult {
    bool ok = false;
    bool available = false;
    std::string error;
    UpdateInfo info;
};

class UpdateManager {
public:
    using CheckCallback = std::function<void(UpdateCheckResult)>;
    using DownloadCallback = std::function<void(bool, std::wstring, std::string)>;

    static void checkAsync(const std::string& currentVersion, CheckCallback callback);
    static void downloadAsync(const UpdateInfo& info, DownloadCallback callback);
};

} // namespace ft
