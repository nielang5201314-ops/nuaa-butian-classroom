#include "UpdateLogic.h"

#include <iostream>
#include <string>

using namespace ft;

namespace {
int passed = 0;

void check(bool cond, const std::string& label) {
    if (!cond) {
        std::cerr << "FAIL: " << label << "\n";
        std::exit(1);
    }
    ++passed;
    std::cout << "PASS: " << label << "\n";
}
} // namespace

int main() {
    check(isNewerVersion("1.3.0", "1.3.0-dev"), "1.3.0 is newer than 1.3.0-dev");
    check(isNewerVersion("1.3.0", "1.3dev"), "1.3.0 is newer than 1.3dev");
    check(!isNewerVersion("1.3.0-dev", "1.3.0"), "1.3.0-dev is not newer than 1.3.0");
    check(!isNewerVersion("1.3.0", "1.3.0"), "1.3.0 is not newer than 1.3.0");
    check(isNewerVersion("1.3.1", "1.3.0"), "1.3.1 is newer than 1.3.0");
    check(isNewerVersion("1.2.10", "1.2.2"), "1.2.10 is newer than 1.2.2");
    check(!isNewerVersion("1.2.9", "1.3.0-dev"), "1.2.9 is not newer than 1.3.0-dev");
    check(isNewerVersion("v1.3.0", "1.3.0-dev"), "leading v prefix stripped");
    check(isNewerVersion("1.3.0-rc.1", "1.3.0-beta.2"), "1.3.0-rc.1 is newer than 1.3.0-beta.2");
    check(isNewerVersion("1.3.0-rc.10", "1.3.0-rc.2"), "numeric prerelease rc.10 is newer than rc.2");
    check(!isNewerVersion("1.3.0-rc.2", "1.3.0-rc.10"), "numeric prerelease rc.2 is not newer than rc.10");
    check(isNewerVersion("99999999999999999999.0.0", "1.3.0"), "huge version number saturates safely without overflow UB");

    const std::string validHex(64, 'a');
    check(validSha256(validHex), "valid 64-char hex sha256 accepted");
    check(validSha256(std::string(32, '0') + std::string(32, 'F')), "uppercase hex sha256 accepted");
    check(!validSha256(""), "empty sha256 rejected");
    check(!validSha256(std::string(63, 'a')), "63-char sha256 rejected");
    check(!validSha256(std::string(65, 'a')), "65-char sha256 rejected");
    check(!validSha256(std::string(63, 'a') + "g"), "non-hex sha256 rejected");

    const std::string sums =
        validHex + "  butian-cloud-v1.3-Setup-win64.exe\r\n" +
        std::string(64, 'b') + " *butian-cloud-v1.3-Setup-macOS-arm64.dmg\n" +
        "not-a-hash  bad.exe\n";
    check(findSha256InSums(sums, "butian-cloud-v1.3-Setup-win64.exe") == validHex,
          "findSha256InSums parses standard double-space CRLF entry");
    check(findSha256InSums(sums, "butian-cloud-v1.3-Setup-macOS-arm64.dmg") == std::string(64, 'b'),
          "findSha256InSums parses binary star-prefixed entry");
    check(findSha256InSums(sums, "missing.exe").empty(),
          "findSha256InSums returns empty for missing filename");
    check(findSha256InSums(sums, "bad.exe").empty(),
          "findSha256InSums rejects malformed hash");

    std::cout << "SUMMARY: passed=" << passed << " failed=0\n";
    return 0;
}
