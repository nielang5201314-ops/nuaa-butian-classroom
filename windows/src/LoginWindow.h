#pragma once

#include <windows.h>
#include <atomic>
#include <functional>
#include <memory>
#include <string>
#include "WebView2.h"

namespace ft {

class LoginWindow {
public:
    LoginWindow(
        ICoreWebView2Environment* env,
        HWND ownerHwnd,
        bool darkMode,
        std::function<void()> onSuccess,
        std::function<void()> onClose
    );
    ~LoginWindow();

    void show();
    void bringToFront();
    void closeWindow();
    void setDarkMode(bool dark);

    static void registerClass(HINSTANCE hInst);

private:
    enum class ChromeBtn { None, Minimize, Maximize, Close };

    static LRESULT CALLBACK wndProc(HWND hwnd, UINT msg, WPARAM wp, LPARAM lp);
    LRESULT handleMessage(UINT msg, WPARAM wp, LPARAM lp);
    void updateWindowFrameTheme();
    void recreateResourcesForDpi(UINT dpi);
    int barHeightPx() const;
    int btnWidthPx() const;
    int dip(int v) const;
    ChromeBtn hitTestButton(int x, int y) const;
    RECT buttonRect(ChromeBtn btn, int clientW) const;
    void paintTitleBar(HDC hdc, int clientW);
    void applyWebViewBackgroundColor();
    void applyWebViewBounds();
    void scheduleWebViewBounds();
    void updateWebViewZoom();
    void layout();
    void attachWebView();
    void syncCookiesAndVerify();
    void setHint(const std::wstring& text);

    HWND hwnd_ = nullptr;
    UINT dpi_ = 96;
    HFONT titleFont_ = nullptr;
    HFONT subFont_ = nullptr;
    HICON smallIcon_ = nullptr;
    bool darkMode_ = true;
    ChromeBtn hoveredBtn_ = ChromeBtn::None;
    ChromeBtn pressedBtn_ = ChromeBtn::None;
    bool trackingMouse_ = false;
    bool inSizeMove_ = false;
    ULONGLONG lastResizeTick_ = 0;
    RECT lastWebBounds_{0, 0, 0, 0};
    double lastZoom_ = -1.0;

    ICoreWebView2Environment* env_ = nullptr;
    ICoreWebView2Controller* controller_ = nullptr;
    ICoreWebView2* webView_ = nullptr;

    std::function<void()> onSuccess_;
    std::function<void()> onClose_;
    std::atomic<bool> checking_{false};
    std::atomic<bool> didFinishLogin_{false};
    std::shared_ptr<std::atomic<bool>> alive_ = std::make_shared<std::atomic<bool>>(true);
    std::wstring hintText_ = L"登录成功后自动跳转";
    bool notifiedClose_ = false;
};

} // namespace ft
