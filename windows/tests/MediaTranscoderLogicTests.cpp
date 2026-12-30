#include <cassert>
#include <cmath>
#include <iostream>
#include <limits>
#include <string>

#include "MediaTranscoderLogic.h"

namespace {
int g_passed = 0;
int g_failed = 0;

void check(bool cond, const std::string& msg) {
    if (cond) {
        ++g_passed;
        std::cout << "PASS: " << msg << "\n";
    } else {
        ++g_failed;
        std::cout << "FAIL: " << msg << "\n";
    }
}
} // namespace

int main() {
    using namespace ft;

    // 1. Normal EOF with video + audio samples
    check(shouldFinalizeTranscode(true, true, true, false, false, false, 120, 100),
          "normal EOF with video+audio allows finalize");
    // 2. Normal EOF video-only
    check(shouldFinalizeTranscode(true, true, false, false, false, false, 120, 0),
          "normal EOF video-only allows finalize");
    // 3. Cancelled mid-stream
    check(!shouldFinalizeTranscode(true, true, true, true, false, false, 120, 100),
          "cancelled transcode blocks finalize");
    // 4. Read error on video or audio
    check(!shouldFinalizeTranscode(false, true, true, false, true, false, 120, 100),
          "read error without EOF blocks finalize");
    check(!shouldFinalizeTranscode(true, true, true, false, true, false, 120, 100),
          "read error even if EOF flag set blocks finalize");
    // 5. Write error
    check(!shouldFinalizeTranscode(true, true, true, false, false, true, 120, 100),
          "write error blocks finalize");
    // 6. Missing audio EOF when audio expected
    check(!shouldFinalizeTranscode(true, false, true, false, false, false, 120, 100),
          "incomplete audio stream blocks finalize");
    // 7. Zero video samples written
    check(!shouldFinalizeTranscode(true, true, false, false, false, false, 0, 0),
          "zero video samples blocks finalize");
    // 8. Audio track expected but zero audio samples written
    check(!shouldFinalizeTranscode(true, true, true, false, false, false, 120, 0),
          "zero audio samples when audio expected blocks finalize");

    // Duration consistency checks
    std::string reason;
    check(isTranscodeDurationConsistent(100.0, 98.5, reason),
          "98.5s output for 100s input is within tolerance");
    check(isTranscodeDurationConsistent(10.0, 8.8, reason),
          "8.8s output for 10s input is within tolerance");
    check(!isTranscodeDurationConsistent(100.0, 50.0, reason),
          "truncated 50s output for 100s input is rejected (" + reason + ")");
    check(!isTranscodeDurationConsistent(100.0, 0.2, reason),
          "near-empty 0.2s output is rejected");
    check(!isTranscodeDurationConsistent(3600.0, 3500.0, reason),
          "long lecture missing final 100s is rejected");
    check(!isTranscodeDurationConsistent(60.0, std::numeric_limits<double>::quiet_NaN(), reason),
          "non-finite duration rejected");
    check(isTranscodeDurationConsistent(0.0, 10.0, reason),
          "unknown input duration accepts valid output > 0.5s");
    check(!isTranscodeDurationConsistent(0.0, 0.3, reason),
          "unknown input duration rejects output <= 0.5s");

    std::cout << "\nSUMMARY: passed=" << g_passed << " failed=" << g_failed << "\n";
    return g_failed == 0 ? 0 : 1;
}
