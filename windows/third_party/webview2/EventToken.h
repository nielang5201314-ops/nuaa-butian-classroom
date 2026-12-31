#pragma once

// MinGW does not ship the Windows SDK's eventtoken.h. WebView2.h only needs
// the ABI-compatible token layout used by the COM event accessors.
typedef struct EventRegistrationToken {
    __int64 value;
} EventRegistrationToken;
