#pragma once

#include <windows.h>
#include <objbase.h>
#include <atomic>
#include <functional>
#include <string>
#include <utility>
#include "WebView2.h"

namespace ft {

// Map WebView2 handler interfaces to their extern "C" IID symbols (MinGW lacks __CRT_UUID_DECL for WebView2.h)
template <typename T>
inline const IID& webviewInterfaceIid();

#define FT_MAP_WV2_IID(IFACE) \
    template <> inline const IID& webviewInterfaceIid<IFACE>() { return IID_##IFACE; }

FT_MAP_WV2_IID(ICoreWebView2CreateCoreWebView2EnvironmentCompletedHandler)
FT_MAP_WV2_IID(ICoreWebView2CreateCoreWebView2ControllerCompletedHandler)
FT_MAP_WV2_IID(ICoreWebView2NewWindowRequestedEventHandler)
FT_MAP_WV2_IID(ICoreWebView2NavigationCompletedEventHandler)
FT_MAP_WV2_IID(ICoreWebView2GetCookiesCompletedHandler)
FT_MAP_WV2_IID(ICoreWebView2WebMessageReceivedEventHandler)
FT_MAP_WV2_IID(ICoreWebView2DocumentTitleChangedEventHandler)
FT_MAP_WV2_IID(ICoreWebView2AcceleratorKeyPressedEventHandler)
FT_MAP_WV2_IID(ICoreWebView2PrintToPdfCompletedHandler)

#undef FT_MAP_WV2_IID

// Pure C++17 COM callback template (no WRL/WIL required; works on MinGW & MSVC)
template <typename Interface, typename... Args>
class ComCallback : public Interface {
public:
    using Fn = std::function<HRESULT(Args...)>;

    explicit ComCallback(Fn fn) : refCount_(1), fn_(std::move(fn)) {}
    virtual ~ComCallback() = default;

    HRESULT STDMETHODCALLTYPE QueryInterface(REFIID riid, void** ppv) override {
        if (!ppv) return E_POINTER;
        if (riid == IID_IUnknown || riid == webviewInterfaceIid<Interface>()) {
            *ppv = static_cast<Interface*>(this);
            AddRef();
            return S_OK;
        }
        *ppv = nullptr;
        return E_NOINTERFACE;
    }

    ULONG STDMETHODCALLTYPE AddRef() override {
        return static_cast<ULONG>(++refCount_);
    }

    ULONG STDMETHODCALLTYPE Release() override {
        ULONG c = static_cast<ULONG>(--refCount_);
        if (c == 0) delete this;
        return c;
    }

    HRESULT STDMETHODCALLTYPE Invoke(Args... args) override {
        return fn_ ? fn_(args...) : S_OK;
    }

private:
    std::atomic<LONG> refCount_;
    Fn fn_;
};

// Minimal RAII wrapper for COM objects (takes ownership of initial refcount=1 without AddRef)
template <typename T>
class ComPtr {
public:
    ComPtr() = default;
    explicit ComPtr(T* ptr) : ptr_(ptr) {}
    ~ComPtr() { reset(); }

    ComPtr(const ComPtr&) = delete;
    ComPtr& operator=(const ComPtr&) = delete;

    ComPtr(ComPtr&& other) noexcept : ptr_(other.ptr_) { other.ptr_ = nullptr; }
    ComPtr& operator=(ComPtr&& other) noexcept {
        if (this != &other) {
            reset();
            ptr_ = other.ptr_;
            other.ptr_ = nullptr;
        }
        return *this;
    }

    T* get() const { return ptr_; }
    void reset(T* p = nullptr) {
        if (ptr_) ptr_->Release();
        ptr_ = p;
    }

private:
    T* ptr_ = nullptr;
};

template <typename Interface, typename... Args, typename Callable>
ComPtr<Interface> makeCallback(Callable&& fn) {
    return ComPtr<Interface>(new ComCallback<Interface, Args...>(std::function<HRESULT(Args...)>(std::forward<Callable>(fn))));
}

// Minimal ICoreWebView2EnvironmentOptions implementation enabling media autoplay
class WebView2EnvOptions : public ICoreWebView2EnvironmentOptions {
public:
    explicit WebView2EnvOptions(std::wstring browserArgs)
        : refCount_(1), browserArgs_(std::move(browserArgs)) {}
    virtual ~WebView2EnvOptions() = default;

    HRESULT STDMETHODCALLTYPE QueryInterface(REFIID riid, void** ppv) override {
        if (!ppv) return E_POINTER;
        if (riid == IID_IUnknown || riid == IID_ICoreWebView2EnvironmentOptions) {
            *ppv = static_cast<ICoreWebView2EnvironmentOptions*>(this);
            AddRef();
            return S_OK;
        }
        *ppv = nullptr;
        return E_NOINTERFACE;
    }
    ULONG STDMETHODCALLTYPE AddRef() override { return static_cast<ULONG>(++refCount_); }
    ULONG STDMETHODCALLTYPE Release() override {
        ULONG c = static_cast<ULONG>(--refCount_);
        if (c == 0) delete this;
        return c;
    }

    HRESULT STDMETHODCALLTYPE get_AdditionalBrowserArguments(LPWSTR* value) override {
        if (!value) return E_POINTER;
        size_t bytes = (browserArgs_.size() + 1) * sizeof(wchar_t);
        *value = static_cast<LPWSTR>(CoTaskMemAlloc(bytes));
        if (!*value) return E_OUTOFMEMORY;
        memcpy(*value, browserArgs_.c_str(), bytes);
        return S_OK;
    }
    HRESULT STDMETHODCALLTYPE put_AdditionalBrowserArguments(LPCWSTR value) override {
        browserArgs_ = value ? value : L"";
        return S_OK;
    }
    HRESULT STDMETHODCALLTYPE get_Language(LPWSTR* value) override {
        if (!value) return E_POINTER;
        *value = static_cast<LPWSTR>(CoTaskMemAlloc(sizeof(wchar_t)));
        if (!*value) return E_OUTOFMEMORY;
        **value = L'\0';
        return S_OK;
    }
    HRESULT STDMETHODCALLTYPE put_Language(LPCWSTR) override { return S_OK; }
    HRESULT STDMETHODCALLTYPE get_TargetCompatibleBrowserVersion(LPWSTR* value) override {
        if (!value) return E_POINTER;
        const wchar_t* v = L"100.0.1185.39";
        size_t bytes = (wcslen(v) + 1) * sizeof(wchar_t);
        *value = static_cast<LPWSTR>(CoTaskMemAlloc(bytes));
        if (!*value) return E_OUTOFMEMORY;
        memcpy(*value, v, bytes);
        return S_OK;
    }
    HRESULT STDMETHODCALLTYPE put_TargetCompatibleBrowserVersion(LPCWSTR) override { return S_OK; }
    HRESULT STDMETHODCALLTYPE get_AllowSingleSignOnUsingOSPrimaryAccount(BOOL* value) override {
        if (!value) return E_POINTER;
        *value = FALSE;
        return S_OK;
    }
    HRESULT STDMETHODCALLTYPE put_AllowSingleSignOnUsingOSPrimaryAccount(BOOL) override { return S_OK; }

private:
    std::atomic<LONG> refCount_;
    std::wstring browserArgs_;
};

// Dynamic loader for WebView2Loader.dll (avoids needing MSVC import lib in MinGW)
using FnCreateCoreWebView2EnvironmentWithOptions = HRESULT(STDAPICALLTYPE*)(
    PCWSTR browserExecutableFolder,
    PCWSTR userDataFolder,
    ICoreWebView2EnvironmentOptions* environmentOptions,
    ICoreWebView2CreateCoreWebView2EnvironmentCompletedHandler* environmentCreatedHandler
);

inline FnCreateCoreWebView2EnvironmentWithOptions loadWebView2CreateFn(const std::wstring& exeDir) {
    static FnCreateCoreWebView2EnvironmentWithOptions cached = nullptr;
    if (cached) return cached;
    std::wstring dllPath = exeDir + L"\\WebView2Loader.dll";
    HMODULE mod = LoadLibraryW(dllPath.c_str());
    if (!mod) mod = LoadLibraryW(L"WebView2Loader.dll");
    if (!mod) return nullptr;
    FARPROC proc = GetProcAddress(mod, "CreateCoreWebView2EnvironmentWithOptions");
    cached = reinterpret_cast<FnCreateCoreWebView2EnvironmentWithOptions>(reinterpret_cast<void*>(proc));
    return cached;
}

} // namespace ft
