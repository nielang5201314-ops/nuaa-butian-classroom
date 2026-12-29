#include <windows.h>
#include <commctrl.h>
#include <objbase.h>
#include <shellapi.h>
#include <string>

#include "Common.h"
#include "MainWindow.h"

int WINAPI wWinMain(HINSTANCE, HINSTANCE, PWSTR cmdLine, int) {
    // Enable Per-Monitor V2 DPI awareness on Windows 10/11
    SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);

    // Single-instance mutex
    HANDLE hMutex = CreateMutexW(nullptr, TRUE, L"Local\\ButianCloudClassroomSingleton");
    if (GetLastError() == ERROR_ALREADY_EXISTS) {
        HWND existing = FindWindowW(ft::MainWindow::className(), nullptr);
        if (existing) {
            if (IsIconic(existing)) ShowWindow(existing, SW_RESTORE);
            SetForegroundWindow(existing);
        }
        if (hMutex) CloseHandle(hMutex);
        return 0;
    }

    CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED);
    INITCOMMONCONTROLSEX icc{sizeof(icc), ICC_STANDARD_CLASSES};
    InitCommonControlsEx(&icc);

    std::wstring startQuery;
    wchar_t envBuf[512]{};
    if (GetEnvironmentVariableW(L"FEITIAN_START_QUERY", envBuf, ARRAYSIZE(envBuf)) > 0) {
        startQuery = envBuf;
    } else if (cmdLine && wcsstr(cmdLine, L"--demo") != nullptr) {
        startQuery = L"demo=1";
    }

    int exitCode = 0;
    {
        ft::MainWindow win(startQuery);
        if (win.createAndShow()) {
            exitCode = ft::MainWindow::runMessageLoop();
        } else {
            exitCode = 1;
        }
    }

    CoUninitialize();
    if (hMutex) {
        ReleaseMutex(hMutex);
        CloseHandle(hMutex);
    }
    return exitCode;
}
