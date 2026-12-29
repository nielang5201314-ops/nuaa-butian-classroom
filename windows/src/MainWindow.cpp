#include "MainWindow.h"
#include "Common.h"
#include "CookieStore.h"
#include "StorageManager.h"
#include "WebViewHelpers.h"

#include <shellapi.h>
#include <nlohmann/json.hpp>
#include <algorithm>
#include <atomic>
#include <chrono>
#include <condition_variable>

using json = nlohmann::json;

namespace ft {

namespace {
constexpr const wchar_t* kMainClassName = L"ButianCloudClassroomWindowClass";
constexpr UINT WM_DISPATCH_UI = WM_APP + 1;
constexpr const wchar_t* kWebView2DownloadUrl = L"https://go.microsoft.com/fwlink/p/?LinkId=2124703";
} // namespace

const wchar_t* MainWindow::className() {
    return kMainClassName;
}

MainWindow::MainWindow(std::wstring startQuery)
    : startQuery_(std::move(startQuery)),
      server_(joinPath(getExeDir(), L"web")) {
    savedPlacement_.length = sizeof(savedPlacement_);
}

MainWindow::~MainWindow() {
    *alive_ = false;
    // Detach UI hooks and stop HTTP server FIRST so no worker thread touches UI/WebView during teardown
    StorageManager::shared().setUiHooks(nullptr, nullptr, nullptr);
    server_.stop();

    loginWin_.reset();
    if (pdfWebView_) {
        pdfWebView_->Release();
        pdfWebView_ = nullptr;
    }
    if (pdfController_) {
        pdfController_->Close();
        pdfController_->Release();
        pdfController_ = nullptr;
    }
    if (pdfHostHwnd_) {
        DestroyWindow(pdfHostHwnd_);
        pdfHostHwnd_ = nullptr;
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
}

bool MainWindow::createAndShow() {
    std::string err;
    if (!server_.start(serverPort_, err)) {
        std::wstring msg = L"启动本地服务失败：" + utf8ToWide(err);
        MessageBoxW(nullptr, msg.c_str(), L"补天云课堂", MB_ICONERROR | MB_OK);
        return false;
    }

    // Load saved theme before creating window
    try {
        std::string raw = StorageManager::shared().readPrefs();
        json prefs = json::parse(raw);
        if (prefs.contains("theme") && prefs["theme"].is_string()) {
            themeMode_ = prefs["theme"].get<std::string>();
        }
    } catch (...) {}
    darkMode_ = (themeMode_ == "dark") || (themeMode_ == "system" && isSystemDarkMode());

    HINSTANCE hInst = GetModuleHandleW(nullptr);
    WNDCLASSEXW wc{};
    wc.cbSize = sizeof(wc);
    wc.style = CS_HREDRAW | CS_VREDRAW;
    wc.lpfnWndProc = MainWindow::wndProc;
    wc.hInstance = hInst;
    wc.hCursor = LoadCursorW(nullptr, IDC_ARROW);
    wc.hIcon = LoadIconW(hInst, MAKEINTRESOURCEW(101));
    wc.hIconSm = static_cast<HICON>(LoadImageW(hInst, MAKEINTRESOURCEW(101), IMAGE_ICON, 16, 16, LR_DEFAULTCOLOR));
    wc.hbrBackground = CreateSolidBrush(darkMode_ ? RGB(13, 14, 18) : RGB(251, 248, 254));
    wc.lpszClassName = kMainClassName;
    RegisterClassExW(&wc);

    RECT work{};
    SystemParametersInfoW(SPI_GETWORKAREA, 0, &work, 0);
    int w = std::min<int>(1440, std::max<int>(1024, work.right - work.left - 48));
    int h = std::min<int>(900, std::max<int>(680, work.bottom - work.top - 48));
    int x = work.left + (work.right - work.left - w) / 2;
    int y = work.top + (work.bottom - work.top - h) / 2;

    hwnd_ = CreateWindowExW(
        0,
        kMainClassName,
        L"补天云课堂",
        WS_OVERLAPPEDWINDOW,
        x, y, w, h,
        nullptr,
        nullptr,
        hInst,
        this
    );
    if (!hwnd_) return false;

    applyDwmDarkTitlebar(hwnd_, darkMode_);

    StorageManager::shared().setUiHooks(
        hwnd_,
        [this](std::function<void()> fn) { dispatchUi(std::move(fn)); },
        [this](const std::wstring& html, const std::wstring& destPdf) {
            return printHtmlToPdfSync(html, destPdf);
        }
    );

    ShowWindow(hwnd_, SW_SHOW);
    UpdateWindow(hwnd_);
    initWebView();
    return true;
}

int MainWindow::runMessageLoop() {
    MSG msg{};
    while (GetMessageW(&msg, nullptr, 0, 0) > 0) {
        TranslateMessage(&msg);
        DispatchMessageW(&msg);
    }
    return static_cast<int>(msg.wParam);
}

void MainWindow::applyThemeMode(const std::string& mode) {
    themeMode_ = mode;
    if (mode == "dark") darkMode_ = true;
    else if (mode == "light") darkMode_ = false;
    else darkMode_ = isSystemDarkMode();

    applyDwmDarkTitlebar(hwnd_, darkMode_);
    if (loginWin_) loginWin_->setDarkMode(darkMode_);
}

void MainWindow::dispatchUi(std::function<void()> fn) {
    {
        std::lock_guard<std::mutex> lk(taskMu_);
        uiTasks_.push(std::move(fn));
    }
    if (hwnd_) PostMessageW(hwnd_, WM_DISPATCH_UI, 0, 0);
}

void MainWindow::drainUiTasks() {
    for (;;) {
        std::function<void()> fn;
        {
            std::lock_guard<std::mutex> lk(taskMu_);
            if (uiTasks_.empty()) break;
            fn = std::move(uiTasks_.front());
            uiTasks_.pop();
        }
        if (fn) fn();
    }
}

void MainWindow::initWebView() {
    auto createEnvFn = loadWebView2CreateFn(getExeDir());
    if (!createEnvFn) {
        int res = MessageBoxW(
            hwnd_,
            L"未找到 WebView2Loader.dll，无法启动界面。\n请确认已完整解压安装包内的所有文件。",
            L"补天云课堂",
            MB_ICONERROR | MB_OK
        );
        (void)res;
        PostQuitMessage(1);
        return;
    }

    std::wstring userDataDir = joinPath(getAppDataDir(), L"WebView2");
    ensureDir(userDataDir);

    auto alive = alive_;
    auto* opts = new WebView2EnvOptions(L"--autoplay-policy=no-user-gesture-required");
    HRESULT hr = createEnvFn(
        nullptr,
        userDataDir.c_str(),
        opts,
        makeCallback<ICoreWebView2CreateCoreWebView2EnvironmentCompletedHandler, HRESULT, ICoreWebView2Environment*>(
            [this, alive](HRESULT envHr, ICoreWebView2Environment* env) -> HRESULT {
                if (!alive->load()) return S_OK;
                if (FAILED(envHr) || !env) {
                    int choice = MessageBoxW(
                        hwnd_,
                        L"当前系统未安装 Microsoft Edge WebView2 运行时，无法显示界面。\n\n是否立即打开微软官方下载页面？（安装仅需 1 分钟）",
                        L"缺少 WebView2 组件",
                        MB_ICONWARNING | MB_YESNO
                    );
                    if (choice == IDYES) {
                        ShellExecuteW(nullptr, L"open", kWebView2DownloadUrl, nullptr, nullptr, SW_SHOWNORMAL);
                    }
                    PostQuitMessage(1);
                    return S_OK;
                }
                env_ = env;
                env_->AddRef();

                env_->CreateCoreWebView2Controller(
                    hwnd_,
                    makeCallback<ICoreWebView2CreateCoreWebView2ControllerCompletedHandler, HRESULT, ICoreWebView2Controller*>(
                        [this, alive](HRESULT ctrlHr, ICoreWebView2Controller* ctrl) -> HRESULT {
                            if (!alive->load()) return S_OK;
                            if (FAILED(ctrlHr) || !ctrl) {
                                MessageBoxW(hwnd_, L"创建 WebView2 控制器失败。", L"补天云课堂", MB_ICONERROR | MB_OK);
                                PostQuitMessage(1);
                                return S_OK;
                            }
                            controller_ = ctrl;
                            controller_->AddRef();
                            controller_->get_CoreWebView2(&webView_);
                            resizeWebView();

                            if (webView_) {
                                ICoreWebView2Settings* settings = nullptr;
                                if (SUCCEEDED(webView_->get_Settings(&settings)) && settings) {
                                    settings->put_AreDefaultContextMenusEnabled(TRUE);
                                    settings->put_IsStatusBarEnabled(FALSE);
                                    settings->put_IsZoomControlEnabled(FALSE);
                                    settings->Release();
                                }

                                EventRegistrationToken tok{};
                                webView_->add_WebMessageReceived(
                                    makeCallback<ICoreWebView2WebMessageReceivedEventHandler, ICoreWebView2*, ICoreWebView2WebMessageReceivedEventArgs*>(
                                        [this, alive](ICoreWebView2*, ICoreWebView2WebMessageReceivedEventArgs* args) -> HRESULT {
                                            if (!alive->load()) return S_OK;
                                            LPWSTR rawJson = nullptr;
                                            if (SUCCEEDED(args->get_WebMessageAsJson(&rawJson)) && rawJson) {
                                                handleWebMessage(wideToUtf8(rawJson));
                                                CoTaskMemFree(rawJson);
                                            }
                                            return S_OK;
                                        }
                                    ).get(),
                                    &tok
                                );

                                webView_->add_DocumentTitleChanged(
                                    makeCallback<ICoreWebView2DocumentTitleChangedEventHandler, ICoreWebView2*, IUnknown*>(
                                        [this, alive](ICoreWebView2* wv, IUnknown*) -> HRESULT {
                                            if (!alive->load()) return S_OK;
                                            LPWSTR title = nullptr;
                                            if (SUCCEEDED(wv->get_DocumentTitle(&title)) && title) {
                                                SetWindowTextW(hwnd_, title);
                                                CoTaskMemFree(title);
                                            }
                                            return S_OK;
                                        }
                                    ).get(),
                                    &tok
                                );

                                // Intercept F11 for fullscreen toggle
                                controller_->add_AcceleratorKeyPressed(
                                    makeCallback<ICoreWebView2AcceleratorKeyPressedEventHandler, ICoreWebView2Controller*, ICoreWebView2AcceleratorKeyPressedEventArgs*>(
                                        [this, alive](ICoreWebView2Controller*, ICoreWebView2AcceleratorKeyPressedEventArgs* args) -> HRESULT {
                                            if (!alive->load()) return S_OK;
                                            COREWEBVIEW2_KEY_EVENT_KIND kind{};
                                            UINT vk = 0;
                                            args->get_KeyEventKind(&kind);
                                            args->get_VirtualKey(&vk);
                                            if (kind == COREWEBVIEW2_KEY_EVENT_KIND_KEY_DOWN && vk == VK_F11) {
                                                args->put_Handled(TRUE);
                                                toggleFullscreen();
                                            }
                                            return S_OK;
                                        }
                                    ).get(),
                                    &tok
                                );

                                std::wstring url = L"http://127.0.0.1:" + std::to_wstring(serverPort_) + L"/";
                                if (!startQuery_.empty()) url += L"?" + startQuery_;
                                webView_->Navigate(url.c_str());
                            }
                            return S_OK;
                        }
                    ).get()
                );
                return S_OK;
            }
        ).get()
    );
    opts->Release();

    if (FAILED(hr)) {
        int choice = MessageBoxW(
            hwnd_,
            L"当前系统未安装 Microsoft Edge WebView2 运行时，无法启动补天云课堂。\n\n是否立即打开微软官方下载页面？",
            L"缺少 WebView2 组件",
            MB_ICONWARNING | MB_YESNO
        );
        if (choice == IDYES) {
            ShellExecuteW(nullptr, L"open", kWebView2DownloadUrl, nullptr, nullptr, SW_SHOWNORMAL);
        }
        PostQuitMessage(1);
    }
}

void MainWindow::resizeWebView() {
    if (!controller_ || !hwnd_) return;
    RECT rc{};
    GetClientRect(hwnd_, &rc);
    controller_->put_Bounds(rc);
}

void MainWindow::execScript(const std::wstring& js) {
    if (!webView_) return;
    webView_->ExecuteScript(js.c_str(), nullptr);
}

void MainWindow::handleWebMessage(const std::string& jsonMsg) {
    json msg;
    try {
        msg = json::parse(jsonMsg);
    } catch (...) {
        return;
    }
    if (!msg.is_object()) return;
    std::string type = msg.value("type", "");

    if (type == "openLogin") {
        openLoginWindow();
    } else if (type == "logout") {
        logoutSession();
    } else if (type == "setAppearance") {
        if (msg.contains("mode") && msg["mode"].is_string()) {
            applyThemeMode(msg["mode"].get<std::string>());
        }
    } else if (type == "copyText") {
        if (msg.contains("text") && msg["text"].is_string()) {
            copyToClipboard(msg["text"].get<std::string>());
        }
    } else if (type == "toggleFullscreen") {
        toggleFullscreen();
    } else if (type == "openExternal") {
        if (msg.contains("url") && msg["url"].is_string()) {
            std::string url = msg["url"].get<std::string>();
            if (toLowerAscii(url).rfind("https://", 0) == 0) {
                ShellExecuteW(nullptr, L"open", utf8ToWide(url).c_str(), nullptr, nullptr, SW_SHOWNORMAL);
            }
        }
    }
}

void MainWindow::openLoginWindow() {
    if (!env_) return;
    if (loginWin_) {
        loginWin_->bringToFront();
        return;
    }
    loginWin_ = std::make_unique<LoginWindow>(
        env_,
        hwnd_,
        darkMode_,
        [this]() {
            dispatchUi([this]() {
                loginWin_.reset();
                execScript(L"window.__feitianAuthUpdated && window.__feitianAuthUpdated();");
            });
        },
        [this]() {
            dispatchUi([this]() { loginWin_.reset(); });
        }
    );
    loginWin_->show();
}

void MainWindow::logoutSession() {
    CookieStore::shared().clearAll();
    if (!webView_) return;
    ICoreWebView2_2* wv2 = nullptr;
    if (SUCCEEDED(webView_->QueryInterface(IID_ICoreWebView2_2, reinterpret_cast<void**>(&wv2))) && wv2) {
        ICoreWebView2CookieManager* cm = nullptr;
        if (SUCCEEDED(wv2->get_CookieManager(&cm)) && cm) {
            cm->DeleteAllCookies();
            cm->Release();
        }
        wv2->Release();
    }
}

void MainWindow::copyToClipboard(const std::string& text) {
    std::wstring w = utf8ToWide(text);
    if (!OpenClipboard(hwnd_)) return;
    EmptyClipboard();
    size_t bytes = (w.size() + 1) * sizeof(wchar_t);
    HGLOBAL mem = GlobalAlloc(GMEM_MOVEABLE, bytes);
    if (mem) {
        void* dst = GlobalLock(mem);
        if (dst) {
            memcpy(dst, w.c_str(), bytes);
            GlobalUnlock(mem);
            SetClipboardData(CF_UNICODETEXT, mem);
        } else {
            GlobalFree(mem);
        }
    }
    CloseClipboard();
}

void MainWindow::toggleFullscreen() {
    if (!hwnd_) return;
    LONG_PTR style = GetWindowLongPtrW(hwnd_, GWL_STYLE);
    if (!isFullscreen_) {
        MONITORINFO mi{};
        mi.cbSize = sizeof(mi);
        if (GetWindowPlacement(hwnd_, &savedPlacement_) &&
            GetMonitorInfoW(MonitorFromWindow(hwnd_, MONITOR_DEFAULTTOPRIMARY), &mi)) {
            isFullscreen_ = true;
            SetWindowLongPtrW(hwnd_, GWL_STYLE, style & ~WS_OVERLAPPEDWINDOW);
            SetWindowPos(
                hwnd_,
                HWND_TOP,
                mi.rcMonitor.left,
                mi.rcMonitor.top,
                mi.rcMonitor.right - mi.rcMonitor.left,
                mi.rcMonitor.bottom - mi.rcMonitor.top,
                SWP_NOOWNERZORDER | SWP_FRAMECHANGED
            );
            execScript(L"window.__feitianNativeEvent && window.__feitianNativeEvent({type:'fullscreenChange',payload:true});");
        }
    } else {
        isFullscreen_ = false;
        SetWindowLongPtrW(hwnd_, GWL_STYLE, style | WS_OVERLAPPEDWINDOW);
        SetWindowPlacement(hwnd_, &savedPlacement_);
        SetWindowPos(hwnd_, nullptr, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOOWNERZORDER | SWP_FRAMECHANGED);
        execScript(L"window.__feitianNativeEvent && window.__feitianNativeEvent({type:'fullscreenChange',payload:false});");
    }
}

bool MainWindow::printHtmlToPdfSync(const std::wstring& html, const std::wstring& destPdf) {
    struct PdfJobState {
        std::wstring html;
        std::wstring destPdf;
        std::mutex mu;
        std::condition_variable cv;
        bool done = false;
        bool result = false;
    };

    auto state = std::make_shared<PdfJobState>();
    state->html = html;
    state->destPdf = destPdf;

    auto finish = [](const std::shared_ptr<PdfJobState>& st, bool ok) {
        std::lock_guard<std::mutex> lk(st->mu);
        if (!st->done) {
            st->result = ok;
            st->done = true;
            st->cv.notify_one();
        }
    };

    auto alive = alive_;
    dispatchUi([this, alive, state, finish]() {
        if (!alive->load() || !env_) {
            finish(state, false);
            return;
        }

        auto runPrint = [this, alive, state, finish]() {
            if (!alive->load() || !pdfWebView_) {
                finish(state, false);
                return;
            }
            ICoreWebView2_7* wv7 = nullptr;
            if (FAILED(pdfWebView_->QueryInterface(IID_ICoreWebView2_7, reinterpret_cast<void**>(&wv7))) || !wv7) {
                finish(state, false);
                return;
            }

            EventRegistrationToken navTok{};
            auto tokHolder = std::make_shared<EventRegistrationToken>();
            pdfWebView_->add_NavigationCompleted(
                makeCallback<ICoreWebView2NavigationCompletedEventHandler, ICoreWebView2*, ICoreWebView2NavigationCompletedEventArgs*>(
                    [this, alive, wv7, state, finish, tokHolder](ICoreWebView2*, ICoreWebView2NavigationCompletedEventArgs* args) -> HRESULT {
                        if (alive->load() && pdfWebView_) {
                            pdfWebView_->remove_NavigationCompleted(*tokHolder);
                        }
                        if (!alive->load()) {
                            wv7->Release();
                            finish(state, false);
                            return S_OK;
                        }

                        BOOL ok = FALSE;
                        if (args) args->get_IsSuccess(&ok);
                        if (!ok) {
                            wv7->Release();
                            finish(state, false);
                            return S_OK;
                        }

                        ICoreWebView2PrintSettings* printSettings = nullptr;
                        ICoreWebView2Environment6* env6 = nullptr;
                        if (SUCCEEDED(env_->QueryInterface(IID_ICoreWebView2Environment6, reinterpret_cast<void**>(&env6))) && env6) {
                            env6->CreatePrintSettings(&printSettings);
                            env6->Release();
                        }
                        if (printSettings) {
                            printSettings->put_ShouldPrintBackgrounds(TRUE);
                            printSettings->put_ShouldPrintHeaderAndFooter(FALSE);
                        }

                        HRESULT prCallHr = wv7->PrintToPdf(
                            state->destPdf.c_str(),
                            printSettings,
                            makeCallback<ICoreWebView2PrintToPdfCompletedHandler, HRESULT, BOOL>(
                                [wv7, printSettings, state, finish](HRESULT prHr, BOOL isSuccessful) -> HRESULT {
                                    if (printSettings) printSettings->Release();
                                    wv7->Release();
                                    finish(state, SUCCEEDED(prHr) && isSuccessful == TRUE);
                                    return S_OK;
                                }
                            ).get()
                        );
                        if (FAILED(prCallHr)) {
                            if (printSettings) printSettings->Release();
                            wv7->Release();
                            finish(state, false);
                        }
                        return S_OK;
                    }
                ).get(),
                &navTok
            );
            *tokHolder = navTok;
            pdfWebView_->NavigateToString(state->html.c_str());
        };

        if (pdfWebView_) {
            runPrint();
            return;
        }

        if (!pdfHostHwnd_) {
            pdfHostHwnd_ = CreateWindowExW(
                0, kMainClassName, L"", WS_POPUP,
                -32000, -32000, 794, 1123,
                hwnd_, nullptr, GetModuleHandleW(nullptr), nullptr
            );
        }
        env_->CreateCoreWebView2Controller(
            pdfHostHwnd_,
            makeCallback<ICoreWebView2CreateCoreWebView2ControllerCompletedHandler, HRESULT, ICoreWebView2Controller*>(
                [this, alive, runPrint, state, finish](HRESULT hr, ICoreWebView2Controller* ctrl) -> HRESULT {
                    if (!alive->load() || FAILED(hr) || !ctrl) {
                        finish(state, false);
                        return S_OK;
                    }
                    pdfController_ = ctrl;
                    pdfController_->AddRef();
                    pdfController_->put_IsVisible(FALSE);
                    RECT b{0, 0, 794, 1123};
                    pdfController_->put_Bounds(b);
                    pdfController_->get_CoreWebView2(&pdfWebView_);
                    runPrint();
                    return S_OK;
                }
            ).get()
        );
    });

    // Pure worker-thread wait (UI thread keeps pumping normally without nested PeekMessage loop)
    std::unique_lock<std::mutex> lk(state->mu);
    state->cv.wait_for(lk, std::chrono::seconds(30), [&]() { return state->done; });
    return state->done && state->result;
}

LRESULT CALLBACK MainWindow::wndProc(HWND hwnd, UINT msg, WPARAM wp, LPARAM lp) {
    MainWindow* self = nullptr;
    if (msg == WM_NCCREATE) {
        auto* cs = reinterpret_cast<CREATESTRUCTW*>(lp);
        self = static_cast<MainWindow*>(cs->lpCreateParams);
        if (self) {
            SetWindowLongPtrW(hwnd, GWLP_USERDATA, reinterpret_cast<LONG_PTR>(self));
            self->hwnd_ = hwnd;
        }
    } else {
        self = reinterpret_cast<MainWindow*>(GetWindowLongPtrW(hwnd, GWLP_USERDATA));
    }
    if (self) return self->handleMessage(msg, wp, lp);
    return DefWindowProcW(hwnd, msg, wp, lp);
}

LRESULT MainWindow::handleMessage(UINT msg, WPARAM wp, LPARAM lp) {
    switch (msg) {
    case WM_SIZE:
        resizeWebView();
        return 0;

    case WM_GETMINMAXINFO: {
        auto* mmi = reinterpret_cast<MINMAXINFO*>(lp);
        UINT dpi = GetDpiForWindow(hwnd_);
        float scale = (dpi > 0) ? (static_cast<float>(dpi) / 96.0f) : 1.0f;
        mmi->ptMinTrackSize.x = static_cast<LONG>(1024 * scale);
        mmi->ptMinTrackSize.y = static_cast<LONG>(680 * scale);
        return 0;
    }

    case WM_DISPATCH_UI:
        drainUiTasks();
        return 0;

    case WM_SETTINGCHANGE:
        if (lp && wcscmp(reinterpret_cast<LPCWSTR>(lp), L"ImmersiveColorSet") == 0) {
            if (themeMode_ == "system") {
                applyThemeMode("system");
            }
        }
        return 0;

    case WM_KEYDOWN:
        if (wp == VK_F11) {
            toggleFullscreen();
            return 0;
        }
        return DefWindowProcW(hwnd_, msg, wp, lp);

    case WM_DESTROY:
        hwnd_ = nullptr;
        PostQuitMessage(0);
        return 0;

    default:
        return DefWindowProcW(hwnd_, msg, wp, lp);
    }
}

} // namespace ft
