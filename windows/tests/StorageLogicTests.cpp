#include "StorageLogic.h"
#include <iostream>

int main() {
    using namespace ft;
    using namespace ft::legacy;
    int passed = 0;
    auto check = [&](bool ok, const char* label) {
        if (!ok) throw std::runtime_error(label);
        std::cout << "PASS: " << label << "\n";
        ++passed;
    };
    AccountSession request{"alice", "first"};
    check(request.matches("alice", "first"), "current binding accepted");
    check(!request.matches("bob", "first"), "other account rejected");
    check(!request.matches("alice", "third"), "A-B-A stale request rejected");
    check(!AccountSession{"alice", ""}.matches("alice", ""), "missing session rejected");
    check(!AccountSession{}.matches("", ""), "unbound request rejected");
    check(completeRangeLength("bytes 10-29/30", 10, 20) == 30, "resume validates full range");
    check(!completeRangeLength("bytes 9-29/30", 10, 21), "reject duplicate bytes on resume");
    check(!completeRangeLength("bytes 10-24/30", 10, 15), "reject incomplete 206 response");
    check(!completeRangeLength("bytes 10-29/30", 10, 19), "reject inconsistent content length");
    check(!completeRangeLength("", 10, 20), "reject missing range on resume");
    Json marker = {{"claimedBy", "alice"}};
    check(claimState(marker, "alice") == Claim::Supplement, "v1 marker permits supplement");
    check(claimState(marker, "bob") == Claim::OtherAccount, "v1 claim keeps owner");
    marker["completed"] = false;
    marker["schemaVersion"] = 2;
    marker["failedItems"] = {"offline/index.json"};
    check(claimState(marker, "alice") == Claim::Supplement, "failed migration can retry");
    check(claimState(marker, "bob") == Claim::OtherAccount, "different account cannot retry");
    marker["completed"] = true;
    marker.erase("failedItems");
    check(claimState(marker, "alice") == Claim::Complete, "completed migration is not repeated");

    auto dst = Json::parse(R"({"favorites":[],"favoriteLectures":[{"courId":"1","remark":""}],"courseRemarks":{"A":"new"},"watchProgress":{"1":{"updatedAt":5},"2":{"updatedAt":2}}})");
    auto src = Json::parse(R"({"favorites":["A","B","A"],"favoriteLectures":[{"courId":"1","remark":"old"},{"courId":"2"}],"courseRemarks":{"A":"old","B":"other"},"watchProgress":{"1":{"updatedAt":3},"2":{"updatedAt":9}}})");
    auto merged = mergePreferences(dst, src);
    check(merged["favorites"] == Json::array({"A", "B"}), "empty favorites merged without duplicates");
    check(merged["favoriteLectures"].size() == 2 && merged["favoriteLectures"][0]["remark"] == "old", "lecture remark backfill");
    check(merged["courseRemarks"]["A"] == "new" && merged["courseRemarks"]["B"] == "other", "course remarks preserved");
    check(merged["watchProgress"]["1"]["updatedAt"] == 5 && merged["watchProgress"]["2"]["updatedAt"] == 9, "newer progress wins");
    check(mergePreferences(merged, src) == merged, "preferences idempotent");
    auto notes = Json::parse(R"([{"id":"1","text":"new","timeSec":10}])");
    auto older = Json::parse(R"([{"id":"1","text":"old"},{"id":"2","timeSec":5,"imageName":"a.png"},{"timeSec":9,"text":"legacy"}])");
    std::map<std::string, std::string> remap{{"a.png","legacy_a.png"}};
    auto both = mergeNotes(notes, older, remap);
    check(both.size() == 3 && both[2]["text"] == "new", "overlapping notes preserve existing text");
    check(both[0]["imageUrl"] == "/local/note-image/legacy_a.png", "conflicting screenshot URL remapped");
    check(mergeNotes(both, older, remap) == both, "retry does not duplicate notes without IDs");
    bool failed = false;
    try { mergeNotes(notes, older, {}); } catch (const std::exception&) { failed = true; }
    check(failed, "missing image blocks migration of that note file");
    auto index = mergeIndex(Json::parse(R"({"lectures":{"a":2}})"), Json::parse(R"({"lectures":{"a":1,"b":3}})"));
    check(index["lectures"]["a"] == 2 && index["lectures"]["b"] == 3, "merge missing lectures without replacing current index");

    // Two pre-ID screenshot-only notes at the same second with distinct imageName must both survive.
    auto sameSecA = Json::parse(R"([{"timeSec":12,"text":"","imageName":"shot1.png"},{"timeSec":12,"text":"","imageName":"shot2.png"}])");
    std::map<std::string, std::string> shotMap{{"shot1.png","shot1.png"},{"shot2.png","shot2.png"}};
    auto mergedShots = mergeNotes(Json::array(), sameSecA, shotMap);
    check(mergedShots.size() == 2, "pre-ID screenshot notes with different imageName are not deduplicated");
    check(mergeNotes(mergedShots, sameSecA, shotMap) == mergedShots, "pre-ID screenshot merge is idempotent");

    // Offline load recovery & resume part validation
    auto readyNoUrl = reconcileOfflineRecordOnLoad(
        "downloading", "下载中", "",
        true, true, false,
        true, true, true, false,
        false, false, false, false
    );
    check(readyNoUrl.status == "paused" && readyNoUrl.stage == "待校验封装" && readyNoUrl.dirty,
          "all-ready downloading without URL recovers to paused awaiting finalize");

    auto missingPartNoUrl = reconcileOfflineRecordOnLoad(
        "downloading", "下载中", "",
        true, false, false,
        false, false, false, false,
        false, false, false, false
    );
    check(!missingPartNoUrl.primaryDone && missingPartNoUrl.status == "error" && missingPartNoUrl.dirty,
          "missing part without URL clears flag and degrades to error");

    auto corruptSecPaused = reconcileOfflineRecordOnLoad(
        "paused", "已暂停", "",
        true, true, true,
        true, true, false, true,
        false, false, false, false
    );
    check(corruptSecPaused.primaryDone && !corruptSecPaused.secondaryDone && corruptSecPaused.status == "paused" && corruptSecPaused.dirty,
          "paused task with corrupt secondary part clears secondaryDone and marks dirty");

    check(canResumeOfflineParts(true, true, false, true, true, false, false, false, false),
          "all-ready parts may resume without URLs");
    check(!canResumeOfflineParts(true, true, false, true, false, false, false, false, false),
          "incomplete secondary part without URL blocks resume");
    check(canResumeOfflineParts(true, true, false, true, false, true, false, false, false),
          "incomplete secondary part with valid URL allows resume");

    // Login WebView2 zoom fitting helper
    check(std::abs(computeLoginWebViewZoom(1200.0, 760.0) - 1.0) < 1e-6,
          "login zoom stays 1.0 when window fits target size");
    check(std::abs(computeLoginWebViewZoom(960.0, 540.0) - 0.75) < 1e-6,
          "login zoom scales proportionally for compact HiDPI display");
    check(std::abs(computeLoginWebViewZoom(400.0, 300.0) - 0.65) < 1e-6,
          "login zoom clamps at readable minimum 0.65");
    check(std::abs(computeLoginWebViewZoom(0.0, 600.0) - 1.0) < 1e-6,
          "login zoom ignores invalid dimensions");

    // Local auth token comparison & body size limit helpers
    check(timingSafeTokenEquals("deadbeef0123", "deadbeef0123"), "matching token accepted");
    check(!timingSafeTokenEquals("deadbeef0123", "deadbeef0124"), "mismatched token rejected");
    check(!timingSafeTokenEquals("deadbeef0123", "deadbeef"), "shorter token rejected");
    check(!timingSafeTokenEquals("", ""), "empty token rejected");
    check(isBodyLengthAllowed(kMaxLocalRequestBodyBytes), "exact 32MB body allowed");
    check(!isBodyLengthAllowed(kMaxLocalRequestBodyBytes + 1), "body over 32MB rejected");

    // Courseware / PDF download response validation
    check(validateCoursewareDownloadResponse(200, "", "application/pdf", "%PDF-1.7\nbody", true).empty(),
          "valid PDF response accepted");
    check(!validateCoursewareDownloadResponse(200, "", "text/html; charset=utf-8", "<html>login</html>", true).empty(),
          "HTML login page rejected for PDF");
    check(!validateCoursewareDownloadResponse(200, "", "application/json", "{\"code\":401}", true).empty(),
          "JSON error rejected for PDF");
    check(!validateCoursewareDownloadResponse(302, "https://authserver.nuaa.edu.cn/login", "", "", true).empty(),
          "302 authserver redirect rejected");
    check(!validateCoursewareDownloadResponse(200, "", "application/pdf", "NOT_A_PDF_HEADER", true).empty(),
          "PDF missing %PDF- header rejected");
    check(!validateCoursewareDownloadResponse(200, "", "application/octet-stream", "<!doctype html><html></html>", false).empty(),
          "HTML body rejected even for non-PDF courseware");
    check(validateCoursewareDownloadResponse(200, "", "application/octet-stream", "PK\x03\x04pptx", false).empty(),
          "valid binary non-PDF courseware accepted");

    // Diagnostic text redaction
    std::string rawDiag = "Authorization: Bearer s3cr3t\nCookie: JSESSIONID=xyz\n?token=abc&account=20231111&session=s1\n{\"userId\":\"20231111\",\"userName\":\"Alice\",\"orgaName\":\"NUAA\"}\n/Users/alice/foo C:\\Users\\Bob\\bar";
    std::string cleanDiag = redactDiagnosticText(rawDiag, "20231111");
    check(cleanDiag.find("s3cr3t") == std::string::npos, "diag redacts bearer token");
    check(cleanDiag.find("JSESSIONID=xyz") == std::string::npos, "diag redacts cookie");
    check(cleanDiag.find("token=abc") == std::string::npos, "diag redacts query token");
    check(cleanDiag.find("20231111") == std::string::npos, "diag redacts active user id");
    check(cleanDiag.find("Alice") == std::string::npos, "diag redacts json userName");
    check(cleanDiag.find("NUAA") == std::string::npos, "diag redacts json orgaName");
    check(cleanDiag.find("/Users/<user>/") != std::string::npos, "diag masks macOS user path");
    check(cleanDiag.find("C:\\Users\\<user>\\") != std::string::npos, "diag masks Windows user path");

    std::cout << "Storage checks passed: " << passed << "\n";
}
