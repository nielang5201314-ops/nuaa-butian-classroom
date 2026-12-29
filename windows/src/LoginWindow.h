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
    static LRESULT CALLBACK wndProc(HWND hwnd, UINT msg, WPARAM wp, LPARAM lp);
    LRESULT handleMessage(UINT msg, WPARAM wp, LPARAM lp);
    void createUiControls();
    void layout();
    void attachWebView();
    void syncCookiesAndVerify();
    void setHint(const std::wstring& text);

    HWND hwnd_ = nullptr;
    HWND statusLabel_ = nullptr;
    HWND hintLabel_ = nullptr;
    HFONT font_ = nullptr;
    bool darkMode_ = true;

    ICoreWebView2Environment* env_ = nullptr;
    ICoreWebView2Controller* controller_ = nullptr;
    ICoreWebView2* webView_ = nullptr;

    std::function<void()> onSuccess_;
    std::function<void()> onClose_;
    std::atomic<bool> checking_{false};
    std::atomic<bool> didFinishLogin_{false};
    std::shared_ptr<std::atomic<bool>> alive_ = std::make_shared<std::atomic<bool>>(true);
    std::wstring lastVerifyHint_;
    bool notifiedClose_ = false;
};

} // namespace ft
