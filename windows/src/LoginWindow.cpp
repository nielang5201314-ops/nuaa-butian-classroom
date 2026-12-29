#include "LoginWindow.h"
#include "Common.h"
#include "CookieStore.h"
#include "WebViewHelpers.h"

#include <nlohmann/json.hpp>
#include <thread>
#include <vector>

using json = nlohmann::json;

namespace ft {

namespace {
constexpr const wchar_t* kLoginClassName = L"ButianLoginWindowClass";
constexpr UINT_PTR kPollTimerId = 1;
constexpr UINT WM_LOGIN_VERIFY_DONE = WM_APP + 10;
constexpr int kBarHeight = 40;
} // namespace

void LoginWindow::registerClass(HINSTANCE hInst) {
    static bool done = false;
    if (done) return;
    WNDCLASSEXW wc{};
    wc.cbSize = sizeof(wc);
    wc.style = CS_HREDRAW | CS_VREDRAW;
    wc.lpfnWndProc = LoginWindow::wndProc;
    wc.hInstance = hInst;
    wc.hCursor = LoadCursorW(nullptr, IDC_ARROW);
    wc.hbrBackground = reinterpret_cast<HBRUSH>(COLOR_WINDOW + 1);
    wc.hIcon = LoadIconW(hInst, MAKEINTRESOURCEW(101));
    wc.lpszClassName = kLoginClassName;
    RegisterClassExW(&wc);
    done = true;
}

LoginWindow::LoginWindow(
    ICoreWebView2Environment* env,
    HWND ownerHwnd,
    bool darkMode,
    std::function<void()> onSuccess,
    std::function<void()> onClose
)
    : darkMode_(darkMode),
      env_(env),
      onSuccess_(std::move(onSuccess)),
      onClose_(std::move(onClose)) {
    if (env_) env_->AddRef();
    HINSTANCE hInst = GetModuleHandleW(nullptr);
    registerClass(hInst);

    RECT work{};
    SystemParametersInfoW(SPI_GETWORKAREA, 0, &work, 0);
    int w = std::min<int>(980, work.right - work.left - 80);
    int h = std::min<int>(700, work.bottom - work.top - 80);
    int x = work.left + (work.right - work.left - w) / 2;
    int y = work.top + (work.bottom - work.top - h) / 2;

    hwnd_ = CreateWindowExW(
        0,
        kLoginClassName,
        L"登录补天云课堂 · 南航统一身份认证",
        WS_OVERLAPPEDWINDOW,
        x, y, w, h,
        ownerHwnd,
        nullptr,
        hInst,
        this
    );
    applyDwmDarkTitlebar(hwnd_, darkMode_);
    createUiControls();
    attachWebView();
    SetTimer(hwnd_, kPollTimerId, 1000, nullptr);
}

LoginWindow::~LoginWindow() {
    *alive_ = false;
    if (hwnd_) {
        KillTimer(hwnd_, kPollTimerId);
        DestroyWindow(hwnd_);
        hwnd_ = nullptr;
    }
    if (webView_) {
        webView_->Release();
        webView_ = nullptr;
    }
    if (controller_) {
        controller_->Close();
        controller_->Release();
        controller_ = nullptr;
    }
    if (env_) {
        env_->Release();
        env_ = nullptr;
    }
    if (font_) {
        DeleteObject(font_);
        font_ = nullptr;
    }
}

void LoginWindow::show() {
    if (hwnd_) {
        ShowWindow(hwnd_, SW_SHOW);
        UpdateWindow(hwnd_);
        SetForegroundWindow(hwnd_);
    }
}

void LoginWindow::bringToFront() {
    if (hwnd_) {
        if (IsIconic(hwnd_)) ShowWindow(hwnd_, SW_RESTORE);
        SetForegroundWindow(hwnd_);
    }
}

void LoginWindow::closeWindow() {
    if (hwnd_) PostMessageW(hwnd_, WM_CLOSE, 0, 0);
}

void LoginWindow::setDarkMode(bool dark) {
    darkMode_ = dark;
    applyDwmDarkTitlebar(hwnd_, dark);
    if (hwnd_) InvalidateRect(hwnd_, nullptr, TRUE);
}

void LoginWindow::createUiControls() {
    font_ = CreateFontW(-13, 0, 0, 0, FW_NORMAL, FALSE, FALSE, FALSE, DEFAULT_CHARSET,
                        OUT_DEFAULT_PRECIS, CLIP_DEFAULT_PRECIS, CLEARTYPE_QUALITY,
                        DEFAULT_PITCH | FF_SWISS, L"Microsoft YaHei UI");
    statusLabel_ = CreateWindowExW(
        0, L"STATIC", L"请使用南航统一身份认证登录，账号密码仅提交给学校官方认证页。",
        WS_CHILD | WS_VISIBLE | SS_LEFT | SS_ENDELLIPSIS | SS_CENTERIMAGE,
        16, 0, 620, kBarHeight, hwnd_, nullptr, GetModuleHandleW(nullptr), nullptr
    );
    hintLabel_ = CreateWindowExW(
        0, L"STATIC", L"登录成功后将自动跳转",
        WS_CHILD | WS_VISIBLE | SS_RIGHT | SS_CENTERIMAGE,
        640, 0, 300, kBarHeight, hwnd_, nullptr, GetModuleHandleW(nullptr), nullptr
    );
    SendMessageW(statusLabel_, WM_SETFONT, reinterpret_cast<WPARAM>(font_), TRUE);
    SendMessageW(hintLabel_, WM_SETFONT, reinterpret_cast<WPARAM>(font_), TRUE);
    layout();
}

void LoginWindow::layout() {
    if (!hwnd_) return;
    RECT rc{};
    GetClientRect(hwnd_, &rc);
    int cw = rc.right - rc.left;
    int ch = rc.bottom - rc.top;
    int hintW = 240;
    if (statusLabel_) MoveWindow(statusLabel_, 16, 0, std::max(100, cw - hintW - 36), kBarHeight, TRUE);
    if (hintLabel_) MoveWindow(hintLabel_, std::max(16, cw - hintW - 16), 0, hintW, kBarHeight, TRUE);
    if (controller_) {
        RECT bounds{0, kBarHeight + 1, cw, std::max(kBarHeight + 1, ch)};
        controller_->put_Bounds(bounds);
    }
}

void LoginWindow::setHint(const std::wstring& text) {
    if (hintLabel_) SetWindowTextW(hintLabel_, text.c_str());
}

void LoginWindow::attachWebView() {
    if (!env_ || !hwnd_) return;
    auto alive = alive_;
    env_->CreateCoreWebView2Controller(
        hwnd_,
        makeCallback<ICoreWebView2CreateCoreWebView2ControllerCompletedHandler, HRESULT, ICoreWebView2Controller*>(
            [this, alive](HRESULT hr, ICoreWebView2Controller* ctrl) -> HRESULT {
                if (!alive->load()) return S_OK;
                if (FAILED(hr) || !ctrl) {
                    setHint(L"登录窗口初始化失败");
                    return S_OK;
                }
                controller_ = ctrl;
                controller_->AddRef();
                controller_->get_CoreWebView2(&webView_);
                layout();

                if (webView_) {
                    EventRegistrationToken tok{};
                    // Keep SSO / QR popups inside the same login window
                    webView_->add_NewWindowRequested(
                        makeCallback<ICoreWebView2NewWindowRequestedEventHandler, ICoreWebView2*, ICoreWebView2NewWindowRequestedEventArgs*>(
                            [this, alive](ICoreWebView2*, ICoreWebView2NewWindowRequestedEventArgs* args) -> HRESULT {
                                if (!alive->load()) return S_OK;
                                LPWSTR uri = nullptr;
                                if (SUCCEEDED(args->get_Uri(&uri)) && uri) {
                                    args->put_Handled(TRUE);
                                    if (webView_) webView_->Navigate(uri);
                                    CoTaskMemFree(uri);
                                }
                                return S_OK;
                            }
                        ).get(),
                        &tok
                    );

                    webView_->add_NavigationCompleted(
                        makeCallback<ICoreWebView2NavigationCompletedEventHandler, ICoreWebView2*, ICoreWebView2NavigationCompletedEventArgs*>(
                            [this, alive](ICoreWebView2*, ICoreWebView2NavigationCompletedEventArgs*) -> HRESULT {
                                if (!alive->load()) return S_OK;
                                if (!didFinishLogin_ && webView_) {
                                    LPWSTR src = nullptr;
                                    if (SUCCEEDED(webView_->get_Source(&src)) && src) {
                                        ParsedUrl p = parseHttpUrl(wideToUtf8(src));
                                        CoTaskMemFree(src);
                                        if (p.valid && p.host == "ft.nuaa.edu.cn") {
                                            syncCookiesAndVerify();
                                        }
                                    }
                                }
                                return S_OK;
                            }
                        ).get(),
                        &tok
                    );

                    webView_->Navigate(L"https://ft.nuaa.edu.cn/jy-application-resourcemanage-ui/");
                }
                return S_OK;
            }
        ).get()
    );
}

static void writeLoginDebugLog(const std::string& content) {
    writeFileAtomic(joinPath(getAppDataDir(), L"login_debug.log"), content);
}

void LoginWindow::syncCookiesAndVerify() {
    if (checking_.load() || didFinishLogin_.load() || !webView_) return;
    ICoreWebView2_2* wv2 = nullptr;
    if (FAILED(webView_->QueryInterface(IID_ICoreWebView2_2, reinterpret_cast<void**>(&wv2))) || !wv2) {
        return;
    }
    ICoreWebView2CookieManager* cm = nullptr;
    HRESULT hr = wv2->get_CookieManager(&cm);
    wv2->Release();
    if (FAILED(hr) || !cm) return;

    checking_ = true;
    setHint(lastVerifyHint_.empty() ? L"正在同步登录状态..." : lastVerifyHint_);

    auto alive = alive_;
    // Empty URI returns ALL cookies across ALL paths and *.nuaa.edu.cn subdomains (matching macOS getAllCookies)
    cm->GetCookies(
        L"",
        makeCallback<ICoreWebView2GetCookiesCompletedHandler, HRESULT, ICoreWebView2CookieList*>(
            [this, alive](HRESULT getHr, ICoreWebView2CookieList* list) -> HRESULT {
                if (!alive->load()) return S_OK;
                std::vector<StoredCookie> captured;
                std::string diag;
                diag += "time=" + formatCurrentDateTime() + "\n";
                diag += "getCookiesHr=" + std::to_string(static_cast<long>(getHr)) + "\n";
                UINT totalCount = 0;

                if (SUCCEEDED(getHr) && list) {
                    list->get_Count(&totalCount);
                    for (UINT i = 0; i < totalCount; ++i) {
                        ICoreWebView2Cookie* c = nullptr;
                        if (SUCCEEDED(list->GetValueAtIndex(i, &c)) && c) {
                            LPWSTR name = nullptr, val = nullptr, dom = nullptr, path = nullptr;
                            double exp = 0;
                            BOOL isSec = FALSE, isHttp = FALSE, isSession = FALSE;
                            c->get_Name(&name);
                            c->get_Value(&val);
                            c->get_Domain(&dom);
                            c->get_Path(&path);
                            c->get_Expires(&exp);
                            c->get_IsSecure(&isSec);
                            c->get_IsHttpOnly(&isHttp);
                            c->get_IsSession(&isSession);

                            StoredCookie sc;
                            if (name) sc.name = wideToUtf8(name);
                            if (val) sc.value = wideToUtf8(val);
                            if (dom) sc.domain = wideToUtf8(dom);
                            if (path) sc.path = wideToUtf8(path);
                            sc.expiresUnix = (isSession == TRUE || exp <= 0) ? 0 : static_cast<int64_t>(exp);
                            sc.secure = (isSec == TRUE);
                            sc.httpOnly = (isHttp == TRUE);

                            if (name) CoTaskMemFree(name);
                            if (val) CoTaskMemFree(val);
                            if (dom) CoTaskMemFree(dom);
                            if (path) CoTaskMemFree(path);
                            c->Release();

                            std::string dClean = (!sc.domain.empty() && sc.domain[0] == '.') ? sc.domain.substr(1) : sc.domain;
                            if (!sc.name.empty() && isAllowedNuaaHost(dClean)) {
                                diag += "cookie: " + sc.name + " domain=" + sc.domain + " path=" + sc.path +
                                        " session=" + (isSession ? "1" : "0") + " sec=" + (sc.secure ? "1" : "0") + "\n";
                                captured.push_back(std::move(sc));
                            }
                        }
                    }
                }
                diag += "totalCookies=" + std::to_string(totalCount) + " nuaaCookies=" + std::to_string(captured.size()) + "\n";

                if (!captured.empty()) {
                    CookieStore::shared().updateCookies(captured);
                }

                HWND targetHwnd = hwnd_;
                std::thread([targetHwnd, diag, alive]() mutable {
                    bool ok = false;
                    std::wstring failHint;
                    std::string cookie = CookieStore::shared().headerForUrl("ft.nuaa.edu.cn", "/jy-application-resourcemanage/v1/currentuser", true);
                    diag += "headerEmpty=" + std::string(cookie.empty() ? "1" : "0") + "\n";
                    if (!cookie.empty()) {
                        // Follow redirects (matching macOS URLSession.shared)
                        SimpleHttpResponse res = winHttpRequest(
                            "GET",
                            "https://ft.nuaa.edu.cn/jy-application-resourcemanage/v1/currentuser",
                            {
                                {"Referer", "https://ft.nuaa.edu.cn/jy-application-resourcemanage-ui/"},
                                {"Accept", "application/json"},
                                {"Cookie", cookie},
                            },
                            "",
                            false,
                            15000
                        );
                        if (!res.setCookies.empty()) {
                            CookieStore::shared().updateFromSetCookieHeaders("ft.nuaa.edu.cn", res.setCookies);
                        }
                        diag += "verifyOk=" + std::string(res.ok ? "1" : "0") +
                                " status=" + std::to_string(res.status) +
                                " contentType=" + res.contentType +
                                " bodyLen=" + std::to_string(res.body.size());
                        if (!res.error.empty()) diag += " err=" + res.error;
                        if (!res.location.empty()) diag += " loc=" + res.location;
                        diag += "\n";

                        if (res.ok && res.status == 200 && !res.body.empty()) {
                            try {
                                json j = json::parse(res.body);
                                if (j.contains("data") && j["data"].is_object() && j["data"].contains("id") && !j["data"]["id"].is_null()) {
                                    ok = true;
                                } else {
                                    failHint = L"等待登录验证 (data缺失)";
                                }
                            } catch (...) {
                                failHint = L"等待登录验证 (响应非JSON)";
                            }
                        } else if (!res.ok) {
                            failHint = L"等待登录验证 (" + utf8ToWide(res.error) + L")";
                        } else {
                            failHint = L"等待登录验证 (HTTP " + std::to_wstring(res.status) + L")";
                        }
                    } else {
                        failHint = L"等待学校会话 Cookie...";
                    }
                    diag += "result=" + std::string(ok ? "OK" : "WAIT") + "\n";
                    writeLoginDebugLog(diag);

                    if (alive->load() && IsWindow(targetHwnd)) {
                        auto* hintCopy = failHint.empty() ? nullptr : new std::wstring(std::move(failHint));
                        if (!PostMessageW(targetHwnd, WM_LOGIN_VERIFY_DONE, ok ? 1 : 0, reinterpret_cast<LPARAM>(hintCopy))) {
                            delete hintCopy;
                        }
                    }
                }).detach();
                return S_OK;
            }
        ).get()
    );
    cm->Release();
}

LRESULT CALLBACK LoginWindow::wndProc(HWND hwnd, UINT msg, WPARAM wp, LPARAM lp) {
    LoginWindow* self = nullptr;
    if (msg == WM_NCCREATE) {
        auto* cs = reinterpret_cast<CREATESTRUCTW*>(lp);
        self = static_cast<LoginWindow*>(cs->lpCreateParams);
        SetWindowLongPtrW(hwnd, GWLP_USERDATA, reinterpret_cast<LONG_PTR>(self));
        self->hwnd_ = hwnd;
    } else {
        self = reinterpret_cast<LoginWindow*>(GetWindowLongPtrW(hwnd, GWLP_USERDATA));
    }
    if (self) return self->handleMessage(msg, wp, lp);
    return DefWindowProcW(hwnd, msg, wp, lp);
}

LRESULT LoginWindow::handleMessage(UINT msg, WPARAM wp, LPARAM lp) {
    switch (msg) {
    case WM_SIZE:
        layout();
        return 0;

    case WM_GETMINMAXINFO: {
        auto* mmi = reinterpret_cast<MINMAXINFO*>(lp);
        mmi->ptMinTrackSize.x = 720;
        mmi->ptMinTrackSize.y = 540;
        return 0;
    }

    case WM_CTLCOLORSTATIC: {
        HDC hdc = reinterpret_cast<HDC>(wp);
        SetTextColor(hdc, darkMode_ ? RGB(195, 198, 212) : RGB(85, 88, 102));
        SetBkColor(hdc, darkMode_ ? RGB(20, 22, 28) : RGB(246, 246, 250));
        static HBRUSH darkBr = CreateSolidBrush(RGB(20, 22, 28));
        static HBRUSH lightBr = CreateSolidBrush(RGB(246, 246, 250));
        return reinterpret_cast<LRESULT>(darkMode_ ? darkBr : lightBr);
    }

    case WM_ERASEBKGND: {
        HDC hdc = reinterpret_cast<HDC>(wp);
        RECT rc{};
        GetClientRect(hwnd_, &rc);
        RECT bar{0, 0, rc.right, kBarHeight};
        HBRUSH bg = CreateSolidBrush(darkMode_ ? RGB(20, 22, 28) : RGB(246, 246, 250));
        FillRect(hdc, &bar, bg);
        DeleteObject(bg);
        RECT sep{0, kBarHeight, rc.right, kBarHeight + 1};
        HBRUSH sp = CreateSolidBrush(darkMode_ ? RGB(45, 48, 58) : RGB(218, 220, 228));
        FillRect(hdc, &sep, sp);
        DeleteObject(sp);
        return 1;
    }

    case WM_TIMER:
        if (wp == kPollTimerId && !didFinishLogin_ && webView_) {
            LPWSTR src = nullptr;
            if (SUCCEEDED(webView_->get_Source(&src)) && src) {
                ParsedUrl p = parseHttpUrl(wideToUtf8(src));
                CoTaskMemFree(src);
                if (p.valid && p.host == "ft.nuaa.edu.cn") {
                    syncCookiesAndVerify();
                }
            }
        }
        return 0;

    case WM_LOGIN_VERIFY_DONE: {
        checking_ = false;
        std::unique_ptr<std::wstring> hintPtr(reinterpret_cast<std::wstring*>(lp));
        bool ok = (wp == 1);
        if (ok && !didFinishLogin_) {
            didFinishLogin_ = true;
            KillTimer(hwnd_, kPollTimerId);
            auto cb = onSuccess_;
            notifiedClose_ = true;
            DestroyWindow(hwnd_);
            hwnd_ = nullptr;
            if (cb) cb();
        } else if (!didFinishLogin_) {
            if (hintPtr && !hintPtr->empty()) {
                lastVerifyHint_ = *hintPtr;
                setHint(lastVerifyHint_);
            } else {
                setHint(L"登录成功后将自动跳转");
            }
        }
        return 0;
    }

    case WM_CLOSE: {
        KillTimer(hwnd_, kPollTimerId);
        DestroyWindow(hwnd_);
        hwnd_ = nullptr;
        if (!didFinishLogin_ && !notifiedClose_) {
            notifiedClose_ = true;
            auto cb = onClose_;
            if (cb) cb();
        }
        return 0;
    }

    default:
        return DefWindowProcW(hwnd_, msg, wp, lp);
    }
}

} // namespace ft
