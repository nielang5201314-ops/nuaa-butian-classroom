#pragma once

#include <windows.h>
#include <atomic>
#include <functional>
#include <memory>
#include <mutex>
#include <optional>
#include <queue>
#include <string>
#include "WebView2.h"
#include "LocalServer.h"
#include "LoginWindow.h"
#include "UpdateManager.h"

namespace ft {

class MainWindow {
public:
    explicit MainWindow(std::wstring startQuery);
    ~MainWindow();

    bool createAndShow();
    static int runMessageLoop();
    static const wchar_t* className();

private:
    static LRESULT CALLBACK wndProc(HWND hwnd, UINT msg, WPARAM wp, LPARAM lp);
    LRESULT handleMessage(UINT msg, WPARAM wp, LPARAM lp);

    void applyThemeMode(const std::string& mode);
    void dispatchUi(std::function<void()> fn);
    void drainUiTasks();
    void initWebView();
    void resizeWebView();
    void scheduleResizeWebView();
    void applyWebViewBackgroundColor();
    void notifyWindowState();
    void handleWebMessage(const std::string& jsonMsg);
    void openLoginWindow();
    void logoutSession();
    void copyToClipboard(const std::string& text);
    void toggleFullscreen();
    bool printHtmlToPdfSync(const std::wstring& html, const std::wstring& destPdf);
    void execScript(const std::wstring& js);
    void checkForUpdates(bool manual, bool fromWebUI = false);
    void startUpdateDownloadFromWebUI();
    void sendUpdateStateEvent(
        const std::string& status,
        const std::string& latestVersion = "",
        const std::string& releaseNotes = "",
        const std::string& message = ""
    );
    void offerUpdate(const UpdateInfo& info);

    std::wstring startQuery_;
    HWND hwnd_ = nullptr;
    LocalServer server_;
    uint16_t serverPort_ = 0;

    std::string themeMode_ = "system";
    bool darkMode_ = true;
    bool isFullscreen_ = false;
    bool inSizeMove_ = false;
    ULONGLONG lastResizeTick_ = 0;
    RECT lastWebBounds_{0, 0, 0, 0};
    WINDOWPLACEMENT savedPlacement_{};

    ICoreWebView2Environment* env_ = nullptr;
    ICoreWebView2Controller* controller_ = nullptr;
    ICoreWebView2* webView_ = nullptr;

    // Hidden WebView2 used solely for PrintToPdf
    HWND pdfHostHwnd_ = nullptr;
    ICoreWebView2Controller* pdfController_ = nullptr;
    ICoreWebView2* pdfWebView_ = nullptr;

    std::unique_ptr<LoginWindow> loginWin_;
    std::shared_ptr<std::atomic<bool>> alive_ = std::make_shared<std::atomic<bool>>(true);

    bool updateCheckInFlight_ = false;
    bool updateDownloadInFlight_ = false;
    std::optional<UpdateInfo> latestUpdateInfo_;
    std::mutex taskMu_;
    std::queue<std::function<void()>> uiTasks_;
};

} // namespace ft
