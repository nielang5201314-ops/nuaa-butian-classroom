#pragma once

#include <functional>
#include <string>

namespace ft {

struct VideoResolutionInfo {
    bool valid = false;
    std::string resolution; // e.g. "960×540"
    std::string label;      // e.g. "1080P" | "720P" | "540P" | "480P"
};

using TranscodeProgressFn = std::function<void(double ratio)>;

VideoResolutionInfo inspectVideoResolution(const std::wstring& filePath);
bool hasAudioTrack(const std::wstring& filePath);

// Lossless compressed-stream muxing (e.g. PPT video + teacher audio track)
bool muxVideoWithAudio(
    const std::wstring& videoPath,
    const std::wstring& audioSourcePath,
    const std::wstring& destPath,
    TranscodeProgressFn onProgress = nullptr
);

// Hardware-accelerated Media Foundation H.264/AAC transcoder.
// If optionalAudioPath is non-empty and videoPath lacks an audio track, muxes it in.
// quality: "original" | "720p" | "540p" | "480p"
bool transcodeVideo(
    const std::wstring& videoPath,
    const std::wstring& optionalAudioPath,
    const std::wstring& destPath,
    const std::string& quality,
    TranscodeProgressFn onProgress = nullptr
);

} // namespace ft
