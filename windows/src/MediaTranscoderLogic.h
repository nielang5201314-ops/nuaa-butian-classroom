#pragma once

#include <algorithm>
#include <cmath>
#include <cstdint>
#include <string>

namespace ft {

// Pure decision helpers for Windows Media Foundation transcoding/muxing (unit-tested on host).
inline bool shouldFinalizeTranscode(
    bool videoEof,
    bool audioEof,
    bool audioExpected,
    bool cancelled,
    bool readError,
    bool writeError,
    int64_t videoSamplesWritten,
    int64_t audioSamplesWritten
) {
    if (cancelled || readError || writeError) return false;
    if (!videoEof || videoSamplesWritten <= 0) return false;
    if (audioExpected) {
        if (!audioEof || audioSamplesWritten <= 0) return false;
    }
    return true;
}

inline bool isTranscodeDurationConsistent(
    double inputDurationSec,
    double outputDurationSec,
    std::string& outReason
) {
    if (!std::isfinite(outputDurationSec) || outputDurationSec <= 0.5) {
        outReason = "输出视频时长异常过短";
        return false;
    }
    if (std::isfinite(inputDurationSec) && inputDurationSec > 1.0) {
        // Container rounding must not hide minutes of missing footage in long lectures.
        double tolerance = std::clamp(inputDurationSec * 0.05, 2.0, 3.0);
        double minExpected = std::max(0.5, inputDurationSec - tolerance);
        if (outputDurationSec < minExpected) {
            outReason = "输出视频时长明显短于源文件（可能转码中断）";
            return false;
        }
    }
    outReason.clear();
    return true;
}

} // namespace ft
