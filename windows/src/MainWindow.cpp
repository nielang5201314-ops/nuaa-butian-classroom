#include "MainWindow.h"
#include "Common.h"
#include "CookieStore.h"
#include "StorageManager.h"
#include "WebViewHelpers.h"

#include <dwmapi.h>
#include <shellapi.h>
#include <nlohmann/json.hpp>
#include <algorithm>
#include <atomic>
#include <chrono>
#include <condition_variable>

#ifndef DWMWA_WINDOW_CORNER_PREFERENCE
#define DWMWA_WINDOW_CORNER_PREFERENCE 33
#endif

using json = nlohmann::json;

namespace ft {

namespace {
constexpr const wchar_t* kMainClassName = L"ButianCloudClassroomWindowClass";
constexpr UINT WM_DISPATCH_UI = WM_APP + 1;
constexpr UINT_PTR kResizeTimerId = 42;
constexpr const wchar_t* kWebView2DownloadUrl = L"https://go.microsoft.com/fwlink/p/?LinkId=2124703";
#ifndef FEITIAN_CURRENT_APP_VERSION
#define FEITIAN_CURRENT_APP_VERSION "1.3.0-dev"
#endif
constexpr const char* kCurrentAppVersion = FEITIAN_CURRENT_APP_VERSION;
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
        json prefs = StorageManager::shared().readPrefs({}, true).body;
        if (prefs.contains("theme") && prefs["theme"].is_string()) {
            themeMode_ = prefs["theme"].get<std::string>();
        }
    } catch (...) {}
    darkMode_ = (themeMode_ == "dark") || (themeMode_ == "system" && isSystemDarkMode());

    HINSTANCE hInst = GetModuleHandleW(nullptr);
    WNDCLASSEXW wc{};
    wc.cbSize = sizeof(wc);
    wc.style = 0;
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
    UINT sysDpi = GetDpiForSystem();
    float sysScale = (sysDpi > 0) ? (static_cast<float>(sysDpi) / 96.0f) : 1.0f;
    int workW = work.right - work.left;
    int workH = work.bottom - work.top;
    int desiredW = static_cast<int>(1360 * sysScale);
    int desiredH = static_cast<int>(860 * sysScale);
    int w = std::min(desiredW, std::max(640, workW - 48));
    int h = std::min(desiredH, std::max(480, workH - 48));
    int x = work.left + (workW - w) / 2;
    int y = work.top + (workH - h) / 2;

    hwnd_ = CreateWindowExW(
        0,
        kMainClassName,
        L"补天云课堂",
        WS_OVERLAPPEDWINDOW | WS_CLIPCHILDREN,
        x, y, w, h,
        nullptr,
        nullptr,
        hInst,
        this
    );
    if (!hwnd_) return false;

    applyDwmDarkTitlebar(hwnd_, darkMode_);

    // Frameless A1 custom chrome: keep WS_OVERLAPPEDWINDOW for Win11 rounded corners, shadow & Aero Snap
    MARGINS dwmMargins{0, 0, 1, 0};
    DwmExtendFrameIntoClientArea(hwnd_, &dwmMargins);
    DWORD cornerPref = 2; // DWMWCP_ROUND (Win11 rounded corners; safe no-op on Win10)
    DwmSetWindowAttribute(hwnd_, DWMWA_WINDOW_CORNER_PREFERENCE, &cornerPref, sizeof(cornerPref));
    SetWindowPos(hwnd_, nullptr, 0, 0, 0, 0, SWP_FRAMECHANGED | SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOOWNERZORDER);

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
    {
        bool autoCheck = true;
        json prefs = StorageManager::shared().readPrefs({}, true).body;
        if (prefs.contains("autoCheckUpdate") && prefs["autoCheckUpdate"].is_boolean()) {
            autoCheck = prefs["autoCheckUpdate"].get<bool>();
        }
        if (autoCheck) {
            checkForUpdates(false, false);
        }
    }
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
    applyWebViewBackgroundColor();
    if (hwnd_) InvalidateRect(hwnd_, nullptr, TRUE);
    if (loginWin_) loginWin_->setDarkMode(darkMode_);
}

void MainWindow::dispatchUi(std::function<void()> fn) {
    {
        std::lock_guard<std::mutex> lk(taskMu_);
        uiTasks_.push(std::move(fn));
    }
    if (hwnd_) PostMessageW(hwnd_, WM_DISPATCH_UI, 0, 0);
}

void MainWindow::sendUpdateStateEvent(
    const std::string& status,
    const std::string& latestVersion,
    const std::string& releaseNotes,
    const std::string& message
) {
    json payload = {
        {"status", status},
        {"currentVersion", kCurrentAppVersion},
    };
    if (!latestVersion.empty()) payload["latestVersion"] = latestVersion;
    if (!releaseNotes.empty()) payload["releaseNotes"] = releaseNotes;
    if (!message.empty()) payload["message"] = message;
    json wrapper = {{"type", "updateState"}, {"payload", payload}};
    std::string js = "window.__feitianNativeEvent && window.__feitianNativeEvent(" + wrapper.dump() + ");";
    execScript(utf8ToWide(js));
}

void MainWindow::checkForUpdates(bool manual, bool fromWebUI) {
    if (updateCheckInFlight_) {
        sendUpdateStateEvent("checking");
        return;
    }
    updateCheckInFlight_ = true;
    sendUpdateStateEvent("checking");
    auto alive = alive_;
    UpdateManager::checkAsync(kCurrentAppVersion, [this, alive, manual, fromWebUI](UpdateCheckResult result) {
        if (!alive->load()) return;
        dispatchUi([this, alive, manual, fromWebUI, result = std::move(result)]() mutable {
            if (!alive->load()) return;
            updateCheckInFlight_ = false;
            if (!result.ok) {
                sendUpdateStateEvent("error", "", "", result.error);
                if (manual && !fromWebUI) {
                    MessageBoxW(hwnd_, utf8ToWide(result.error).c_str(), L"检查更新失败", MB_ICONWARNING | MB_OK);
                }
                return;
            }
            if (!result.available) {
                latestUpdateInfo_.reset();
                sendUpdateStateEvent("up_to_date");
                if (manual && !fromWebUI) {
                    MessageBoxW(hwnd_, L"当前已经是最新版本。", L"检查更新", MB_ICONINFORMATION | MB_OK);
                }
                return;
            }
            latestUpdateInfo_ = result.info;
            sendUpdateStateEvent("available", result.info.version, result.info.releaseNotes);
            if (!fromWebUI) {
                offerUpdate(result.info);
            }
        });
    });
}

void MainWindow::startUpdateDownloadFromWebUI() {
    if (updateDownloadInFlight_) {
        sendUpdateStateEvent("downloading", latestUpdateInfo_ ? latestUpdateInfo_->version : "");
        return;
    }
    if (!latestUpdateInfo_.has_value()) {
        sendUpdateStateEvent("error", "", "", "请先检查更新");
        return;
    }
    updateDownloadInFlight_ = true;
    UpdateInfo info = *latestUpdateInfo_;
    sendUpdateStateEvent("downloading", info.version);
    auto alive = alive_;
    UpdateManager::downloadAsync(info, [this, alive, ver = info.version](bool ok, std::wstring path, std::string error) {
        if (!alive->load()) return;
        dispatchUi([this, alive, ok, path = std::move(path), error = std::move(error), ver]() mutable {
            if (!alive->load()) return;
            updateDownloadInFlight_ = false;
            if (!ok) {
                sendUpdateStateEvent("error", ver, "", error);
                return;
            }
            HINSTANCE launched = ShellExecuteW(nullptr, L"open", path.c_str(), nullptr, nullptr, SW_SHOWNORMAL);
            if (reinterpret_cast<INT_PTR>(launched) <= 32) {
                sendUpdateStateEvent("error", ver, "", "更新包已下载，但无法自动打开安装包");
                return;
            }
            sendUpdateStateEvent("downloaded", ver);
            PostMessageW(hwnd_, WM_CLOSE, 0, 0);
        });
    });
}

void MainWindow::offerUpdate(const UpdateInfo& info) {
    if (updateDownloadInFlight_) return;
    std::wstring text = L"发现新版本 " + utf8ToWide(info.version) + L"。\n\n";
    text += info.releaseNotes.empty() ? L"现在下载更新包并打开安装程序吗？" : utf8ToWide(info.releaseNotes) + L"\n\n现在下载更新包并打开安装程序吗？";
    if (MessageBoxW(hwnd_, text.c_str(), L"补天云课堂更新", MB_ICONINFORMATION | MB_YESNO) != IDYES) return;
    if (updateDownloadInFlight_) return;
    updateDownloadInFlight_ = true;
    sendUpdateStateEvent("downloading", info.version);

    MessageBoxW(hwnd_, L"更新包正在后台下载，下载完成后会自动打开安装程序。", L"正在下载更新", MB_ICONINFORMATION | MB_OK);
    auto alive = alive_;
    UpdateManager::downloadAsync(info, [this, alive, ver = info.version](bool ok, std::wstring path, std::string error) {
        if (!alive->load()) return;
        dispatchUi([this, alive, ok, path = std::move(path), error = std::move(error), ver]() mutable {
            if (!alive->load()) return;
            updateDownloadInFlight_ = false;
            if (!ok) {
                sendUpdateStateEvent("error", ver, "", error);
                MessageBoxW(hwnd_, utf8ToWide(error).c_str(), L"下载更新失败", MB_ICONWARNING | MB_OK);
                return;
            }
            HINSTANCE launched = ShellExecuteW(nullptr, L"open", path.c_str(), nullptr, nullptr, SW_SHOWNORMAL);
            if (reinterpret_cast<INT_PTR>(launched) <= 32) {
                sendUpdateStateEvent("error", ver, "", "更新包已下载，但无法自动打开");
                MessageBoxW(hwnd_, L"更新包已下载，但无法自动打开。请到应用数据目录的 updates 文件夹中手动运行安装包。", L"更新包已下载", MB_ICONWARNING | MB_OK);
                return;
            }
            sendUpdateStateEvent("downloaded", ver);
            PostMessageW(hwnd_, WM_CLOSE, 0, 0);
        });
    });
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
                            applyWebViewBackgroundColor();
                            lastWebBounds_ = RECT{0, 0, 0, 0};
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
                                const std::string allowedOriginPrefix = "http://127.0.0.1:" + std::to_string(serverPort_) + "/";
                                webView_->add_NavigationStarting(
                                    makeCallback<ICoreWebView2NavigationStartingEventHandler, ICoreWebView2*, ICoreWebView2NavigationStartingEventArgs*>(
                                        [allowedOriginPrefix](ICoreWebView2*, ICoreWebView2NavigationStartingEventArgs* args) -> HRESULT {
                                            LPWSTR rawUri = nullptr;
                                            if (SUCCEEDED(args->get_Uri(&rawUri)) && rawUri) {
                                                std::string uri = wideToUtf8(rawUri);
                                                CoTaskMemFree(rawUri);
                                                if (uri == "about:blank" || uri.rfind(allowedOriginPrefix, 0) == 0) {
                                                    return S_OK;
                                                }
                                                args->put_Cancel(TRUE);
                                                if (toLowerAscii(uri).rfind("https://", 0) == 0) {
                                                    ShellExecuteW(nullptr, L"open", utf8ToWide(uri).c_str(), nullptr, nullptr, SW_SHOWNORMAL);
                                                }
                                            }
                                            return S_OK;
                                        }
                                    ).get(),
                                    &tok
                                );
                                webView_->add_WebMessageReceived(
                                    makeCallback<ICoreWebView2WebMessageReceivedEventHandler, ICoreWebView2*, ICoreWebView2WebMessageReceivedEventArgs*>(
                                        [this, alive, allowedOriginPrefix](ICoreWebView2*, ICoreWebView2WebMessageReceivedEventArgs* args) -> HRESULT {
                                            if (!alive->load()) return S_OK;
                                            LPWSTR rawSource = nullptr;
                                            if (SUCCEEDED(args->get_Source(&rawSource)) && rawSource) {
                                                std::string src = wideToUtf8(rawSource);
                                                CoTaskMemFree(rawSource);
                                                if (src.rfind(allowedOriginPrefix, 0) != 0) {
                                                    return S_OK;
                                                }
                                            }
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
                                webView_->add_NavigationCompleted(
                                    makeCallback<ICoreWebView2NavigationCompletedEventHandler, ICoreWebView2*, ICoreWebView2NavigationCompletedEventArgs*>(
                                        [this, alive](ICoreWebView2*, ICoreWebView2NavigationCompletedEventArgs*) -> HRESULT {
                                            if (alive->load()) notifyWindowState();
                                            return S_OK;
                                        }
                                    ).get(),
                                    &tok
                                );
                                // Inject per-process bearer token only into the main app WebView (never LoginWindow).
                                std::wstring tokenJs =
                                    L"Object.defineProperty(window, '__feitianLocalToken', { value: '" +
                                    utf8ToWide(server_.authToken()) +
                                    L"', writable: false, configurable: false });";
                                webView_->AddScriptToExecuteOnDocumentCreated(tokenJs.c_str(), nullptr);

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

void MainWindow::applyWebViewBackgroundColor() {
    if (!controller_) return;
    ICoreWebView2Controller2* ctrl2 = nullptr;
    if (SUCCEEDED(controller_->QueryInterface(IID_ICoreWebView2Controller2, reinterpret_cast<void**>(&ctrl2))) && ctrl2) {
        COREWEBVIEW2_COLOR bg{};
        bg.A = 255;
        if (darkMode_) {
            bg.R = 13; bg.G = 14; bg.B = 18;
        } else {
            bg.R = 251; bg.G = 248; bg.B = 254;
        }
        ctrl2->put_DefaultBackgroundColor(bg);
        ctrl2->Release();
    }
}

void MainWindow::resizeWebView() {
    if (!controller_ || !hwnd_) return;
    RECT rc{};
    GetClientRect(hwnd_, &rc);
    int cw = rc.right - rc.left;
    int ch = rc.bottom - rc.top;
    RECT bounds{};
    if (isFullscreen_ || IsZoomed(hwnd_)) {
        bounds = RECT{0, 0, cw, ch};
    } else {
        // Leave a 2–3px invisible same-color perimeter so native WM_NCHITTEST edge resizing stays responsive
        UINT dpi = GetDpiForWindow(hwnd_);
        int edge = std::max(3, static_cast<int>(3 * ((dpi > 0) ? dpi : 96) / 96));
        int topEdge = std::max(2, static_cast<int>(2 * ((dpi > 0) ? dpi : 96) / 96));
        bounds = RECT{edge, topEdge, std::max(edge, cw - edge), std::max(topEdge, ch - edge)};
    }
    if (!EqualRect(&bounds, &lastWebBounds_)) {
        lastWebBounds_ = bounds;
        controller_->put_Bounds(bounds);
    }
}

void MainWindow::scheduleResizeWebView() {
    if (!controller_ || !hwnd_) return;
    if (!inSizeMove_) {
        resizeWebView();
        return;
    }
    ULONGLONG now = GetTickCount64();
    if (now - lastResizeTick_ >= 16) {
        lastResizeTick_ = now;
        KillTimer(hwnd_, kResizeTimerId);
        resizeWebView();
    } else {
        SetTimer(hwnd_, kResizeTimerId, 16, nullptr);
    }
}

void MainWindow::notifyWindowState() {
    if (!hwnd_ || !webView_) return;
    bool maximized = (!isFullscreen_ && IsZoomed(hwnd_) != FALSE);
    std::wstring js = L"window.__feitianNativeEvent && window.__feitianNativeEvent({type:'windowStateChange',payload:{maximized:";
    js += maximized ? L"true" : L"false";
    js += L",fullscreen:";
    js += isFullscreen_ ? L"true" : L"false";
    js += L"}});";
    execScript(js);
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
    } else if (type == "checkUpdate") {
        checkForUpdates(true, true);
    } else if (type == "downloadUpdate") {
        startUpdateDownloadFromWebUI();
    } else if (type == "winMinimize") {
        if (hwnd_) ShowWindow(hwnd_, SW_MINIMIZE);
    } else if (type == "winMaximize") {
        if (hwnd_ && !isFullscreen_) ShowWindow(hwnd_, IsZoomed(hwnd_) ? SW_RESTORE : SW_MAXIMIZE);
    } else if (type == "winClose") {
        if (hwnd_) PostMessageW(hwnd_, WM_CLOSE, 0, 0);
    } else if (type == "winStartDrag") {
        if (hwnd_ && !isFullscreen_) {
            ReleaseCapture();
            SendMessageW(hwnd_, WM_NCLBUTTONDOWN, HTCAPTION, 0);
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
            resizeWebView();
            notifyWindowState();
        }
    } else {
        isFullscreen_ = false;
        SetWindowLongPtrW(hwnd_, GWL_STYLE, style | WS_OVERLAPPEDWINDOW);
        SetWindowPlacement(hwnd_, &savedPlacement_);
        SetWindowPos(hwnd_, nullptr, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOOWNERZORDER | SWP_FRAMECHANGED);
        execScript(L"window.__feitianNativeEvent && window.__feitianNativeEvent({type:'fullscreenChange',payload:false});");
        resizeWebView();
        notifyWindowState();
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
    case WM_NCCALCSIZE:
        if (wp == TRUE) {
            if (IsZoomed(hwnd_) && !isFullscreen_) {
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
        if (!isFullscreen_ && !IsZoomed(hwnd_)) {
            POINT pt{static_cast<short>(LOWORD(lp)), static_cast<short>(HIWORD(lp))};
            RECT wr{};
            GetWindowRect(hwnd_, &wr);
            UINT dpi = GetDpiForWindow(hwnd_);
            int border = std::max(4, static_cast<int>(5 * ((dpi > 0) ? dpi : 96) / 96));
            bool left = pt.x >= wr.left && pt.x < wr.left + border;
            bool right = pt.x < wr.right && pt.x >= wr.right - border;
            bool top = pt.y >= wr.top && pt.y < wr.top + border;
            bool bottom = pt.y < wr.bottom && pt.y >= wr.bottom - border;
            if (top && left) return HTTOPLEFT;
            if (top && right) return HTTOPRIGHT;
            if (bottom && left) return HTBOTTOMLEFT;
            if (bottom && right) return HTBOTTOMRIGHT;
            if (left) return HTLEFT;
            if (right) return HTRIGHT;
            if (top) return HTTOP;
            if (bottom) return HTBOTTOM;
        }
        return HTCLIENT;
    }

    case WM_ERASEBKGND: {
        HDC hdc = reinterpret_cast<HDC>(wp);
        RECT rc{};
        GetClientRect(hwnd_, &rc);
        HBRUSH br = CreateSolidBrush(darkMode_ ? RGB(13, 14, 18) : RGB(251, 248, 254));
        FillRect(hdc, &rc, br);
        DeleteObject(br);
        return 1;
    }

    case WM_ENTERSIZEMOVE:
        inSizeMove_ = true;
        return 0;

    case WM_EXITSIZEMOVE:
        inSizeMove_ = false;
        KillTimer(hwnd_, kResizeTimerId);
        lastResizeTick_ = GetTickCount64();
        resizeWebView();
        return 0;

    case WM_TIMER:
        if (wp == kResizeTimerId) {
            KillTimer(hwnd_, kResizeTimerId);
            lastResizeTick_ = GetTickCount64();
            resizeWebView();
            return 0;
        }
        return DefWindowProcW(hwnd_, msg, wp, lp);

    case WM_SIZE:
        scheduleResizeWebView();
        if (wp == SIZE_MAXIMIZED || wp == SIZE_RESTORED) {
            notifyWindowState();
        }
        return 0;

    case WM_SYSCOMMAND:
        if (isFullscreen_ && (wp & 0xFFF0) == SC_MAXIMIZE) {
            return 0;
        }
        return DefWindowProcW(hwnd_, msg, wp, lp);

    case WM_DPICHANGED: {
        auto* suggested = reinterpret_cast<const RECT*>(lp);
        if (suggested && !isFullscreen_) {
            SetWindowPos(
                hwnd_,
                nullptr,
                suggested->left,
                suggested->top,
                suggested->right - suggested->left,
                suggested->bottom - suggested->top,
                SWP_NOZORDER | SWP_NOACTIVATE
            );
        }
        resizeWebView();
        return 0;
    }

    case WM_GETMINMAXINFO: {
        auto* mmi = reinterpret_cast<MINMAXINFO*>(lp);
        UINT dpi = GetDpiForWindow(hwnd_);
        float scale = (dpi > 0) ? (static_cast<float>(dpi) / 96.0f) : 1.0f;
        MONITORINFO mi{};
        mi.cbSize = sizeof(mi);
        RECT work{};
        if (GetMonitorInfoW(MonitorFromWindow(hwnd_, MONITOR_DEFAULTTONEAREST), &mi)) {
            work = mi.rcWork;
            mmi->ptMaxPosition.x = mi.rcWork.left - mi.rcMonitor.left;
            mmi->ptMaxPosition.y = mi.rcWork.top - mi.rcMonitor.top;
            mmi->ptMaxSize.x = mi.rcWork.right - mi.rcWork.left;
            mmi->ptMaxSize.y = mi.rcWork.bottom - mi.rcWork.top;
        } else {
            SystemParametersInfoW(SPI_GETWORKAREA, 0, &work, 0);
        }
        mmi->ptMinTrackSize.x = std::min<LONG>(static_cast<LONG>(860 * scale), std::max<LONG>(640, work.right - work.left));
        mmi->ptMinTrackSize.y = std::min<LONG>(static_cast<LONG>(580 * scale), std::max<LONG>(480, work.bottom - work.top));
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
