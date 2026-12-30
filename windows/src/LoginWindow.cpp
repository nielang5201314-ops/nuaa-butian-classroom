#include "LoginWindow.h"
#include "Common.h"
#include "CookieStore.h"
#include "StorageLogic.h"
#include "WebViewHelpers.h"

#include <dwmapi.h>
#include <nlohmann/json.hpp>
#include <algorithm>
#include <cmath>
#include <thread>
#include <vector>

#ifndef DWMWA_WINDOW_CORNER_PREFERENCE
#define DWMWA_WINDOW_CORNER_PREFERENCE 33
#endif
#ifndef DWMWA_BORDER_COLOR
#define DWMWA_BORDER_COLOR 34
#endif

using json = nlohmann::json;

namespace ft {

namespace {
constexpr const wchar_t* kLoginClassName = L"ButianLoginWindowClass";
constexpr UINT_PTR kPollTimerId = 1;
constexpr UINT_PTR kLoginResizeTimerId = 2;
constexpr UINT WM_LOGIN_VERIFY_DONE = WM_APP + 10;
constexpr int kBarHeightDip = 44;
constexpr int kBtnWidthDip = 44;
} // namespace

void LoginWindow::registerClass(HINSTANCE hInst) {
    static bool done = false;
    if (done) return;
    WNDCLASSEXW wc{};
    wc.cbSize = sizeof(wc);
    wc.style = 0;
    wc.lpfnWndProc = LoginWindow::wndProc;
    wc.hInstance = hInst;
    wc.hCursor = LoadCursorW(nullptr, IDC_ARROW);
    wc.hbrBackground = nullptr;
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
    HMONITOR mon = ownerHwnd
        ? MonitorFromWindow(ownerHwnd, MONITOR_DEFAULTTONEAREST)
        : MonitorFromPoint(POINT{0, 0}, MONITOR_DEFAULTTOPRIMARY);
    MONITORINFO mi{};
    mi.cbSize = sizeof(mi);
    if (mon && GetMonitorInfoW(mon, &mi)) {
        work = mi.rcWork;
    } else {
        SystemParametersInfoW(SPI_GETWORKAREA, 0, &work, 0);
    }

    UINT dpi = ownerHwnd ? GetDpiForWindow(ownerHwnd) : GetDpiForSystem();
    dpi_ = (dpi > 0) ? dpi : 96;
    float scale = static_cast<float>(dpi_) / 96.0f;

    int workW = std::max(1, static_cast<int>(work.right - work.left));
    int workH = std::max(1, static_cast<int>(work.bottom - work.top));
    int margin = static_cast<int>(40 * scale);
    int desiredW = static_cast<int>(1160 * scale);
    int desiredH = static_cast<int>(780 * scale);
    int w = std::min(desiredW, std::max(std::min(640, workW), workW - margin));
    int h = std::min(desiredH, std::max(std::min(480, workH), workH - margin));
    int x = work.left + (workW - w) / 2;
    int y = work.top + (workH - h) / 2;

    hwnd_ = CreateWindowExW(
        0,
        kLoginClassName,
        L"登录补天云课堂 · 南航统一身份认证",
        WS_OVERLAPPEDWINDOW | WS_CLIPCHILDREN,
        x, y, w, h,
        ownerHwnd,
        nullptr,
        hInst,
        this
    );

    if (hwnd_) {
        UINT actualDpi = GetDpiForWindow(hwnd_);
        if (actualDpi > 0) dpi_ = actualDpi;
        recreateResourcesForDpi(dpi_);
        updateWindowFrameTheme();
        attachWebView();
        SetTimer(hwnd_, kPollTimerId, 1000, nullptr);
    }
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
    if (titleFont_) {
        DeleteObject(titleFont_);
        titleFont_ = nullptr;
    }
    if (subFont_) {
        DeleteObject(subFont_);
        subFont_ = nullptr;
    }
    if (smallIcon_) {
        DestroyIcon(smallIcon_);
        smallIcon_ = nullptr;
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
    updateWindowFrameTheme();
    applyWebViewBackgroundColor();
    if (hwnd_) InvalidateRect(hwnd_, nullptr, FALSE);
}

void LoginWindow::updateWindowFrameTheme() {
    if (!hwnd_) return;
    applyDwmDarkTitlebar(hwnd_, darkMode_);

    // Frameless rounded window matching MainWindow (keeps Win11 shadow, rounded corners & Aero Snap)
    MARGINS dwmMargins{0, 0, 1, 0};
    DwmExtendFrameIntoClientArea(hwnd_, &dwmMargins);
    DWORD cornerPref = 2; // DWMWCP_ROUND (safe no-op on Win10)
    DwmSetWindowAttribute(hwnd_, DWMWA_WINDOW_CORNER_PREFERENCE, &cornerPref, sizeof(cornerPref));
    COLORREF borderColor = darkMode_ ? RGB(42, 46, 58) : RGB(224, 226, 236);
    DwmSetWindowAttribute(hwnd_, DWMWA_BORDER_COLOR, &borderColor, sizeof(borderColor));
    SetWindowPos(hwnd_, nullptr, 0, 0, 0, 0,
                 SWP_FRAMECHANGED | SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOOWNERZORDER);
}

void LoginWindow::recreateResourcesForDpi(UINT dpi) {
    dpi_ = (dpi > 0) ? dpi : 96;
    if (titleFont_) { DeleteObject(titleFont_); titleFont_ = nullptr; }
    if (subFont_) { DeleteObject(subFont_); subFont_ = nullptr; }
    if (smallIcon_) { DestroyIcon(smallIcon_); smallIcon_ = nullptr; }

    titleFont_ = CreateFontW(
        -dip(13), 0, 0, 0, FW_SEMIBOLD, FALSE, FALSE, FALSE, DEFAULT_CHARSET,
        OUT_DEFAULT_PRECIS, CLIP_DEFAULT_PRECIS, CLEARTYPE_QUALITY,
        DEFAULT_PITCH | FF_SWISS, L"Microsoft YaHei UI"
    );
    subFont_ = CreateFontW(
        -MulDiv(23, static_cast<int>(dpi_), 192), 0, 0, 0, FW_NORMAL, FALSE, FALSE, FALSE, DEFAULT_CHARSET,
        OUT_DEFAULT_PRECIS, CLIP_DEFAULT_PRECIS, CLEARTYPE_QUALITY,
        DEFAULT_PITCH | FF_SWISS, L"Microsoft YaHei UI"
    );
    int iconSz = dip(16);
    smallIcon_ = static_cast<HICON>(LoadImageW(
        GetModuleHandleW(nullptr), MAKEINTRESOURCEW(101), IMAGE_ICON, iconSz, iconSz, LR_DEFAULTCOLOR
    ));
}

int LoginWindow::dip(int v) const {
    return MulDiv(v, static_cast<int>(dpi_ > 0 ? dpi_ : 96), 96);
}

int LoginWindow::barHeightPx() const {
    return dip(kBarHeightDip);
}

int LoginWindow::btnWidthPx() const {
    return dip(kBtnWidthDip);
}

LoginWindow::ChromeBtn LoginWindow::hitTestButton(int x, int y) const {
    if (!hwnd_) return ChromeBtn::None;
    RECT rc{};
    GetClientRect(hwnd_, &rc);
    int barH = barHeightPx();
    if (y < 0 || y >= barH) return ChromeBtn::None;
    int bw = btnWidthPx();
    int cw = rc.right - rc.left;
    if (x >= cw - bw && x < cw) return ChromeBtn::Close;
    if (x >= cw - bw * 2 && x < cw - bw) return ChromeBtn::Maximize;
    if (x >= cw - bw * 3 && x < cw - bw * 2) return ChromeBtn::Minimize;
    return ChromeBtn::None;
}

RECT LoginWindow::buttonRect(ChromeBtn btn, int clientW) const {
    int barH = barHeightPx();
    int bw = btnWidthPx();
    switch (btn) {
    case ChromeBtn::Close:    return RECT{clientW - bw, 0, clientW, barH};
    case ChromeBtn::Maximize: return RECT{clientW - bw * 2, 0, clientW - bw, barH};
    case ChromeBtn::Minimize: return RECT{clientW - bw * 3, 0, clientW - bw * 2, barH};
    default:                  return RECT{0, 0, 0, 0};
    }
}

void LoginWindow::paintTitleBar(HDC targetDc, int clientW) {
    int barH = barHeightPx();
    if (clientW <= 0 || barH <= 0) return;

    HDC hdc = CreateCompatibleDC(targetDc);
    HBITMAP memBmp = CreateCompatibleBitmap(targetDc, clientW, barH);
    HGDIOBJ oldBmp = SelectObject(hdc, memBmp);

    COLORREF bgColor = darkMode_ ? RGB(18, 20, 26) : RGB(250, 249, 253);
    COLORREF sepColor = darkMode_ ? RGB(38, 42, 52) : RGB(229, 231, 239);
    COLORREF titleColor = darkMode_ ? RGB(232, 234, 242) : RGB(26, 29, 41);
    COLORREF subColor = darkMode_ ? RGB(144, 150, 168) : RGB(107, 114, 128);
    COLORREF glyphColor = darkMode_ ? RGB(212, 216, 228) : RGB(56, 62, 76);
    COLORREF hoverBg = darkMode_ ? RGB(36, 40, 50) : RGB(235, 237, 244);

    HBRUSH bgBrush = CreateSolidBrush(bgColor);
    RECT barRect{0, 0, clientW, barH};
    FillRect(hdc, &barRect, bgBrush);
    DeleteObject(bgBrush);

    // Subtle 1px bottom divider
    HBRUSH sepBrush = CreateSolidBrush(sepColor);
    RECT sepRect{0, barH - 1, clientW, barH};
    FillRect(hdc, &sepRect, sepBrush);
    DeleteObject(sepBrush);

    SetBkMode(hdc, TRANSPARENT);
    int leftX = dip(14);
    int iconSz = dip(16);
    if (smallIcon_) {
        DrawIconEx(hdc, leftX, (barH - iconSz) / 2, smallIcon_, iconSz, iconSz, 0, nullptr, DI_NORMAL);
        leftX += iconSz + dip(9);
    }

    int buttonsLeft = clientW - btnWidthPx() * 3;

    // Title
    const std::wstring titleText = L"南航统一身份认证";
    HGDIOBJ oldFont = SelectObject(hdc, titleFont_);
    SIZE titleSz{};
    GetTextExtentPoint32W(hdc, titleText.c_str(), static_cast<int>(titleText.size()), &titleSz);
    SetTextColor(hdc, titleColor);
    RECT titleRc{leftX, 0, std::max(leftX, buttonsLeft - dip(12)), barH};
    DrawTextW(hdc, titleText.c_str(), static_cast<int>(titleText.size()), &titleRc,
              DT_LEFT | DT_VCENTER | DT_SINGLELINE | DT_END_ELLIPSIS);
    leftX += titleSz.cx;

    // Hint (right side before control buttons)
    SelectObject(hdc, subFont_);
    SIZE hintSz{};
    GetTextExtentPoint32W(hdc, hintText_.c_str(), static_cast<int>(hintText_.size()), &hintSz);
    int hintRight = buttonsLeft - dip(14);
    int hintLeft = std::max(leftX + dip(16), hintRight - std::min<int>(static_cast<int>(hintSz.cx) + dip(4), dip(260)));

    // Muted subtitle if there is enough room
    const std::wstring subText = L"· 仅提交至学校官方认证页";
    SIZE subSz{};
    GetTextExtentPoint32W(hdc, subText.c_str(), static_cast<int>(subText.size()), &subSz);
    SetTextColor(hdc, subColor);
    if (hintLeft - (leftX + dip(8)) >= subSz.cx + dip(12)) {
        RECT subRc{leftX + dip(8), 0, hintLeft - dip(10), barH};
        DrawTextW(hdc, subText.c_str(), static_cast<int>(subText.size()), &subRc,
                  DT_LEFT | DT_VCENTER | DT_SINGLELINE | DT_END_ELLIPSIS);
    }

    if (hintRight > leftX + dip(40) && !hintText_.empty()) {
        RECT hintRc{std::max(leftX + dip(12), hintLeft), 0, hintRight, barH};
        DrawTextW(hdc, hintText_.c_str(), static_cast<int>(hintText_.size()), &hintRc,
                  DT_RIGHT | DT_VCENTER | DT_SINGLELINE | DT_END_ELLIPSIS);
    }

    SelectObject(hdc, oldFont);

    // Draw standard Win11 vector window buttons
    auto drawBtnBg = [&](ChromeBtn btn, bool isClose) {
        if (hoveredBtn_ != btn) return;
        RECT br = buttonRect(btn, clientW);
        br.bottom = std::max<LONG>(br.top, static_cast<LONG>(barH - 1));
        HBRUSH hbr = CreateSolidBrush(isClose ? RGB(232, 17, 35) : hoverBg);
        FillRect(hdc, &br, hbr);
        DeleteObject(hbr);
    };

    int penW = std::max(1, dip(1));
    int glyphHalf = dip(5);
    bool zoomed = IsZoomed(hwnd_) != FALSE;

    // Minimize
    drawBtnBg(ChromeBtn::Minimize, false);
    {
        RECT br = buttonRect(ChromeBtn::Minimize, clientW);
        int cx = (br.left + br.right) / 2;
        int cy = (br.top + br.bottom) / 2;
        HPEN pen = CreatePen(PS_SOLID, penW, glyphColor);
        HGDIOBJ oldPen = SelectObject(hdc, pen);
        MoveToEx(hdc, cx - glyphHalf, cy, nullptr);
        LineTo(hdc, cx + glyphHalf + 1, cy);
        SelectObject(hdc, oldPen);
        DeleteObject(pen);
    }

    // Maximize / Restore
    drawBtnBg(ChromeBtn::Maximize, false);
    {
        RECT br = buttonRect(ChromeBtn::Maximize, clientW);
        int cx = (br.left + br.right) / 2;
        int cy = (br.top + br.bottom) / 2;
        HPEN pen = CreatePen(PS_SOLID, penW, glyphColor);
        HGDIOBJ oldPen = SelectObject(hdc, pen);
        HGDIOBJ oldBrush = SelectObject(hdc, GetStockObject(NULL_BRUSH));
        if (zoomed) {
            int off = dip(2);
            Rectangle(hdc, cx - glyphHalf + off, cy - glyphHalf - off + 1, cx + glyphHalf + off, cy + glyphHalf - off + 1);
            HBRUSH cover = CreateSolidBrush(hoveredBtn_ == ChromeBtn::Maximize ? hoverBg : bgColor);
            RECT front{cx - glyphHalf - 1, cy - glyphHalf + off - 1, cx + glyphHalf - off + 1, cy + glyphHalf + 1};
            FillRect(hdc, &front, cover);
            DeleteObject(cover);
            Rectangle(hdc, cx - glyphHalf, cy - glyphHalf + off, cx + glyphHalf - off, cy + glyphHalf);
        } else {
            Rectangle(hdc, cx - glyphHalf, cy - glyphHalf, cx + glyphHalf + 1, cy + glyphHalf + 1);
        }
        SelectObject(hdc, oldBrush);
        SelectObject(hdc, oldPen);
        DeleteObject(pen);
    }

    // Close
    drawBtnBg(ChromeBtn::Close, true);
    {
        RECT br = buttonRect(ChromeBtn::Close, clientW);
        int cx = (br.left + br.right) / 2;
        int cy = (br.top + br.bottom) / 2;
        COLORREF closeGlyph = (hoveredBtn_ == ChromeBtn::Close) ? RGB(255, 255, 255) : glyphColor;
        HPEN pen = CreatePen(PS_SOLID, penW, closeGlyph);
        HGDIOBJ oldPen = SelectObject(hdc, pen);
        MoveToEx(hdc, cx - glyphHalf, cy - glyphHalf, nullptr);
        LineTo(hdc, cx + glyphHalf + 1, cy + glyphHalf + 1);
        MoveToEx(hdc, cx + glyphHalf, cy - glyphHalf, nullptr);
        LineTo(hdc, cx - glyphHalf - 1, cy + glyphHalf + 1);
        SelectObject(hdc, oldPen);
        DeleteObject(pen);
    }

    BitBlt(targetDc, 0, 0, clientW, barH, hdc, 0, 0, SRCCOPY);
    SelectObject(hdc, oldBmp);
    DeleteObject(memBmp);
    DeleteDC(hdc);
}

void LoginWindow::applyWebViewBackgroundColor() {
    if (!controller_) return;
    ICoreWebView2Controller2* ctrl2 = nullptr;
    if (SUCCEEDED(controller_->QueryInterface(IID_ICoreWebView2Controller2, reinterpret_cast<void**>(&ctrl2))) && ctrl2) {
        COREWEBVIEW2_COLOR bg{};
        bg.A = 255;
        if (darkMode_) {
            bg.R = 18; bg.G = 20; bg.B = 26;
        } else {
            bg.R = 250; bg.G = 249; bg.B = 253;
        }
        ctrl2->put_DefaultBackgroundColor(bg);
        ctrl2->Release();
    }
}

void LoginWindow::applyWebViewBounds() {
    if (!controller_ || !hwnd_) return;
    RECT rc{};
    GetClientRect(hwnd_, &rc);
    int cw = rc.right - rc.left;
    int ch = rc.bottom - rc.top;
    int barH = barHeightPx();
    int webH = std::max(0, ch - barH);
    RECT bounds{0, barH, cw, barH + webH};
    if (!EqualRect(&bounds, &lastWebBounds_)) {
        lastWebBounds_ = bounds;
        controller_->put_Bounds(bounds);
    }
}

void LoginWindow::scheduleWebViewBounds() {
    if (!controller_ || !hwnd_) return;
    if (!inSizeMove_) {
        applyWebViewBounds();
        updateWebViewZoom();
        return;
    }
    ULONGLONG now = GetTickCount64();
    if (now - lastResizeTick_ >= 16) {
        lastResizeTick_ = now;
        KillTimer(hwnd_, kLoginResizeTimerId);
        applyWebViewBounds();
    } else {
        SetTimer(hwnd_, kLoginResizeTimerId, 16, nullptr);
    }
}

void LoginWindow::updateWebViewZoom() {
    if (!controller_ || !hwnd_ || inSizeMove_) return;
    RECT rc{};
    GetClientRect(hwnd_, &rc);
    int cw = rc.right - rc.left;
    int ch = rc.bottom - rc.top;
    int barH = barHeightPx();
    int webH = std::max(0, ch - barH);
    double scale = static_cast<double>(dpi_ > 0 ? dpi_ : 96) / 96.0;
    double logicalW = static_cast<double>(cw) / scale;
    double logicalH = static_cast<double>(webH) / scale;
    double fitZoom = computeLoginWebViewZoom(logicalW, logicalH);
    if (std::abs(fitZoom - lastZoom_) > 0.01) {
        controller_->put_ZoomFactor(fitZoom);
        lastZoom_ = fitZoom;
    }
}

void LoginWindow::layout() {
    if (!hwnd_) return;
    scheduleWebViewBounds();
    RECT rc{};
    GetClientRect(hwnd_, &rc);
    RECT barRect{0, 0, rc.right - rc.left, barHeightPx()};
    InvalidateRect(hwnd_, &barRect, FALSE);
}

void LoginWindow::setHint(const std::wstring& text) {
    if (hintText_ == text) return;
    hintText_ = text;
    if (hwnd_) {
        RECT rc{};
        GetClientRect(hwnd_, &rc);
        RECT barRect{0, 0, rc.right, barHeightPx()};
        InvalidateRect(hwnd_, &barRect, FALSE);
    }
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
                applyWebViewBackgroundColor();
                lastWebBounds_ = RECT{0, 0, 0, 0};
                lastZoom_ = -1.0;
                applyWebViewBounds();
                updateWebViewZoom();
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
    setHint(L"正在同步登录状态…");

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
                                }
                            } catch (...) {}
                        } else if (!res.ok) {
                            // Show a calm message only for real transport/network errors; normal HTTP 401 before login stays quiet.
                            failHint = L"网络异常，请检查校园网或代理";
                        }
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
    case WM_NCCALCSIZE:
        if (wp == TRUE) {
            if (IsZoomed(hwnd_)) {
                auto* params = reinterpret_cast<NCCALCSIZE_PARAMS*>(lp);
                UINT dpi = GetDpiForWindow(hwnd_);
                int bx = GetSystemMetricsForDpi(SM_CXFRAME, dpi) + GetSystemMetricsForDpi(SM_CXPADDEDBORDER, dpi);
                int by = GetSystemMetricsForDpi(SM_CYFRAME, dpi) + GetSystemMetricsForDpi(SM_CXPADDEDBORDER, dpi);
                params->rgrc[0].left += bx;
                params->rgrc[0].right -= bx;
                params->rgrc[0].top += by;
                params->rgrc[0].bottom -= by;
            }
            return 0;
        }
        return DefWindowProcW(hwnd_, msg, wp, lp);

    case WM_NCHITTEST: {
        POINT screenPt{static_cast<short>(LOWORD(lp)), static_cast<short>(HIWORD(lp))};
        if (!IsZoomed(hwnd_)) {
            RECT wr{};
            GetWindowRect(hwnd_, &wr);
            int border = std::max(5, dip(6));
            bool left = screenPt.x >= wr.left && screenPt.x < wr.left + border;
            bool right = screenPt.x < wr.right && screenPt.x >= wr.right - border;
            bool top = screenPt.y >= wr.top && screenPt.y < wr.top + border;
            bool bottom = screenPt.y < wr.bottom && screenPt.y >= wr.bottom - border;
            if (top && left) return HTTOPLEFT;
            if (top && right) return HTTOPRIGHT;
            if (bottom && left) return HTBOTTOMLEFT;
            if (bottom && right) return HTBOTTOMRIGHT;
            if (left) return HTLEFT;
            if (right) return HTRIGHT;
            if (top) return HTTOP;
            if (bottom) return HTBOTTOM;
        }
        POINT clientPt = screenPt;
        ScreenToClient(hwnd_, &clientPt);
        if (clientPt.y >= 0 && clientPt.y < barHeightPx()) {
            if (hitTestButton(clientPt.x, clientPt.y) != ChromeBtn::None) {
                return HTCLIENT;
            }
            return HTCAPTION;
        }
        return HTCLIENT;
    }

    case WM_MOUSEMOVE: {
        int x = static_cast<short>(LOWORD(lp));
        int y = static_cast<short>(HIWORD(lp));
        if (!trackingMouse_) {
            TRACKMOUSEEVENT tme{};
            tme.cbSize = sizeof(tme);
            tme.dwFlags = TME_LEAVE;
            tme.hwndTrack = hwnd_;
            TrackMouseEvent(&tme);
            trackingMouse_ = true;
        }
        ChromeBtn next = hitTestButton(x, y);
        if (next != hoveredBtn_) {
            hoveredBtn_ = next;
            RECT rc{};
            GetClientRect(hwnd_, &rc);
            RECT barRect{0, 0, rc.right, barHeightPx()};
            InvalidateRect(hwnd_, &barRect, FALSE);
        }
        return 0;
    }

    case WM_MOUSELEAVE:
        trackingMouse_ = false;
        if (hoveredBtn_ != ChromeBtn::None) {
            hoveredBtn_ = ChromeBtn::None;
            RECT rc{};
            GetClientRect(hwnd_, &rc);
            RECT barRect{0, 0, rc.right, barHeightPx()};
            InvalidateRect(hwnd_, &barRect, FALSE);
        }
        return 0;

    case WM_LBUTTONDOWN: {
        int x = static_cast<short>(LOWORD(lp));
        int y = static_cast<short>(HIWORD(lp));
        pressedBtn_ = hitTestButton(x, y);
        if (pressedBtn_ != ChromeBtn::None) {
            SetCapture(hwnd_);
            return 0;
        }
        return DefWindowProcW(hwnd_, msg, wp, lp);
    }

    case WM_LBUTTONUP: {
        ChromeBtn down = pressedBtn_;
        pressedBtn_ = ChromeBtn::None;
        if (down != ChromeBtn::None) {
            ReleaseCapture();
            int x = static_cast<short>(LOWORD(lp));
            int y = static_cast<short>(HIWORD(lp));
            if (hitTestButton(x, y) == down) {
                if (down == ChromeBtn::Minimize) {
                    ShowWindow(hwnd_, SW_MINIMIZE);
                } else if (down == ChromeBtn::Maximize) {
                    ShowWindow(hwnd_, IsZoomed(hwnd_) ? SW_RESTORE : SW_MAXIMIZE);
                } else if (down == ChromeBtn::Close) {
                    PostMessageW(hwnd_, WM_CLOSE, 0, 0);
                }
            }
            return 0;
        }
        return DefWindowProcW(hwnd_, msg, wp, lp);
    }

    case WM_ENTERSIZEMOVE:
        inSizeMove_ = true;
        return 0;

    case WM_EXITSIZEMOVE:
        inSizeMove_ = false;
        KillTimer(hwnd_, kLoginResizeTimerId);
        lastResizeTick_ = GetTickCount64();
        applyWebViewBounds();
        updateWebViewZoom();
        return 0;

    case WM_SIZE:
        layout();
        return 0;

    case WM_DPICHANGED: {
        UINT newDpi = HIWORD(wp);
        recreateResourcesForDpi(newDpi);
        lastZoom_ = -1.0;
        auto* suggested = reinterpret_cast<const RECT*>(lp);
        if (suggested) {
            SetWindowPos(
                hwnd_, nullptr,
                suggested->left, suggested->top,
                suggested->right - suggested->left,
                suggested->bottom - suggested->top,
                SWP_NOZORDER | SWP_NOACTIVATE
            );
        }
        layout();
        return 0;
    }

    case WM_GETMINMAXINFO: {
        auto* mmi = reinterpret_cast<MINMAXINFO*>(lp);
        UINT dpi = hwnd_ ? GetDpiForWindow(hwnd_) : dpi_;
        float scale = (dpi > 0) ? (static_cast<float>(dpi) / 96.0f) : 1.0f;
        MONITORINFO mi{};
        mi.cbSize = sizeof(mi);
        RECT work{};
        if (hwnd_ && GetMonitorInfoW(MonitorFromWindow(hwnd_, MONITOR_DEFAULTTONEAREST), &mi)) {
            work = mi.rcWork;
            mmi->ptMaxPosition.x = mi.rcWork.left - mi.rcMonitor.left;
            mmi->ptMaxPosition.y = mi.rcWork.top - mi.rcMonitor.top;
            mmi->ptMaxSize.x = mi.rcWork.right - mi.rcWork.left;
            mmi->ptMaxSize.y = mi.rcWork.bottom - mi.rcWork.top;
        } else {
            SystemParametersInfoW(SPI_GETWORKAREA, 0, &work, 0);
        }
        int workW = std::max(1, static_cast<int>(work.right - work.left));
        int workH = std::max(1, static_cast<int>(work.bottom - work.top));
        mmi->ptMinTrackSize.x = std::min<LONG>(static_cast<LONG>(760 * scale), std::max<LONG>(std::min(600, workW), workW - 24));
        mmi->ptMinTrackSize.y = std::min<LONG>(static_cast<LONG>(560 * scale), std::max<LONG>(std::min(420, workH), workH - 24));
        return 0;
    }

    case WM_ERASEBKGND:
        return 1;

    case WM_PAINT: {
        PAINTSTRUCT ps{};
        HDC hdc = BeginPaint(hwnd_, &ps);
        RECT rc{};
        GetClientRect(hwnd_, &rc);
        paintTitleBar(hdc, rc.right - rc.left);
        int barH = barHeightPx();
        if (rc.bottom > barH) {
            RECT webBg{0, barH, rc.right, rc.bottom};
            HBRUSH br = CreateSolidBrush(darkMode_ ? RGB(18, 20, 26) : RGB(250, 249, 253));
            FillRect(hdc, &webBg, br);
            DeleteObject(br);
        }
        EndPaint(hwnd_, &ps);
        return 0;
    }

    case WM_TIMER:
        if (wp == kLoginResizeTimerId) {
            KillTimer(hwnd_, kLoginResizeTimerId);
            lastResizeTick_ = GetTickCount64();
            applyWebViewBounds();
            return 0;
        }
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
                setHint(*hintPtr);
            } else {
                setHint(L"登录成功后自动跳转");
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
