#include "MediaTranscoder.h"
#include "MediaTranscoderLogic.h"
#include "Common.h"

#include <mfapi.h>
#include <mfidl.h>
#include <mfreadwrite.h>
#include <mferror.h>
#include <codecapi.h>
#include <propvarutil.h>
#include <algorithm>
#include <cmath>
#include <mutex>

namespace ft {

namespace {

template <typename T>
void safeRelease(T*& p) {
    if (p) {
        p->Release();
        p = nullptr;
    }
}

struct ComMfScope {
    bool comOwned = false;
    bool mfOwned = false;

    ComMfScope() {
        HRESULT hr = CoInitializeEx(nullptr, COINIT_MULTITHREADED);
        if (SUCCEEDED(hr)) {
            comOwned = true;
        }
        hr = MFStartup(MF_VERSION, MFSTARTUP_NOSOCKET);
        if (SUCCEEDED(hr)) {
            mfOwned = true;
        }
    }

    ~ComMfScope() {
        if (mfOwned) MFShutdown();
        if (comOwned) CoUninitialize();
    }
};

static int targetShortSide(const std::string& quality) {
    if (quality == "480p") return 480;
    if (quality == "540p") return 540;
    if (quality == "720p") return 720;
    return 0;
}

static UINT32 targetVideoBitrate(const std::string& quality, UINT32 sourceBitrate) {
    double src = static_cast<double>(sourceBitrate);
    if (quality == "480p") {
        double base = src > 0 ? src * 0.45 : 400000.0;
        return static_cast<UINT32>(std::min(400000.0, std::max(220000.0, base)));
    }
    if (quality == "540p") {
        double base = src > 0 ? src * 0.55 : 580000.0;
        return static_cast<UINT32>(std::min(580000.0, std::max(300000.0, base)));
    }
    double base = src > 0 ? src * 0.65 : 950000.0;
    return static_cast<UINT32>(std::min(950000.0, std::max(450000.0, base)));
}

static UINT32 evenUint(double val) {
    int n = std::max(2, static_cast<int>(std::llround(val)));
    return static_cast<UINT32>(n % 2 == 0 ? n : n - 1);
}

static double getDurationSeconds(IMFSourceReader* reader) {
    PROPVARIANT var;
    PropVariantInit(&var);
    double sec = 0.0;
    if (SUCCEEDED(reader->GetPresentationAttribute(MF_SOURCE_READER_MEDIASOURCE, MF_PD_DURATION, &var))) {
        if (var.vt == VT_UI8) {
            sec = static_cast<double>(var.uhVal.QuadPart) / 10000000.0;
        } else if (var.vt == VT_I8) {
            sec = static_cast<double>(var.hVal.QuadPart) / 10000000.0;
        }
        PropVariantClear(&var);
    }
    return sec;
}

static bool copyMediaTypeAttr(IMFMediaType* dst, IMFMediaType* src, REFGUID key) {
    PROPVARIANT var;
    PropVariantInit(&var);
    HRESULT hr = src->GetItem(key, &var);
    if (SUCCEEDED(hr)) {
        hr = dst->SetItem(key, var);
        PropVariantClear(&var);
        return SUCCEEDED(hr);
    }
    return false;
}

} // namespace

VideoResolutionInfo inspectVideoResolution(const std::wstring& filePath) {
    VideoResolutionInfo info;
    ComMfScope scope;
    if (!scope.mfOwned) return info;

    IMFSourceReader* reader = nullptr;
    if (FAILED(MFCreateSourceReaderFromURL(filePath.c_str(), nullptr, &reader)) || !reader) {
        return info;
    }

    IMFMediaType* type = nullptr;
    if (SUCCEEDED(reader->GetNativeMediaType(MF_SOURCE_READER_FIRST_VIDEO_STREAM, 0, &type)) && type) {
        UINT32 w = 0, h = 0;
        if (SUCCEEDED(MFGetAttributeSize(type, MF_MT_FRAME_SIZE, &w, &h)) && w > 0 && h > 0) {
            UINT32 shortSide = std::min(w, h);
            info.valid = true;
            info.resolution = std::to_string(w) + "\xC3\x97" + std::to_string(h); // "W×H" UTF-8
            if (shortSide >= 1000) info.label = "1080P";
            else if (shortSide >= 700) info.label = "720P";
            else if (shortSide >= 500) info.label = "540P";
            else info.label = std::to_string(shortSide) + "P";
        }
        safeRelease(type);
    }
    safeRelease(reader);
    return info;
}

VideoResolutionInfo validateVideoFile(const std::wstring& filePath) {
    VideoResolutionInfo info;
    int64_t fSize = getFileSize(filePath);
    if (fSize < 4096) {
        info.error = "视频文件为空或过小，无法播放";
        return info;
    }
    if (isTextOrHtmlFileHeader(filePath)) {
        info.error = "文件内容为网页或错误响应，不是有效视频";
        return info;
    }

    ComMfScope scope;
    if (!scope.mfOwned) {
        info.error = "Media Foundation 初始化失败";
        return info;
    }

    IMFSourceReader* reader = nullptr;
    if (FAILED(MFCreateSourceReaderFromURL(filePath.c_str(), nullptr, &reader)) || !reader) {
        info.error = "无法解析视频容器，文件可能已损坏";
        return info;
    }

    IMFMediaType* vType = nullptr;
    if (FAILED(reader->GetNativeMediaType(MF_SOURCE_READER_FIRST_VIDEO_STREAM, 0, &vType)) || !vType) {
        safeRelease(reader);
        info.error = "未检测到有效视频轨道";
        return info;
    }

    UINT32 w = 0, h = 0;
    if (FAILED(MFGetAttributeSize(vType, MF_MT_FRAME_SIZE, &w, &h)) || w == 0 || h == 0) {
        safeRelease(vType);
        safeRelease(reader);
        info.error = "视频分辨率元数据异常";
        return info;
    }

    double durationSec = getDurationSeconds(reader);
    if (!(durationSec > 0.5)) {
        safeRelease(vType);
        safeRelease(reader);
        info.error = "视频时长异常";
        return info;
    }

    // Actually read at least 1 compressed video sample to verify stream readability
    reader->SetStreamSelection(MF_SOURCE_READER_ALL_STREAMS, FALSE);
    reader->SetStreamSelection(MF_SOURCE_READER_FIRST_VIDEO_STREAM, TRUE);
    DWORD streamIdx = 0, flags = 0;
    LONGLONG ts = 0;
    IMFSample* sample = nullptr;
    HRESULT rhr = reader->ReadSample(MF_SOURCE_READER_FIRST_VIDEO_STREAM, 0, &streamIdx, &flags, &ts, &sample);
    bool gotSample = SUCCEEDED(rhr) && sample != nullptr;
    safeRelease(sample);
    if (!gotSample) {
        safeRelease(vType);
        safeRelease(reader);
        info.error = "未能读取到有效视频帧";
        return info;
    }

    IMFMediaType* aType = nullptr;
    info.hasAudio = SUCCEEDED(reader->GetNativeMediaType(MF_SOURCE_READER_FIRST_AUDIO_STREAM, 0, &aType)) && aType != nullptr;
    safeRelease(aType);

    UINT32 shortSide = std::min(w, h);
    info.valid = true;
    info.durationSec = durationSec;
    info.resolution = std::to_string(w) + "\xC3\x97" + std::to_string(h);
    if (shortSide >= 1000) info.label = "1080P";
    else if (shortSide >= 700) info.label = "720P";
    else if (shortSide >= 500) info.label = "540P";
    else info.label = std::to_string(shortSide) + "P";

    safeRelease(vType);
    safeRelease(reader);
    return info;
}

bool hasAudioTrack(const std::wstring& filePath) {
    ComMfScope scope;
    if (!scope.mfOwned) return false;

    IMFSourceReader* reader = nullptr;
    if (FAILED(MFCreateSourceReaderFromURL(filePath.c_str(), nullptr, &reader)) || !reader) {
        return false;
    }
    IMFMediaType* type = nullptr;
    HRESULT hr = reader->GetNativeMediaType(MF_SOURCE_READER_FIRST_AUDIO_STREAM, 0, &type);
    safeRelease(type);
    safeRelease(reader);
    return SUCCEEDED(hr);
}

bool muxVideoWithAudio(
    const std::wstring& videoPath,
    const std::wstring& audioSourcePath,
    const std::wstring& destPath,
    TranscodeProgressFn onProgress,
    TranscodeCancelFn isCancelled
) {
    ComMfScope scope;
    if (!scope.mfOwned) return false;

    IMFSourceReader* vReader = nullptr;
    IMFSourceReader* aReader = nullptr;
    IMFSinkWriter* writer = nullptr;
    IMFAttributes* writerAttrs = nullptr;
    IMFMediaType* vNative = nullptr;
    IMFMediaType* aNative = nullptr;
    bool ok = false;

    do {
        if (isCancelled && isCancelled()) break;
        if (FAILED(MFCreateSourceReaderFromURL(videoPath.c_str(), nullptr, &vReader))) break;
        if (FAILED(MFCreateSourceReaderFromURL(audioSourcePath.c_str(), nullptr, &aReader))) break;
        if (FAILED(vReader->GetNativeMediaType(MF_SOURCE_READER_FIRST_VIDEO_STREAM, 0, &vNative))) break;
        bool hasSrcAudio = SUCCEEDED(aReader->GetNativeMediaType(MF_SOURCE_READER_FIRST_AUDIO_STREAM, 0, &aNative));
        if (!hasSrcAudio || !aNative) break; // Caller requested audio muxing; fail honestly if missing

        vReader->SetStreamSelection(MF_SOURCE_READER_ALL_STREAMS, FALSE);
        vReader->SetStreamSelection(MF_SOURCE_READER_FIRST_VIDEO_STREAM, TRUE);
        vReader->SetCurrentMediaType(MF_SOURCE_READER_FIRST_VIDEO_STREAM, nullptr, vNative);

        aReader->SetStreamSelection(MF_SOURCE_READER_ALL_STREAMS, FALSE);
        aReader->SetStreamSelection(MF_SOURCE_READER_FIRST_AUDIO_STREAM, TRUE);
        aReader->SetCurrentMediaType(MF_SOURCE_READER_FIRST_AUDIO_STREAM, nullptr, aNative);

        DeleteFileW(destPath.c_str());
        MFCreateAttributes(&writerAttrs, 2);
        if (writerAttrs) {
            // Keep the sink writer throttled so encoder backpressure is
            // applied. Disabling throttling lets samples accumulate in
            // memory when the encoder or disk falls behind.
            writerAttrs->SetUINT32(MF_SINK_WRITER_DISABLE_THROTTLING, FALSE);
            writerAttrs->SetGUID(MF_TRANSCODE_CONTAINERTYPE, MFTranscodeContainerType_MPEG4);
        }
        if (FAILED(MFCreateSinkWriterFromURL(destPath.c_str(), nullptr, writerAttrs, &writer))) break;

        DWORD vOutIdx = 0;
        if (FAILED(writer->AddStream(vNative, &vOutIdx))) break;
        if (FAILED(writer->SetInputMediaType(vOutIdx, vNative, nullptr))) break;

        DWORD aOutIdx = 0;
        if (FAILED(writer->AddStream(aNative, &aOutIdx)) ||
            FAILED(writer->SetInputMediaType(aOutIdx, aNative, nullptr))) {
            break;
        }

        if (FAILED(writer->BeginWriting())) break;

        double rawInputDur = getDurationSeconds(vReader);
        double durationSec = std::max(1.0, rawInputDur);
        int64_t duration100ns = static_cast<int64_t>(durationSec * 10000000.0);
        int64_t lastReported = 0;

        bool vEof = false;
        bool readError = false;
        bool writeError = false;
        int64_t videoSamples = 0;
        int64_t audioSamples = 0;
        while (!vEof) {
            if (isCancelled && isCancelled()) break;
            DWORD streamIdx = 0, flags = 0;
            LONGLONG ts = 0;
            IMFSample* sample = nullptr;
            HRESULT hr = vReader->ReadSample(MF_SOURCE_READER_FIRST_VIDEO_STREAM, 0, &streamIdx, &flags, &ts, &sample);
            if (FAILED(hr) || (flags & MF_SOURCE_READERF_ERROR)) {
                readError = true;
                safeRelease(sample);
                break;
            }
            if (flags & MF_SOURCE_READERF_ENDOFSTREAM) {
                vEof = true;
                safeRelease(sample);
                break;
            }
            if (sample) {
                if (FAILED(writer->WriteSample(vOutIdx, sample))) {
                    writeError = true;
                    safeRelease(sample);
                    break;
                }
                ++videoSamples;
                safeRelease(sample);
                if (onProgress && ts - lastReported > 5000000LL) {
                    lastReported = ts;
                    double r = std::min(1.0, std::max(0.0, static_cast<double>(ts) / duration100ns));
                    onProgress(r * 0.75);
                }
            }
        }

        if (!vEof || readError || writeError || (isCancelled && isCancelled())) break;

        bool aEof = false;
        while (!aEof) {
            if (isCancelled && isCancelled()) break;
            DWORD streamIdx = 0, flags = 0;
            LONGLONG ts = 0;
            IMFSample* sample = nullptr;
            HRESULT hr = aReader->ReadSample(MF_SOURCE_READER_FIRST_AUDIO_STREAM, 0, &streamIdx, &flags, &ts, &sample);
            if (FAILED(hr) || (flags & MF_SOURCE_READERF_ERROR)) {
                readError = true;
                safeRelease(sample);
                break;
            }
            if (flags & MF_SOURCE_READERF_ENDOFSTREAM) {
                aEof = true;
                safeRelease(sample);
                break;
            }
            if (rawInputDur > 0 && ts > duration100ns + 20000000LL) {
                aEof = true;
                safeRelease(sample);
                break;
            }
            if (sample) {
                if (FAILED(writer->WriteSample(aOutIdx, sample))) {
                    writeError = true;
                    safeRelease(sample);
                    break;
                }
                ++audioSamples;
                safeRelease(sample);
            }
        }

        bool cancelled = (isCancelled && isCancelled());
        if (!shouldFinalizeTranscode(vEof, aEof, true, cancelled, readError, writeError, videoSamples, audioSamples)) {
            break;
        }

        if (SUCCEEDED(writer->Finalize())) {
            safeRelease(writer);
            VideoResolutionInfo outInfo = validateVideoFile(destPath);
            std::string durErr;
            if (outInfo.valid && outInfo.hasAudio && isTranscodeDurationConsistent(rawInputDur, outInfo.durationSec, durErr)) {
                ok = true;
                if (onProgress) onProgress(1.0);
            }
        }
    } while (false);

    safeRelease(vNative);
    safeRelease(aNative);
    safeRelease(writerAttrs);
    safeRelease(writer);
    safeRelease(aReader);
    safeRelease(vReader);
    if (!ok) DeleteFileW(destPath.c_str());
    return ok;
}

bool transcodeVideo(
    const std::wstring& videoPath,
    const std::wstring& optionalAudioPath,
    const std::wstring& destPath,
    const std::string& quality,
    TranscodeProgressFn onProgress,
    TranscodeCancelFn isCancelled
) {
    int maxShort = targetShortSide(quality);
    bool useSeparateAudio = !optionalAudioPath.empty() && fileExists(optionalAudioPath) && !hasAudioTrack(videoPath) && hasAudioTrack(optionalAudioPath);

    if (maxShort <= 0) {
        if (isCancelled && isCancelled()) return false;
        if (useSeparateAudio) {
            return muxVideoWithAudio(videoPath, optionalAudioPath, destPath, onProgress, isCancelled);
        }
        DeleteFileW(destPath.c_str());
        // Copy non-destructively so raw .part remains intact for retry if staging validation fails
        return CopyFileW(videoPath.c_str(), destPath.c_str(), FALSE) != FALSE;
    }

    ComMfScope scope;
    if (!scope.mfOwned) return false;

    IMFAttributes* readerAttrs = nullptr;
    IMFAttributes* writerAttrs = nullptr;
    IMFSourceReader* vReader = nullptr;
    IMFSourceReader* aReader = nullptr;
    IMFSinkWriter* writer = nullptr;
    IMFMediaType* vNative = nullptr;
    IMFMediaType* vDec = nullptr;
    IMFMediaType* vEnc = nullptr;
    IMFMediaType* aNative = nullptr;
    IMFMediaType* aDec = nullptr;
    IMFMediaType* aEnc = nullptr;
    bool ok = false;

    do {
        MFCreateAttributes(&readerAttrs, 2);
        if (readerAttrs) {
            readerAttrs->SetUINT32(MF_READWRITE_ENABLE_HARDWARE_TRANSFORMS, TRUE);
            readerAttrs->SetUINT32(MF_SOURCE_READER_ENABLE_VIDEO_PROCESSING, TRUE);
        }
        if (FAILED(MFCreateSourceReaderFromURL(videoPath.c_str(), readerAttrs, &vReader))) break;
        if (FAILED(vReader->GetNativeMediaType(MF_SOURCE_READER_FIRST_VIDEO_STREAM, 0, &vNative))) break;

        UINT32 srcW = 0, srcH = 0;
        if (FAILED(MFGetAttributeSize(vNative, MF_MT_FRAME_SIZE, &srcW, &srcH)) || srcW == 0 || srcH == 0) break;

        UINT32 curShort = std::min(srcW, srcH);
        double scale = curShort > static_cast<UINT32>(maxShort) ? static_cast<double>(maxShort) / static_cast<double>(curShort) : 1.0;
        UINT32 outW = evenUint(srcW * scale);
        UINT32 outH = evenUint(srcH * scale);

        UINT32 srcBitrate = 0;
        vNative->GetUINT32(MF_MT_AVG_BITRATE, &srcBitrate);
        UINT32 outBitrate = targetVideoBitrate(quality, srcBitrate);

        UINT32 fpsNum = 25, fpsDen = 1;
        MFGetAttributeRatio(vNative, MF_MT_FRAME_RATE, &fpsNum, &fpsDen);
        if (fpsNum == 0 || fpsDen == 0) {
            fpsNum = 25;
            fpsDen = 1;
        }

        // Configure decoder output to NV12
        if (FAILED(MFCreateMediaType(&vDec))) break;
        vDec->SetGUID(MF_MT_MAJOR_TYPE, MFMediaType_Video);
        vDec->SetGUID(MF_MT_SUBTYPE, MFVideoFormat_NV12);
        MFSetAttributeSize(vDec, MF_MT_FRAME_SIZE, outW, outH);
        MFSetAttributeRatio(vDec, MF_MT_FRAME_RATE, fpsNum, fpsDen);
        MFSetAttributeRatio(vDec, MF_MT_PIXEL_ASPECT_RATIO, 1, 1);

        vReader->SetStreamSelection(MF_SOURCE_READER_ALL_STREAMS, FALSE);
        vReader->SetStreamSelection(MF_SOURCE_READER_FIRST_VIDEO_STREAM, TRUE);
        if (FAILED(vReader->SetCurrentMediaType(MF_SOURCE_READER_FIRST_VIDEO_STREAM, nullptr, vDec))) {
            // Try decoding at native size if video processor rejects scaling
            MFSetAttributeSize(vDec, MF_MT_FRAME_SIZE, srcW, srcH);
            outW = evenUint(srcW);
            outH = evenUint(srcH);
            if (FAILED(vReader->SetCurrentMediaType(MF_SOURCE_READER_FIRST_VIDEO_STREAM, nullptr, vDec))) break;
        }

        // Audio source: either separate audio file or embedded track in videoPath
        IMFSourceReader* audioSrcReader = nullptr;
        if (useSeparateAudio) {
            if (SUCCEEDED(MFCreateSourceReaderFromURL(optionalAudioPath.c_str(), readerAttrs, &aReader)) && aReader) {
                if (SUCCEEDED(aReader->GetNativeMediaType(MF_SOURCE_READER_FIRST_AUDIO_STREAM, 0, &aNative))) {
                    audioSrcReader = aReader;
                }
            }
        } else {
            if (SUCCEEDED(vReader->GetNativeMediaType(MF_SOURCE_READER_FIRST_AUDIO_STREAM, 0, &aNative))) {
                audioSrcReader = vReader;
            }
        }

        bool writeAudio = false;
        if (audioSrcReader && aNative) {
            if (SUCCEEDED(MFCreateMediaType(&aDec))) {
                aDec->SetGUID(MF_MT_MAJOR_TYPE, MFMediaType_Audio);
                aDec->SetGUID(MF_MT_SUBTYPE, MFAudioFormat_PCM);
                audioSrcReader->SetStreamSelection(MF_SOURCE_READER_FIRST_AUDIO_STREAM, TRUE);
                if (SUCCEEDED(audioSrcReader->SetCurrentMediaType(MF_SOURCE_READER_FIRST_AUDIO_STREAM, nullptr, aDec))) {
                    UINT32 sr = 44100;
                    UINT32 ch = (quality == "720p") ? 2 : 1;
                    UINT32 bps = (quality == "720p") ? 12000 : 8000; // bytes/sec -> 96k / 64k
                    // Refresh resolved PCM format
                    IMFMediaType* actualPcm = nullptr;
                    if (SUCCEEDED(audioSrcReader->GetCurrentMediaType(MF_SOURCE_READER_FIRST_AUDIO_STREAM, &actualPcm)) && actualPcm) {
                        actualPcm->GetUINT32(MF_MT_AUDIO_SAMPLES_PER_SECOND, &sr);
                        actualPcm->GetUINT32(MF_MT_AUDIO_NUM_CHANNELS, &ch);
                        safeRelease(actualPcm);
                    }
                    if (SUCCEEDED(MFCreateMediaType(&aEnc))) {
                        aEnc->SetGUID(MF_MT_MAJOR_TYPE, MFMediaType_Audio);
                        aEnc->SetGUID(MF_MT_SUBTYPE, MFAudioFormat_AAC);
                        aEnc->SetUINT32(MF_MT_AUDIO_BITS_PER_SAMPLE, 16);
                        aEnc->SetUINT32(MF_MT_AUDIO_SAMPLES_PER_SECOND, sr > 0 ? sr : 44100);
                        aEnc->SetUINT32(MF_MT_AUDIO_NUM_CHANNELS, ch > 0 ? std::min<UINT32>(ch, 2) : 2);
                        aEnc->SetUINT32(MF_MT_AUDIO_AVG_BYTES_PER_SECOND, bps);
                        writeAudio = true;
                    }
                }
            }
        }

        // H.264 encoder output type
        if (FAILED(MFCreateMediaType(&vEnc))) break;
        vEnc->SetGUID(MF_MT_MAJOR_TYPE, MFMediaType_Video);
        vEnc->SetGUID(MF_MT_SUBTYPE, MFVideoFormat_H264);
        vEnc->SetUINT32(MF_MT_AVG_BITRATE, outBitrate);
        vEnc->SetUINT32(MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive);
        MFSetAttributeSize(vEnc, MF_MT_FRAME_SIZE, outW, outH);
        MFSetAttributeRatio(vEnc, MF_MT_FRAME_RATE, fpsNum, fpsDen);
        MFSetAttributeRatio(vEnc, MF_MT_PIXEL_ASPECT_RATIO, 1, 1);
        copyMediaTypeAttr(vEnc, vDec, MF_MT_VIDEO_CHROMA_SITING);

        DeleteFileW(destPath.c_str());
        MFCreateAttributes(&writerAttrs, 3);
        if (writerAttrs) {
            writerAttrs->SetUINT32(MF_READWRITE_ENABLE_HARDWARE_TRANSFORMS, TRUE);
            // Apply encoder backpressure instead of allowing an unbounded
            // in-memory queue during long transcodes.
            writerAttrs->SetUINT32(MF_SINK_WRITER_DISABLE_THROTTLING, FALSE);
            writerAttrs->SetGUID(MF_TRANSCODE_CONTAINERTYPE, MFTranscodeContainerType_MPEG4);
        }
        if (FAILED(MFCreateSinkWriterFromURL(destPath.c_str(), nullptr, writerAttrs, &writer))) break;

        DWORD vOutIdx = 0;
        if (FAILED(writer->AddStream(vEnc, &vOutIdx))) break;
        if (FAILED(writer->SetInputMediaType(vOutIdx, vDec, nullptr))) break;

        DWORD aOutIdx = 0;
        if (writeAudio && aEnc) {
            IMFMediaType* actualPcm = nullptr;
            audioSrcReader->GetCurrentMediaType(MF_SOURCE_READER_FIRST_AUDIO_STREAM, &actualPcm);
            if (!actualPcm ||
                FAILED(writer->AddStream(aEnc, &aOutIdx)) ||
                FAILED(writer->SetInputMediaType(aOutIdx, actualPcm, nullptr))) {
                writeAudio = false;
            }
            safeRelease(actualPcm);
        }

        if ((useSeparateAudio || aNative) && !writeAudio) break;
        if (FAILED(writer->BeginWriting())) break;

        // Discover real 0-based stream indices so MF_SOURCE_READER_ANY_STREAM routes samples accurately
        DWORD actualVideoIdx = static_cast<DWORD>(~0u);
        DWORD actualAudioIdx = static_cast<DWORD>(~0u);
        if (audioSrcReader == vReader && writeAudio) {
            for (DWORD sIdx = 0; ; ++sIdx) {
                IMFMediaType* mt = nullptr;
                HRESULT ghr = vReader->GetNativeMediaType(sIdx, 0, &mt);
                if (FAILED(ghr)) break;
                if (SUCCEEDED(ghr) && mt) {
                    GUID major{};
                    if (SUCCEEDED(mt->GetGUID(MF_MT_MAJOR_TYPE, &major))) {
                        if (major == MFMediaType_Video && actualVideoIdx == static_cast<DWORD>(~0u)) {
                            actualVideoIdx = sIdx;
                        } else if (major == MFMediaType_Audio && actualAudioIdx == static_cast<DWORD>(~0u)) {
                            actualAudioIdx = sIdx;
                        }
                    }
                    safeRelease(mt);
                }
            }
            if (actualVideoIdx == static_cast<DWORD>(~0u) || actualAudioIdx == static_cast<DWORD>(~0u)) break;
        }

        double rawInputDur = getDurationSeconds(vReader);
        double durationSec = std::max(1.0, rawInputDur);
        int64_t duration100ns = static_cast<int64_t>(durationSec * 10000000.0);
        int64_t lastReported = 0;

        bool useAnyStream = (audioSrcReader == vReader && writeAudio && actualAudioIdx != static_cast<DWORD>(~0u));
        bool vEof = false;
        bool aEof = !useAnyStream;
        bool readError = false;
        bool writeError = false;
        int64_t videoSamples = 0;
        int64_t audioSamples = 0;
        while (!vEof || !aEof) {
            if (isCancelled && isCancelled()) break;
            DWORD streamIdx = 0, flags = 0;
            LONGLONG ts = 0;
            IMFSample* sample = nullptr;
            DWORD target = useAnyStream
                ? static_cast<DWORD>(MF_SOURCE_READER_ANY_STREAM)
                : static_cast<DWORD>(MF_SOURCE_READER_FIRST_VIDEO_STREAM);
            HRESULT hr = vReader->ReadSample(target, 0, &streamIdx, &flags, &ts, &sample);
            if (FAILED(hr) || (flags & MF_SOURCE_READERF_ERROR)) {
                readError = true;
                safeRelease(sample);
                break;
            }
            if (flags & MF_SOURCE_READERF_ENDOFSTREAM) {
                safeRelease(sample);
                if (useAnyStream) {
                    if (streamIdx == actualVideoIdx) vEof = true;
                    else if (streamIdx == actualAudioIdx) aEof = true;
                    else { readError = true; break; }
                    continue;
                } else {
                    vEof = true;
                    break;
                }
            }
            if (!sample) continue;
            if (useAnyStream) {
                if (streamIdx == actualVideoIdx) {
                    if (FAILED(writer->WriteSample(vOutIdx, sample))) {
                        writeError = true;
                        safeRelease(sample);
                        break;
                    }
                    ++videoSamples;
                    if (onProgress && ts - lastReported > 5000000LL) {
                        lastReported = ts;
                        onProgress(std::min(0.99, std::max(0.0, static_cast<double>(ts) / duration100ns)));
                    }
                } else if (streamIdx == actualAudioIdx) {
                    if (FAILED(writer->WriteSample(aOutIdx, sample))) {
                        writeError = true;
                        safeRelease(sample);
                        break;
                    }
                    ++audioSamples;
                }
            } else {
                if (FAILED(writer->WriteSample(vOutIdx, sample))) {
                    writeError = true;
                    safeRelease(sample);
                    break;
                }
                ++videoSamples;
                if (onProgress && ts - lastReported > 5000000LL) {
                    lastReported = ts;
                    onProgress(std::min(0.99, std::max(0.0, static_cast<double>(ts) / duration100ns)));
                }
            }
            safeRelease(sample);
        }

        if (writeAudio && useSeparateAudio) {
            aEof = false;
            if (!aReader) {
                readError = true;
            }
            while (!readError && !writeError && !aEof && !(isCancelled && isCancelled())) {
                DWORD streamIdx = 0, flags = 0;
                LONGLONG ts = 0;
                IMFSample* sample = nullptr;
                HRESULT hr = aReader->ReadSample(MF_SOURCE_READER_FIRST_AUDIO_STREAM, 0, &streamIdx, &flags, &ts, &sample);
                if (FAILED(hr) || (flags & MF_SOURCE_READERF_ERROR)) {
                    readError = true;
                    safeRelease(sample);
                    break;
                }
                if (flags & MF_SOURCE_READERF_ENDOFSTREAM) {
                    safeRelease(sample);
                    aEof = true;
                    break;
                }
                if (rawInputDur > 0 && ts > duration100ns + 20000000LL) {
                    safeRelease(sample);
                    aEof = true;
                    break;
                }
                if (sample) {
                    if (FAILED(writer->WriteSample(aOutIdx, sample))) {
                        writeError = true;
                        safeRelease(sample);
                        break;
                    }
                    ++audioSamples;
                    safeRelease(sample);
                }
            }
        }

        bool cancelled = (isCancelled && isCancelled());
        if (!shouldFinalizeTranscode(vEof, aEof, writeAudio, cancelled, readError, writeError, videoSamples, audioSamples)) {
            break;
        }

        if (SUCCEEDED(writer->Finalize())) {
            safeRelease(writer);
            VideoResolutionInfo outInfo = validateVideoFile(destPath);
            std::string durErr;
            if (outInfo.valid && (!writeAudio || outInfo.hasAudio) && isTranscodeDurationConsistent(rawInputDur, outInfo.durationSec, durErr)) {
                ok = true;
                if (onProgress) onProgress(1.0);
            }
        }
    } while (false);

    safeRelease(vNative);
    safeRelease(vDec);
    safeRelease(vEnc);
    safeRelease(aNative);
    safeRelease(aDec);
    safeRelease(aEnc);
    safeRelease(writerAttrs);
    safeRelease(readerAttrs);
    safeRelease(writer);
    safeRelease(aReader);
    safeRelease(vReader);

    if (!ok) {
        DeleteFileW(destPath.c_str());
        return false;
    }
    return true;
}

} // namespace ft
