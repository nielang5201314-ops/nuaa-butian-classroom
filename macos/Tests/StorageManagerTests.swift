import Foundation
import AVFoundation
import CoreVideo
import CoreMedia
import ImageIO

var passed = 0
var failed = 0

func check(_ cond: Bool, _ msg: String) {
    if cond {
        passed += 1
        print("PASS: \(msg)")
    } else {
        failed += 1
        print("FAIL: \(msg)")
    }
}

func checkStale(_ result: StorageApiResult, _ operation: String) {
    check(!result.ok && result.statusCode == 409 && result.errorCode == "account_mismatch",
          "Session rejects \(operation) with 409 account_mismatch")
}

func makeSyntheticMP4(url: URL, durationSec: Double = 1.5) throws -> Bool {
    let fm = FileManager.default
    try? fm.removeItem(at: url)
    try? fm.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
    guard let writer = try? AVAssetWriter(outputURL: url, fileType: .mp4) else { return false }
    let settings: [String: Any] = [
        AVVideoCodecKey: AVVideoCodecType.h264,
        AVVideoWidthKey: 320,
        AVVideoHeightKey: 240,
        AVVideoCompressionPropertiesKey: [
            AVVideoAverageBitRateKey: 400_000,
        ],
    ]
    let input = AVAssetWriterInput(mediaType: .video, outputSettings: settings)
    input.expectsMediaDataInRealTime = false
    let adaptor = AVAssetWriterInputPixelBufferAdaptor(
        assetWriterInput: input,
        sourcePixelBufferAttributes: [
            kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32ARGB,
            kCVPixelBufferWidthKey as String: 320,
            kCVPixelBufferHeightKey as String: 240,
        ]
    )
    guard writer.canAdd(input) else { return false }
    writer.add(input)
    guard writer.startWriting() else {
        if let error = writer.error { throw error }
        return false
    }
    writer.startSession(atSourceTime: .zero)
    let fps: Int32 = 15
    let frameCount = max(15, Int((durationSec * Double(fps)).rounded()))
    var seed: UInt32 = 0x12345678
    for i in 0..<frameCount {
        guard waitUntil(5, { input.isReadyForMoreMediaData }), writer.status == .writing else { return false }
        var pb: CVPixelBuffer?
        CVPixelBufferCreate(kCFAllocatorDefault, 320, 240, kCVPixelFormatType_32ARGB, nil, &pb)
        if let pb = pb {
            CVPixelBufferLockBaseAddress(pb, [])
            if let base = CVPixelBufferGetBaseAddress(pb) {
                let bytesPerRow = CVPixelBufferGetBytesPerRow(pb)
                let ptr = base.assumingMemoryBound(to: UInt8.self)
                for y in 0..<240 {
                    for x in 0..<320 {
                        seed = seed &* 1664525 &+ 1013904223
                        let off = y * bytesPerRow + x * 4
                        ptr[off] = 255
                        ptr[off + 1] = UInt8(((seed >> 16) & 0xFF) ^ UInt32((x + i * 7) & 0xFF))
                        ptr[off + 2] = UInt8(((seed >> 8) & 0xFF) ^ UInt32((y + i * 11) & 0xFF))
                        ptr[off + 3] = UInt8((seed & 0xFF) ^ UInt32(((x ^ y) + i * 3) & 0xFF))
                    }
                }
            }
            CVPixelBufferUnlockBaseAddress(pb, [])
            guard adaptor.append(pb, withPresentationTime: CMTime(value: CMTimeValue(i), timescale: fps)) else { return false }
        } else { return false }
    }
    input.markAsFinished()
    let sem = DispatchSemaphore(value: 0)
    writer.finishWriting { sem.signal() }
    guard sem.wait(timeout: .now() + 10) == .success else { return false }
    return writer.status == .completed
}

// Six synthetic 64×64 RGB patterns, JPEG encoded at 2 fps, MP4 container.
// Only for hosts reporting AVError.encoderNotFound when creating H.264.
func writeJPEGFixture(to url: URL) throws {
    let compressed = Data(base64Encoded: """
    Y2BgkEkrqSzILM7PZWBgYgDRQGyUW2BiyMAg4Jabkljy/8b/BwwCXm6ebgyMjAwMjEDI8P82gzMDBxsbOxsrBzs7OycnBxeP
    CC8PNzePpJAwv4islLycrJSMjIKKnrqCko6yjIyGuaaOgaGJiYm8uqWthZGNnrGJEcgQRk5OTh5uHgleXgkjRRlFI5LB/wMM
    ghwMDgwOzIxKDEyCjMyCjP+PMMgD3cnKCAYMUMDIxMzCysbOwcnFDVSwVYCBiZGZmYmFmZWVhQUoWwuUZ2ARZBVSNHRkEw5M
    ZFcqFDFqnLiQQ9lp40HRoIsfVIyTipo4ucTEJSSlVNXUNTS1TEzNzC0srZxdXN3cPTy9gkNCw8IjIqOSU1LT0jMys4pLSsvK
    Kyqrmlta29o7OrsmTZ4yddr0GTNnLVq8ZOmy5StWrtq0ecvWbdt37Nx16PCRo8eOnzh56tLlK1evXb9x89bDR4+fPH32/MXL
    Vx8/ff7y9dv3Hz9/gfzFyMDMCANY/SUI9BcTCwszCzvIX4xM5SAFgiysioZsQo6B7ImFwkpGjRwiThMXbjzIqWwc9EE0qegi
    l5iKyUPVjyCvgX1GnMeayPIZ3GMIf91i4GFmBEYesyCDPcOzFYu6fhsf4NJY1EAutv9/czTRjiba0UQ7mmhHE+1ooh1NtKOJ
    djTRjiba0UQ7mmhHEy2dEy0DA5NHbn5+GTCAcnLLMlIYUAETELMxgFMzEmBEU4XGd2DAC4BmMl4pKUrMBrJjSrLBdrJjMY0N
    Qycx9jrAGIwFuSmZiUCGQm4Kdn+FHgGz1TJScopgEmWZKanICsOA/HyQaUq5mXlpQIZIWS7YNGS7VVIgcjIpRalpSG7jKS3K
    UYCyHxWXJOUA6bTikuIUJDVhWQWp6Tj8B/KJA4MHkPbAqQIdSPz/DyKLS0qKkfSwQWkZoO3JSOLIcjpAuSokk4DiTFuxYwaR
    4pLkfCRzVAA=
    """, options: .ignoreUnknownCharacters)!
    let data = try (compressed as NSData).decompressed(using: .zlib) as Data
    try data.write(to: url, options: .atomic)
}

// A missing hardware service is independent of StorageManager validation.
// Do not switch decoders for unrelated validation failures.
func systemDecoderUnavailable(_ url: URL) -> Bool {
    let asset = AVURLAsset(url: url)
    guard let track = asset.tracks(withMediaType: .video).first,
          let reader = try? AVAssetReader(asset: asset) else { return false }
    let output = AVAssetReaderTrackOutput(track: track, outputSettings: [
        kCVPixelBufferPixelFormatTypeKey as String: Int(kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange)
    ])
    guard reader.canAdd(output) else { return false }
    reader.add(output)
    guard !reader.startReading() || output.copyNextSampleBuffer() == nil,
          let error = reader.error as NSError?,
          let cause = error.userInfo[NSUnderlyingErrorKey] as? NSError else { return false }
    return error.domain == AVFoundationErrorDomain && error.code == AVError.Code.decodeFailed.rawValue &&
           cause.domain == NSOSStatusErrorDomain && cause.code == -12911
}

func decodeJPEGFrames(_ asset: AVAsset, _ track: AVAssetTrack) -> Bool {
    guard let reader = try? AVAssetReader(asset: asset) else { return false }
    let output = AVAssetReaderTrackOutput(track: track, outputSettings: nil)
    guard reader.canAdd(output) else { return false }
    reader.add(output)
    guard reader.startReading() else { return false }
    var frames = 0
    while let sample = output.copyNextSampleBuffer() {
        guard let block = CMSampleBufferGetDataBuffer(sample) else { continue }
        let length = CMBlockBufferGetDataLength(block)
        guard length > 0 else { return false }
        var bytes = Data(count: length)
        let status = bytes.withUnsafeMutableBytes { buffer in
            CMBlockBufferCopyDataBytes(block, atOffset: 0, dataLength: length, destination: buffer.baseAddress!)
        }
        guard status == noErr,
              let source = CGImageSourceCreateWithData(bytes as CFData, nil),
              let image = CGImageSourceCreateImageAtIndex(source, 0, [kCGImageSourceShouldCacheImmediately: true] as CFDictionary),
              image.width == 64, image.height == 64 else { return false }
        frames += 1
    }
    return frames == 6 && reader.status == .completed
}

func waitUntil(_ timeoutSec: TimeInterval, _ predicate: () -> Bool) -> Bool {
    let deadline = Date().addingTimeInterval(timeoutSec)
    while Date() < deadline {
        if predicate() { return true }
        Thread.sleep(forTimeInterval: 0.05)
    }
    return predicate()
}

let fm = FileManager.default
guard let envDir = ProcessInfo.processInfo.environment["FEITIAN_DATA_DIR"], !envDir.isEmpty else {
    fputs("FEITIAN_DATA_DIR must be set to an isolated temp directory!\n", stderr)
    exit(2)
}
let dataDir = URL(fileURLWithPath: envDir, isDirectory: true)
try! fm.createDirectory(at: dataDir.appendingPathComponent("notes"), withIntermediateDirectories: true)
try! fm.createDirectory(at: dataDir.appendingPathComponent("search_index"), withIntermediateDirectories: true)
try! fm.createDirectory(at: dataDir.appendingPathComponent("offline/videos"), withIntermediateDirectories: true)

let validPngB64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="
let validPngData = Data(base64Encoded: validPngB64)!
let legacyPngData = Data(base64Encoded: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==")!

// Seed legacy root data BEFORE initializing StorageManager
let legacyNotes: [[String: Any]] = [
    [
        "id": "leg-n1",
        "courId": "c-merge",
        "text": "legacy merged note",
        "timeSec": 12,
        "imageName": "shot_same.png",
        "imageUrl": "/local/note-image/shot_same.png",
        "createdAt": 1000,
    ],
    [
        "id": "leg-n2",
        "courId": "c-merge",
        "text": "legacy second note",
        "timeSec": 45,
        "createdAt": 1050,
    ],
]
try! JSONSerialization.data(withJSONObject: legacyNotes).write(to: dataDir.appendingPathComponent("notes/c-merge.json"))
try! legacyPngData.write(to: dataDir.appendingPathComponent("notes/shot_same.png"))

let legacyPrefs: [String: Any] = [
    "theme": "dark",
    "favorites": ["fav-leg-1", "fav-leg-2"],
    "favoriteLectures": [
        ["courId": "fl-leg", "teclId": "t-leg", "courseName": "旧课", "lectureTitle": "第1讲", "teacherName": "张老师", "remark": "重点", "positionSec": 30, "durationSec": 500, "savedAt": 1000]
    ],
    "courseRemarks": ["t-leg": "期末必考"],
    "watchProgress": [
        "wp-1": ["courId": "wp-1", "teclId": "t-leg", "courseName": "旧课", "lectureTitle": "第1讲", "teacherName": "张老师", "positionSec": 120, "durationSec": 500, "completed": false, "updatedAt": 1000]
    ],
]
try! JSONSerialization.data(withJSONObject: legacyPrefs).write(to: dataDir.appendingPathComponent("prefs.json"))
let legacyIdx: [String: Any] = [
    "teclId": "t-leg",
    "courseName": "旧课",
    "teacherName": "张老师",
    "lectures": ["l-leg": ["courId": "l-leg", "title": "旧讲", "summary": [], "transcript": [["timeSec": 1, "text": "旧字幕"]], "updatedAt": 1000]],
    "updatedAt": 1000,
]
try! JSONSerialization.data(withJSONObject: legacyIdx).write(to: dataDir.appendingPathComponent("search_index/t-leg.json"))

let sm = StorageManager.shared

// === P1-01: Legacy detection & Demo/Logged-out isolation ===
let initState = sm.getAccountState()
check((initState["legacyData"] as? [String: Any])?["hasUnclaimed"] as? Bool == true,
      "P1-01 detects legacy root data on startup")
check(initState["activeUserId"] is NSNull || (initState["activeUserId"] as? String ?? "").isEmpty,
      "P1-01 does NOT auto-bind legacy data")
check(!sm.createNote(courId: "c1", payload: ["text": "fail"]).ok,
      "P1-01 logged-out/demo createNote rejected")
check(sm.clearAllSearchIndices().statusCode == 403,
      "P1-01 logged-out/demo clearAllSearchIndices returns 403")
check(sm.writeUserData("{\"favorites\":[\"x\"]}".data(using: .utf8)!).statusCode == 403,
      "P1-01 logged-out/demo writeUserData returns 403")

// Account A writes isolated data
_ = sm.setActiveAccount(userId: "userA", userName: "Alice", orgaName: "NUAA", persistLastActive: true, clearLastActive: false)
let aNote = sm.createNote(courId: "cA", payload: ["text": "Alice note", "timeSec": 10.0, "imageDataUrl": "data:image/png;base64,\(validPngB64)"])
check(aNote.ok && aNote.statusCode == 200, "P1-02 normal note creation with valid PNG succeeds")
let aNoteId = (aNote.body["note"] as? [String: Any])?["id"] as? String ?? ""
let aImgName = (aNote.body["note"] as? [String: Any])?["imageName"] as? String ?? ""
check(sm.writeUserData("{\"favorites\":[\"favA\"]}".data(using: .utf8)!).ok, "P1-01 Account A writeUserData succeeds")
check(sm.writeSearchIndex(teclId: "tA", data: "{\"teclId\":\"tA\",\"updatedAt\":2000,\"lectures\":{}}".data(using: .utf8)!).ok, "P1-01 Account A writeSearchIndex succeeds")

// Demo mode preserves lastActiveAccount and cannot see/mutate A's data
_ = sm.setActiveAccount(userId: nil, userName: nil, orgaName: nil, persistLastActive: false, clearLastActive: false)
check(sm.listAllNotes().isEmpty, "P1-01 demo mode cannot see Account A notes")
check(sm.deleteNote(courId: "cA", noteId: aNoteId).statusCode == 403, "P1-01 demo mode cannot delete Account A note")
check(((sm.getAccountState()["lastActiveAccount"] as? [String: Any])?["id"] as? String) == "userA",
      "P1-01 demo mode preserves lastActiveAccount.id=userA")

// === Issue 2: Legacy claim merge/dedup when target ALREADY has empty favorites & note in SAME courId ===
_ = sm.setActiveAccount(userId: "userB", userName: "Bob", orgaName: "NUAA", persistLastActive: true, clearLastActive: false)
check(sm.listAllNotes().isEmpty, "P1-01 Account B starts with no Account A notes")

// Simulate new account B saving empty favorites/favoriteLectures + creating a new note in c-merge BEFORE claiming legacy!
let bEmptyPrefs: [String: Any] = [
    "favorites": [],
    "favoriteLectures": [],
    "courseRemarks": ["t-new": "新备注"],
    "watchProgress": [
        "wp-1": ["courId": "wp-1", "teclId": "t-leg", "courseName": "新课", "lectureTitle": "第1讲", "teacherName": "张老师", "positionSec": 260, "durationSec": 500, "completed": false, "updatedAt": 5000]
    ],
]
check(sm.writePrefs(try! JSONSerialization.data(withJSONObject: bEmptyPrefs)).ok,
      "Issue 2 Account B saves empty favorites & newer watchProgress before claim")
// Place a DIFFERENT PNG with the SAME filename shot_same.png in B's notes dir to test conflict preservation
try! validPngData.write(to: sm.notesDir.appendingPathComponent("shot_same.png"))
let bNewNote = sm.createNote(courId: "c-merge", payload: ["id": "new-b1", "text": "Bob new note", "timeSec": 90.0])
check(bNewNote.ok, "Issue 2 Account B creates new note in same courId c-merge")

let claimRes = sm.claimLegacyData()
check(claimRes.ok, "Issue 2 claimLegacyData succeeds (err=\(claimRes.errorMessage ?? ""))")

let bPrefsObj = (try? JSONSerialization.jsonObject(with: sm.readPrefs()) as? [String: Any]) ?? [:]
let bFavs = (bPrefsObj["favorites"] as? [String]) ?? []
let bFavLecs = (bPrefsObj["favoriteLectures"] as? [[String: Any]]) ?? []
let bRemarks = (bPrefsObj["courseRemarks"] as? [String: String]) ?? [:]
let bWp = (bPrefsObj["watchProgress"] as? [String: [String: Any]]) ?? [:]
check(bFavs.contains("fav-leg-1") && bFavs.contains("fav-leg-2"),
      "Issue 2 legacy favorites merged even though B had empty [] (got \(bFavs))")
check(bFavLecs.count == 1 && (bFavLecs[0]["courId"] as? String) == "fl-leg",
      "Issue 2 legacy favoriteLectures merged even though B had empty [] (got count=\(bFavLecs.count))")
check(bRemarks["t-leg"] == "期末必考" && bRemarks["t-new"] == "新备注",
      "Issue 2 courseRemarks merged preserving both old and new (got \(bRemarks))")
check((bWp["wp-1"]?["positionSec"] as? Int) == 260,
      "Issue 2 watchProgress keeps newer updatedAt entry (got \(bWp["wp-1"]?["positionSec"] ?? "nil"))")

let bMergedNotes = ((sm.listNotes(courId: "c-merge").body["notes"] as? [[String: Any]]) ?? [])
let bNoteTexts = Set(bMergedNotes.compactMap { $0["text"] as? String })
check(bNoteTexts.contains("Bob new note") && bNoteTexts.contains("legacy merged note") && bNoteTexts.contains("legacy second note"),
      "Issue 2 notes in same courId merged preserving BOTH new and old notes (got \(bNoteTexts))")
let legImgNote = bMergedNotes.first { ($0["id"] as? String) == "leg-n1" }
let remappedImgName = legImgNote?["imageName"] as? String ?? ""
check(!remappedImgName.isEmpty && fm.fileExists(atPath: sm.notesDir.appendingPathComponent(remappedImgName).path),
      "Issue 2 conflicting legacy PNG preserved & remapped (got \(remappedImgName))")
if !remappedImgName.isEmpty && remappedImgName != "shot_same.png" {
    let origBBytes = try? Data(contentsOf: sm.notesDir.appendingPathComponent("shot_same.png"))
    let legBytes = try? Data(contentsOf: sm.notesDir.appendingPathComponent(remappedImgName))
    check(origBBytes == validPngData && legBytes == legacyPngData,
          "Issue 2 both original B PNG and remapped legacy PNG have intact distinct bytes")
} else {
    check(false, "Issue 2 conflicting PNG name should be remapped instead of overwriting shot_same.png (got \(remappedImgName))")
}

// Check legacy_backup_* exists and original root notes preserved
let rootEntries = (try? fm.contentsOfDirectory(atPath: dataDir.path)) ?? []
check(rootEntries.contains(where: { $0.hasPrefix("legacy_backup_") }),
      "Issue 2 claimLegacyData creates recoverable legacy_backup_* directory")

// Check idempotency: running claim again produces zero duplicates
let bNotesCountBefore = bMergedNotes.count
let reClaim = sm.claimLegacyData()
let bNotesCountAfter = ((sm.listNotes(courId: "c-merge").body["notes"] as? [[String: Any]]) ?? []).count
check(reClaim.ok && bNotesCountAfter == bNotesCountBefore,
      "Issue 2 repeated claim produces zero duplicate notes (before=\(bNotesCountBefore) after=\(bNotesCountAfter))")

// Simulate v1 marker (claimedBy: userB, no schemaVersion) -> ONLY userB gets canSupplement=true, NOT userC
let v1Marker: [String: Any] = ["claimedBy": "userB", "claimedAt": 1000]
try! JSONSerialization.data(withJSONObject: v1Marker).write(to: dataDir.appendingPathComponent("legacy_migration.json"))
let bSupState = (sm.getAccountState()["legacyData"] as? [String: Any]) ?? [:]
check(bSupState["hasUnclaimed"] as? Bool == true && bSupState["canSupplement"] as? Bool == true,
      "Issue 2 v1 marker offers safe supplement to original claiming account userB")

// Simulate another account C cannot claim after B claimed (even with v1 marker)
_ = sm.setActiveAccount(userId: "userC", userName: "Carol", orgaName: "NUAA", persistLastActive: false, clearLastActive: false)
let cClaimState = sm.getAccountState()
check((cClaimState["legacyData"] as? [String: Any])?["hasUnclaimed"] as? Bool == false,
      "Issue 2 another account C does not see already-claimed legacy data")
check(sm.claimLegacyData().statusCode == 409,
      "Issue 2 account C claimLegacyData rejected with 409 already_claimed_by_other")

// Issue 2 partial failure: add a corrupt legacy note JSON, let userB retry supplement -> reports partial failure & stays incomplete
try! "{CORRUPT LEGACY".data(using: .utf8)!.write(to: dataDir.appendingPathComponent("notes/c-bad-leg.json"))
_ = sm.setActiveAccount(userId: "userB", userName: "Bob", orgaName: "NUAA", persistLastActive: true, clearLastActive: false)
let partialRes = sm.claimLegacyData()
check(!partialRes.ok && partialRes.statusCode == 500 && partialRes.errorCode == "partial_migration_failed",
      "Issue 2 corrupt legacy note triggers partial_migration_failed (got \(partialRes.statusCode) \(partialRes.errorCode ?? ""))")
let partialMarker = (try? JSONSerialization.jsonObject(with: Data(contentsOf: dataDir.appendingPathComponent("legacy_migration.json"))) as? [String: Any]) ?? [:]
check((partialMarker["completed"] as? Bool) == false && ((partialMarker["failedItems"] as? [String])?.isEmpty == false),
      "Issue 2 partial failure keeps completed=false and records failedItems")
// Fix the corrupt file and retry supplement -> completes cleanly!
try! fm.removeItem(at: dataDir.appendingPathComponent("notes/c-bad-leg.json"))
let retryClaim = sm.claimLegacyData()
check(retryClaim.ok && (retryClaim.body["claimed"] as? Bool) == true,
      "Issue 2 original account can retry supplement to completion")

// === Issue 1: expectedUserId mismatch protection & sharedOnly prefs ===
check(sm.createNote(courId: "cX", payload: ["text": "late"], expectedUserId: "userA").statusCode == 409,
      "Issue 1 createNote with mismatched expectedUserId rejected with 409")
check(sm.writeUserData("{\"favorites\":[\"x\"]}".data(using: .utf8)!, expectedUserId: "userA").statusCode == 409,
      "Issue 1 writeUserData with mismatched expectedUserId rejected with 409")
check(sm.writeSearchIndex(teclId: "tX", data: "{\"teclId\":\"tX\",\"lectures\":{}}".data(using: .utf8)!, expectedUserId: "userA").statusCode == 409,
      "Issue 1 writeSearchIndex with mismatched expectedUserId rejected with 409")
check(sm.clearAllSearchIndices(expectedUserId: "userA").statusCode == 409,
      "Issue 1 clearAllSearchIndices with mismatched expectedUserId rejected with 409")
let sharedOnlyObj = (try? JSONSerialization.jsonObject(with: sm.readPrefs(sharedOnly: true)) as? [String: Any]) ?? [:]
check(sharedOnlyObj["favorites"] == nil && sharedOnlyObj["watchProgress"] == nil && sharedOnlyObj["favoriteLectures"] == nil,
      "Issue 1 readPrefs(sharedOnly: true) never leaks learning data")

// === Re-login Account A: verify A completely intact ===
func login(_ id: String, _ name: String, persist: Bool = true) -> String {
    let result = sm.setActiveAccount(userId: id, userName: name, orgaName: "NUAA",
                                     persistLastActive: persist, clearLastActive: false)
    return result["sessionId"] as? String ?? ""
}
let sessionA = login("userA", "Alice")
let sessionB = login("userB", "Bob")
let newSessionA = login("userA", "Alice")
let sessions = Set([sessionA, sessionB, newSessionA])
check(sessions.count == 3 && !sessions.contains(""), "Session A→B→A issues distinct nonempty session IDs")
let delayedData = Data(#"{"favorites":["late"]}"#.utf8)
checkStale(sm.writeUserData(delayedData, expectedUserId: "userA", expectedSessionId: ""), "missing session")
checkStale(sm.writeUserData(delayedData, expectedUserId: "", expectedSessionId: newSessionA), "missing user")
checkStale(sm.writeUserData(delayedData, expectedUserId: "userA", expectedSessionId: sessionA), "A→B→A stale favorites")
checkStale(sm.writePrefs(delayedData, expectedUserId: "userA", expectedSessionId: sessionA), "A→B→A stale prefs")
checkStale(sm.readUserData(expectedUserId: "userA", expectedSessionId: sessionA), "A→B→A stale user data read")
checkStale(sm.listNotes(courId: "cA", expectedUserId: "userA", expectedSessionId: sessionA), "A→B→A stale note read")
checkStale(sm.createNote(courId: "cA", payload: ["text": "late"], expectedUserId: "userA", expectedSessionId: sessionA), "A→B→A late note")
checkStale(sm.updateNote(courId: "cA", noteId: aNoteId, text: "late", expectedUserId: "userA", expectedSessionId: sessionA), "A→B→A late edit")
checkStale(sm.deleteNote(courId: "cA", noteId: aNoteId, expectedUserId: "userA", expectedSessionId: sessionA), "A→B→A late delete")
let delayedIndex = Data(#"{"teclId":"tLate","lectures":{}}"#.utf8)
checkStale(sm.writeSearchIndex(teclId: "tLate", data: delayedIndex, expectedUserId: "userA", expectedSessionId: sessionA), "A→B→A late index")
checkStale(sm.clearAllSearchIndices(expectedUserId: "userA", expectedSessionId: sessionA), "A→B→A late index clear")
checkStale(sm.claimLegacyData(expectedUserId: "userA", expectedSessionId: sessionA), "A→B→A late legacy claim")
checkStale(sm.dismissLegacyData(expectedUserId: "userA", expectedSessionId: sessionA), "A→B→A late legacy dismissal")
let currentNotes = sm.listNotes(courId: "cA", expectedUserId: "userA", expectedSessionId: newSessionA)
let firstNote = (currentNotes.body["notes"] as? [[String: Any]])?.first
check(currentNotes.ok && firstNote?["text"] as? String == "Alice note" &&
      fm.fileExists(atPath: sm.notesDir.appendingPathComponent(aImgName).path),
      "Session current A reads original note and image after stale writes")
check(((sm.listNotes(courId: "cA").body["notes"] as? [[String: Any]])?.count == 1),
      "P1-01 Account A notes intact after logout→demo→B→C→A")
check((sm.readUserData().body["favorites"] as? [String]) == ["favA"],
      "P1-01 Account A userData intact")
let aIdxAll = String(data: sm.readAllSearchIndices(), encoding: .utf8) ?? ""
check(aIdxAll.contains("tA") && !aIdxAll.contains("t-leg") && !aIdxAll.contains("tLate"),
      "P1-01 Account A search indices isolated from B's claimed legacy index")

// === P1-02: Note write failures, invalid PNG, corrupt JSON protection ===
let badPng = sm.createNote(courId: "cErr", payload: ["text": "bad img", "imageDataUrl": "data:image/png;base64," + Data("not a png".utf8).base64EncodedString()])
check(!badPng.ok && badPng.statusCode == 400 && badPng.errorCode == "invalid_image",
      "P1-02 invalid PNG rejected with 400 invalid_image")
let corruptURL = sm.notesDir.appendingPathComponent("cCorrupt.json")
let corruptContent = "{BROKEN JSON!!!"
try! corruptContent.data(using: .utf8)!.write(to: corruptURL)
let imgCountBefore = ((try? fm.contentsOfDirectory(atPath: sm.notesDir.path)) ?? []).filter { $0.hasSuffix(".png") }.count
let corruptRes = sm.createNote(courId: "cCorrupt", payload: ["text": "nope", "imageDataUrl": "data:image/png;base64,\(validPngB64)"])
check(!corruptRes.ok && corruptRes.statusCode == 409 && corruptRes.errorCode == "corrupt_notes_file",
      "P1-02 corrupt JSON returns 409 corrupt_notes_file")
check((try? String(contentsOf: corruptURL, encoding: .utf8)) == corruptContent,
      "P1-02 corrupt JSON original file preserved")
let notesDirFiles = (try? fm.contentsOfDirectory(atPath: sm.notesDir.path)) ?? []
check(notesDirFiles.contains(where: { $0.hasPrefix("cCorrupt.json.corrupt.") && $0.hasSuffix(".bak") }),
      "P1-02 corrupt JSON backup .bak created")
check(notesDirFiles.filter { $0.hasSuffix(".png") }.count == imgCountBefore,
      "P1-02 PNG rolled back when note JSON is corrupt")
check(sm.updateNote(courId: "cCorrupt", noteId: "n1", text: "edit").statusCode == 409,
      "P1-02 updateNote on corrupt JSON returns 409")
check(sm.deleteNote(courId: "cCorrupt", noteId: "n1").statusCode == 409,
      "P1-02 deleteNote on corrupt JSON returns 409")
let delOk = sm.deleteNote(courId: "cA", noteId: aNoteId, expectedUserId: "userA", expectedSessionId: newSessionA)
check(delOk.ok && !fm.fileExists(atPath: sm.notesDir.appendingPathComponent(aImgName).path),
      "P1-02 deleteNote removes note and associated PNG")
if geteuid() != 0 {
    try! fm.setAttributes([.posixPermissions: 0o555], ofItemAtPath: sm.notesDir.path)
    let roRes = sm.createNote(courId: "cRO", payload: ["text": "cannot write"])
    try! fm.setAttributes([.posixPermissions: 0o755], ofItemAtPath: sm.notesDir.path)
    check(!roRes.ok && roRes.statusCode == 500, "P1-02 read-only notes dir returns 500")
}

// === P1-05: HTTP & video validation ===
let sampleUrl = URL(string: "https://ft.nuaa.edu.cn/video.mp4")!
check(StorageManager.validateDownloadHTTPResponse(HTTPURLResponse(url: sampleUrl, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: ["Content-Type": "text/html"])) != nil,
      "P1-05 rejects text/html Content-Type")
check(StorageManager.validateDownloadHTTPResponse(HTTPURLResponse(url: sampleUrl, statusCode: 401, httpVersion: "HTTP/1.1", headerFields: ["Content-Type": "video/mp4"])) != nil,
      "P1-05 rejects HTTP 401")
check(StorageManager.validateDownloadHTTPResponse(HTTPURLResponse(url: URL(string: "https://authserver.nuaa.edu.cn/authserver/login")!, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: ["Content-Type": "video/mp4"])) != nil,
      "P1-05 rejects CAS login redirect")
check(StorageManager.validateDownloadHTTPResponse(HTTPURLResponse(url: sampleUrl, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: ["Content-Type": "video/mp4"])) == nil,
      "P1-05 accepts valid 200 video/mp4")

let fakeMp4 = dataDir.appendingPathComponent("fake.mp4")
try! "<html><body>login</body></html>".prefix(28).data(using: .utf8)!.write(to: fakeMp4)
check(StorageManager.validateDownloadedRawFile(fakeMp4, expectedBytes: -1) != nil,
      "P1-05 raw validator rejects 28-byte HTML")
check(!sm.validatePlayableVideoFile(fakeMp4).valid,
      "P1-05 video validator rejects 28-byte HTML")

let realMp4 = dataDir.appendingPathComponent("real.mp4")
var madeMp4 = false
var nativeEncoderUnavailable = false
do {
    madeMp4 = try makeSyntheticMP4(url: realMp4, durationSec: 1.5)
} catch let error as NSError where error.domain == AVFoundationErrorDomain && error.code == AVError.Code.encoderNotFound.rawValue {
    nativeEncoderUnavailable = true
    print("UNAVAILABLE: native H.264 round trip (AVAssetWriter encoder not found, \(error.code))")
    try writeJPEGFixture(to: realMp4)
    madeMp4 = true
    #if STORAGE_TESTS
    if systemDecoderUnavailable(realMp4) {
        print("UNAVAILABLE: native pixel output (VideoToolbox -12911). Using AVAssetReader + ImageIO on all 6 JPEG frames.")
        sm.testReadVideoFrame = decodeJPEGFrames
    }
    #endif
}
let realSize = ((try? fm.attributesOfItem(atPath: realMp4.path)[.size]) as? Int64) ?? 0
let codec = nativeEncoderUnavailable ? "JPEG" : "H.264"
check(madeMp4 && realSize >= 4096, "P1-05 generated synthetic \(codec) MP4 (\(realSize) bytes)")
let realVal = sm.validatePlayableVideoFile(realMp4)
check(realVal.valid && !realVal.hasAudio && realVal.durationSec > 0.5,
      "P1-05 real video passes validation (dur=\(realVal.durationSec) res=\(realVal.resolution) err=\(realVal.error ?? ""))")

// === P2-01 & Issue 5: Restart recovery, finalize-after-restart, missing part & temp cleanup ===
let userAOffVideos = sm.offlineDir
let userAOffTmp = sm.offlineTmpDir
let userAOffIndex = sm.offlineIndexURL
let userBOffTmp = dataDir.appendingPathComponent("users/userB/offline/tmp", isDirectory: true)
try! fm.createDirectory(at: userBOffTmp, withIntermediateDirectories: true)
let userBSameTaskPart = userBOffTmp.appendingPathComponent("shared-cid_primary.part")
try! Data(repeating: 0xAA, count: 8192).write(to: userBSameTaskPart)

_ = sm.setActiveAccount(userId: "userC", userName: "Carol", orgaName: "NUAA", persistLastActive: false, clearLastActive: false)
try! fm.createDirectory(at: userAOffVideos, withIntermediateDirectories: true)
try! fm.createDirectory(at: userAOffTmp, withIntermediateDirectories: true)

let readyPart = userAOffTmp.appendingPathComponent("fin-ready_primary.part")
if madeMp4 { try! fm.copyItem(at: realMp4, to: readyPart) }
let delPart = userAOffTmp.appendingPathComponent("shared-cid_primary.part")
let delResume = userAOffTmp.appendingPathComponent("shared-cid_primary.resume")
try! Data(repeating: 0xBB, count: 8192).write(to: delPart)
try! Data("resume-stub".utf8).write(to: delResume)
try! "<html>login</html>".data(using: .utf8)!.write(to: userAOffVideos.appendingPathComponent("corrupt_done.mp4"))
if madeMp4 { try! fm.copyItem(at: realMp4, to: userAOffVideos.appendingPathComponent("valid_done.mp4")) }

let idxEntries: [[String: Any]] = [
    [
        "courId": "fin-ready",
        "teclId": "t1",
        "courseName": "C1",
        "lectureTitle": "待封装课次",
        "teacherName": "T1",
        "fileName": "fin-ready_ppt_original.mp4",
        "localUrl": "/local/offline-video/fin-ready_ppt_original.mp4",
        "viewMode": "ppt",
        "quality": "original",
        "progress": 0.9,
        "status": "downloading",
        "totalBytes": realSize,
        "receivedBytes": realSize,
        "createdAt": 2000,
        "primaryUrl": realMp4.absoluteString,
        "primaryPartName": "fin-ready_primary.part",
        "primaryDone": true,
    ],
    [
        "courId": "shared-cid",
        "teclId": "t1",
        "courseName": "C1",
        "lectureTitle": "待删除任务",
        "teacherName": "T1",
        "fileName": "shared-cid_ppt_original.mp4",
        "localUrl": "/local/offline-video/shared-cid_ppt_original.mp4",
        "progress": 0.3,
        "status": "paused",
        "totalBytes": 10000,
        "receivedBytes": 3000,
        "createdAt": 1900,
        "primaryUrl": realMp4.absoluteString,
        "primaryPartName": "shared-cid_primary.part",
        "primaryDone": false,
    ],
    [
        "courId": "missing-part",
        "teclId": "t1",
        "courseName": "C1",
        "lectureTitle": "恢复时发现分片缺失",
        "teacherName": "T1",
        "fileName": "missing-part.mp4",
        "localUrl": "/local/offline-video/missing-part.mp4",
        "progress": 0.9,
        "status": "paused",
        "totalBytes": realSize,
        "receivedBytes": realSize,
        "createdAt": 1004,
        "primaryUrl": realMp4.absoluteString, // file: cannot enqueue a network download
        "primaryPartName": "missing-part_primary.part",
        "primaryDone": true,
    ],
    [
        "courId": "rec-dl-nourl",
        "teclId": "t1",
        "courseName": "C1",
        "lectureTitle": "无URL任务",
        "teacherName": "T1",
        "fileName": "b.mp4",
        "localUrl": "/local/offline-video/b.mp4",
        "progress": 0.2,
        "status": "downloading",
        "totalBytes": 1000,
        "receivedBytes": 200,
        "createdAt": 1001,
    ],
    [
        "courId": "rec-done-bad",
        "teclId": "t1",
        "courseName": "C1",
        "lectureTitle": "损坏完成项",
        "teacherName": "T1",
        "fileName": "corrupt_done.mp4",
        "localUrl": "/local/offline-video/corrupt_done.mp4",
        "progress": 1.0,
        "status": "done",
        "totalBytes": 18,
        "receivedBytes": 18,
        "createdAt": 1002,
    ],
    [
        "courId": "rec-done-ok",
        "teclId": "t1",
        "courseName": "C1",
        "lectureTitle": "有效完成项",
        "teacherName": "T1",
        "fileName": "valid_done.mp4",
        "localUrl": "/local/offline-video/valid_done.mp4",
        "progress": 1.0,
        "status": "done",
        "totalBytes": realSize,
        "receivedBytes": realSize,
        "createdAt": 1003,
    ],
]
try! JSONSerialization.data(withJSONObject: idxEntries, options: [.prettyPrinted]).write(to: userAOffIndex)

// Reload userA offline index (simulates fresh restart with empty in-memory jobContexts)
let restartSessionA = login("userA", "Alice", persist: false)
let recMap = Dictionary(uniqueKeysWithValues: sm.listOffline().map { ($0.courId, $0) })
check(recMap["fin-ready"]?.status == "paused", "P2-01 downloading with ready part recovers to paused")
check(recMap["rec-dl-nourl"]?.status == "error", "P2-01 downloading without URL recovers to error")
check(recMap["rec-done-bad"]?.status == "error", "P1-05/P2-01 corrupt HTML done cache downgraded to error")
check(recMap["rec-done-ok"]?.status == "done" && (recMap["rec-done-ok"]?.durationSec ?? 0) > 0.5,
      "P1-05/P2-01 valid done cache kept with backfilled durationSec")
check(recMap["missing-part"]?.status == "paused" && recMap["missing-part"]?.primaryDone == false,
      "Issue 5 restart clears a stale completed flag for a missing part")
let missingPart = sm.resumeOffline(courId: "missing-part", expectedUserId: "userA", expectedSessionId: restartSessionA)
check(!missingPart.ok && missingPart.statusCode == 409 && missingPart.errorCode == "cannot_resume" &&
      sm.listOffline().first(where: { $0.courId == "missing-part" })?.status == "error",
      "Issue 5 missing part without a usable download URL fails instead of remaining downloading")

// Issue 5a: Resume job whose required parts are ALL already downloaded -> must finalize to `done`!
checkStale(sm.pauseOffline(courId: "fin-ready", expectedUserId: "userA", expectedSessionId: newSessionA), "stale pause")
checkStale(sm.retryOffline(courId: "fin-ready", expectedUserId: "userA", expectedSessionId: newSessionA), "stale retry")
checkStale(sm.resumeOffline(courId: "fin-ready", expectedUserId: "userA", expectedSessionId: newSessionA), "stale resume")
let resFin = sm.resumeOffline(courId: "fin-ready", expectedUserId: "userA", expectedSessionId: restartSessionA)
check(resFin.ok, "Issue 5 resumeOffline on all-parts-ready task succeeds")
let secondResume = sm.resumeOffline(courId: "fin-ready", expectedUserId: "userA", expectedSessionId: restartSessionA)
check(!secondResume.ok && secondResume.statusCode == 404 && secondResume.errorCode == "not_paused",
      "Issue 5 repeated resume is rejected once finalization has started")
let finished = waitUntil(5.0) {
    sm.listOffline().first(where: { $0.courId == "fin-ready" })?.status == "done"
}
let finRec = sm.listOffline().first(where: { $0.courId == "fin-ready" })
check(finished && fm.fileExists(atPath: userAOffVideos.appendingPathComponent("fin-ready_ppt_original.mp4").path) && !fm.fileExists(atPath: readyPart.path),
      "Issue 5 all-parts-ready task actually finalizes to done & cleans .part (status=\(finRec?.status ?? "nil") err=\(finRec?.error ?? ""))")

// Issue 5b: Delete paused task after restart (empty jobContexts) -> MUST remove .part & .resume for userA only!
checkStale(sm.deleteOffline(courId: "shared-cid", expectedUserId: "userA", expectedSessionId: newSessionA), "stale cache delete")
check(fm.fileExists(atPath: delPart.path) && fm.fileExists(atPath: delResume.path),
      "Session late deletion left both paused task files untouched")
let delRes = sm.deleteOffline(courId: "shared-cid", expectedUserId: "userA", expectedSessionId: restartSessionA)
check(delRes.ok, "Issue 5 deleteOffline after restart succeeds")
check(!fm.fileExists(atPath: delPart.path) && !fm.fileExists(atPath: delResume.path),
      "Issue 5 deleteOffline removes userA .part and .resume even without in-memory context")
check(fm.fileExists(atPath: userBSameTaskPart.path),
      "Issue 5 deleteOffline does NOT touch userB's same-courId .part file")

// Breakpoint resume helpers: Content-Range + 416 + retryOffline .part preservation
check(StorageManager.parseContentRange("bytes 1024-2047/4096", expectedStart: 1024, contentLength: 1024) == 4096,
      "Range parse accepts valid 206 Content-Range")
check(StorageManager.parseContentRange("bytes 512-2047/4096", expectedStart: 1024, contentLength: 1536) == nil,
      "Range parse rejects mismatched start offset")
check(StorageManager.parseContentRange("bytes 1024-2047/4096", expectedStart: 1024, contentLength: 500) == nil,
      "Range parse rejects mismatched Content-Length")
check(StorageManager.parseContentRange("invalid", expectedStart: 0, contentLength: 0) == nil,
      "Range parse rejects malformed header")
check(StorageManager.is416Satisfied(contentRange: "bytes */2048", existingBytes: 2048),
      "416 check accepts exact satisfied bytes */N")
check(!StorageManager.is416Satisfied(contentRange: "bytes */4096", existingBytes: 2048),
      "416 check rejects mismatched total")
check(!StorageManager.is416Satisfied(contentRange: "bytes */512", existingBytes: 512),
      "416 check rejects tiny partial file")

let retryErrPart = userAOffTmp.appendingPathComponent("retry-err_primary.part")
try! Data(repeating: 0x11, count: 4096).write(to: retryErrPart)
let corruptCachePart = userAOffTmp.appendingPathComponent("corrupt-cache_primary.part")
try! Data(repeating: 0x22, count: 4096).write(to: corruptCachePart)
let resumeIdx: [[String: Any]] = [
    [
        "courId": "retry-err",
        "teclId": "t1",
        "courseName": "断点测试",
        "lectureTitle": "第1节",
        "teacherName": "李野",
        "fileName": "retry-err_ppt_original.mp4",
        "localUrl": "/local/offline-video/retry-err_ppt_original.mp4",
        "viewMode": "ppt",
        "quality": "original",
        "stage": "失败",
        "progress": 0.4,
        "status": "error",
        "totalBytes": 10240,
        "receivedBytes": 4096,
        "error": "登录已失效或无权限访问，请重新登录后重试",
        "createdAt": 2001,
        "primaryUrl": "https://vodserver.nuaa.edu.cn/old.mp4",
        "primaryPartName": "retry-err_primary.part",
        "primaryDone": false,
    ],
    [
        "courId": "corrupt-cache",
        "teclId": "t2",
        "courseName": "异常缓存测试",
        "lectureTitle": "第2节",
        "teacherName": "李野",
        "fileName": "corrupt-cache_ppt_original.mp4",
        "localUrl": "/local/offline-video/corrupt-cache_ppt_original.mp4",
        "viewMode": "ppt",
        "quality": "original",
        "stage": "缓存异常",
        "progress": 1.0,
        "status": "error",
        "totalBytes": 4096,
        "receivedBytes": 4096,
        "error": "缓存文件无效或已损坏",
        "createdAt": 2000,
        "primaryUrl": "https://vodserver.nuaa.edu.cn/old2.mp4",
        "primaryPartName": "corrupt-cache_primary.part",
        "primaryDone": false,
    ],
]
_ = login("userB", "Bob", persist: false)
try! JSONSerialization.data(withJSONObject: resumeIdx, options: [.prettyPrinted]).write(to: userAOffIndex)
let resumeSessionA = login("userA", "Alice", persist: false)
let retryErrRes = sm.retryOffline(
    courId: "retry-err",
    primaryUrl: "https://vodserver.nuaa.edu.cn/fresh.mp4",
    expectedUserId: "userA",
    expectedSessionId: resumeSessionA
)
let retryErrRec = sm.listOffline().first(where: { $0.courId == "retry-err" })
check(retryErrRes.ok && fm.fileExists(atPath: retryErrPart.path) && retryErrRec?.primaryUrl == "https://vodserver.nuaa.edu.cn/fresh.mp4" && (retryErrRec?.receivedBytes ?? 0) >= 4096,
      "retryOffline on error preserves valid .part bytes and applies refreshed NUAA URL (ok=\(retryErrRes.ok) err=\(retryErrRes.errorMessage ?? "") url=\(retryErrRec?.primaryUrl ?? "nil") recv=\(retryErrRec?.receivedBytes ?? -1))")
_ = sm.pauseOffline(courId: "retry-err", expectedUserId: "userA", expectedSessionId: resumeSessionA)

let corruptRetryRes = sm.retryOffline(
    courId: "corrupt-cache",
    primaryUrl: "https://vodserver.nuaa.edu.cn/fresh2.mp4",
    expectedUserId: "userA",
    expectedSessionId: resumeSessionA
)
check(corruptRetryRes.ok && !fm.fileExists(atPath: corruptCachePart.path),
      "retryOffline on 缓存异常 cleans stale .part before re-downloading (ok=\(corruptRetryRes.ok) err=\(corruptRetryRes.errorMessage ?? "") exists=\(fm.fileExists(atPath: corruptCachePart.path)))")
_ = sm.pauseOffline(courId: "corrupt-cache", expectedUserId: "userA", expectedSessionId: resumeSessionA)

print("\nSUMMARY: passed=\(passed) failed=\(failed) nativeH264=\(nativeEncoderUnavailable ? "unavailable" : "attempted")")
exit(failed == 0 ? 0 : 1)
