package edu.nuaa.butian

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import java.util.Base64
import java.util.concurrent.atomic.AtomicBoolean

class StorageManagerTest {
    @get:Rule
    val tmp = TemporaryFolder()

    private fun newManager(): StorageManager = StorageManager(tmp.newFolder("butian"))

    @Test
    fun accountBindingAndSessionMismatchReturns409() {
        val mgr = newManager()
        val state = mgr.setActiveAccount("u1", "Alice", "NUAA", persistLastActive = true, clearLastActive = false)
        assertEquals("u1", state.getString("activeUserId"))
        val sess = state.getString("sessionId")
        assertTrue(sess.isNotEmpty())

        val ok = mgr.readPrefs(sharedOnly = false, expectedUserId = "u1", expectedSessionId = sess)
        assertTrue(ok.ok)
        assertEquals(200, ok.statusCode)

        val mismatchUser = mgr.readPrefs(sharedOnly = false, expectedUserId = "u2", expectedSessionId = sess)
        assertFalse(mismatchUser.ok)
        assertEquals(409, mismatchUser.statusCode)
        assertEquals("account_mismatch", mismatchUser.errorCode)

        val mismatchSess = mgr.readPrefs(sharedOnly = false, expectedUserId = "u1", expectedSessionId = "wrong")
        assertFalse(mismatchSess.ok)
        assertEquals(409, mismatchSess.statusCode)
        assertEquals("account_mismatch", mismatchSess.errorCode)
    }

    @Test
    fun prefsSeparateSharedAndPerAccountLearningData() {
        val mgr = newManager()
        val s1 = mgr.setActiveAccount("u1", "Alice", "NUAA", true, false)
        val sess1 = s1.getString("sessionId")

        val body1 = JSONObject()
            .put("theme", "light")
            .put("favorites", JSONArray().put("courseA"))
            .toString().toByteArray(Charsets.UTF_8)
        assertTrue(mgr.writePrefs(body1, "u1", sess1).ok)

        val s2 = mgr.setActiveAccount("u2", "Bob", "NUAA", true, false)
        val sess2 = s2.getString("sessionId")
        val p2 = mgr.readPrefs(sharedOnly = false, expectedUserId = "u2", expectedSessionId = sess2)
        assertTrue(p2.ok)
        assertEquals("light", p2.body.optString("theme"))
        assertFalse(p2.body.has("favorites"))
    }

    @Test
    fun notesCrudAndPngHeaderValidation() {
        val mgr = newManager()
        val s = mgr.setActiveAccount("u1", "Alice", "NUAA", true, false)
        val sess = s.getString("sessionId")

        // Reject invalid PNG
        val badRes = mgr.createNote(
            "c1",
            JSONObject().put("timeSec", 10.5).put("text", "bad").put("imageDataUrl", "data:image/png;base64," + Base64.getEncoder().encodeToString("not-png".toByteArray())),
            "u1",
            sess,
        )
        assertFalse(badRes.ok)
        assertEquals(400, badRes.statusCode)

        // Accept valid PNG magic header
        val validPng = byteArrayOf(0x89.toByte(), 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00)
        val createRes = mgr.createNote(
            "c1",
            JSONObject().put("timeSec", 42.0).put("text", "hello").put("imageDataUrl", "data:image/png;base64," + Base64.getEncoder().encodeToString(validPng)),
            "u1",
            sess,
        )
        assertTrue(createRes.ok)
        val note = createRes.body.getJSONObject("note")
        val noteId = note.getString("id")
        val imageName = note.getString("imageName")
        assertNotNull(mgr.resolveNoteImage(imageName, "u1", sess).file)

        val upd = mgr.updateNote("c1", noteId, "updated text", "u1", sess)
        assertTrue(upd.ok)
        assertEquals("updated text", upd.body.getJSONObject("note").getString("text"))

        val del = mgr.deleteNote("c1", noteId, "u1", sess)
        assertTrue(del.ok)
        assertEquals(0, mgr.listNotes("c1", "u1", sess).body.getJSONArray("notes").length())
    }

    @Test
    fun searchIndexRoundTripAndClear() {
        val mgr = newManager()
        val s = mgr.setActiveAccount("u1", "Alice", "NUAA", true, false)
        val sess = s.getString("sessionId")

        val payload = JSONObject().put("teclId", "t100").put("title", "高数").toString().toByteArray(Charsets.UTF_8)
        assertTrue(mgr.writeSearchIndex("t100", payload, "u1", sess).ok)

        val all = mgr.readAllSearchIndices("u1", sess)
        assertTrue(all.ok)
        assertTrue(all.body.getJSONObject("courses").has("t100"))

        assertTrue(mgr.clearAllSearchIndices("u1", sess).ok)
        assertEquals(0, mgr.readAllSearchIndices("u1", sess).body.getJSONObject("courses").length())
    }

    @Test
    fun downloadRedirectPolicyKeepsRedirectsOnHttpsNuaaHosts() {
        assertEquals(
            "https://ft.nuaa.edu.cn/video.mp4",
            StorageManager.resolveAllowedNuaaRedirect(
                "https://ft.nuaa.edu.cn/start",
                "/video.mp4",
            ),
        )
        assertEquals(
            "https://vodserver.nuaa.edu.cn/video.mp4",
            StorageManager.resolveAllowedNuaaRedirect(
                "https://ft.nuaa.edu.cn/start",
                "https://vodserver.nuaa.edu.cn/video.mp4",
            ),
        )
        assertEquals(
            null,
            StorageManager.resolveAllowedNuaaRedirect(
                "https://ft.nuaa.edu.cn/start",
                "https://evil.example/video.mp4",
            ),
        )
        assertEquals(
            null,
            StorageManager.resolveAllowedNuaaRedirect(
                "https://ft.nuaa.edu.cn/start",
                "http://vodserver.nuaa.edu.cn/video.mp4",
            ),
        )
        assertEquals(
            null,
            StorageManager.resolveAllowedNuaaRedirect(
                "https://ft.nuaa.edu.cn/start",
                "https://authserver.nuaa.edu.cn/authserver/login",
            ),
        )
        assertEquals(
            null,
            StorageManager.resolveAllowedNuaaRedirect(
                "https://ft.nuaa.edu.cn/start",
                "https://ft.nuaa.edu.cn/login?service=x",
            ),
        )
    }

    @Test
    fun resolveCoursewareUrlSupportsApiRelativeAndRejectsUnsafeTargets() {
        assertEquals(
            "https://ft.nuaa.edu.cn/jy-application-resourcemanage/v1/course/ai/ppt/download/pdf?courseId=1",
            StorageManager.resolveCoursewareUrl("/api/v1/course/ai/ppt/download/pdf?courseId=1"),
        )
        assertEquals(
            "https://vodserver.nuaa.edu.cn/files/a.pdf",
            StorageManager.resolveCoursewareUrl("https://vodserver.nuaa.edu.cn/files/a.pdf"),
        )
        assertEquals(null, StorageManager.resolveCoursewareUrl("https://authserver.nuaa.edu.cn/authserver/login"))
        assertEquals(null, StorageManager.resolveCoursewareUrl("https://evil.example/a.pdf"))
        assertEquals(null, StorageManager.resolveCoursewareUrl("http://ft.nuaa.edu.cn/a.pdf"))
    }

    @Test
    fun validateCoursewareBytesAcceptsPdfAndRejectsHtmlOrJson() {
        assertEquals(
            null,
            StorageManager.validateCoursewareBytes("application/pdf", "%PDF-1.7\n...".toByteArray(), true),
        )
        assertNotNull(
            StorageManager.validateCoursewareBytes("text/html; charset=utf-8", "<!doctype html><html>".toByteArray(), true),
        )
        assertNotNull(
            StorageManager.validateCoursewareBytes("application/json", "{\"error\":\"unauth\"}".toByteArray(), true),
        )
        assertNotNull(
            StorageManager.validateCoursewareBytes("application/pdf", "not-a-pdf".toByteArray(), true),
        )
    }

    @Test
    fun uniqueZipEntryNameDeduplicatesCollidingEntries() {
        val used = mutableSetOf<String>()
        assertEquals("sub.srt", StorageManager.uniqueZipEntryName("sub.srt", used))
        assertEquals("sub-2.srt", StorageManager.uniqueZipEntryName("sub.srt", used))
        assertEquals("SUB-3.SRT", StorageManager.uniqueZipEntryName("SUB.SRT", used))
    }

    @Test
    fun wrapLinesByWidthPreservesNewlinesAndWrapsWideText() {
        val wrapped = StorageManager.wrapLinesByWidth(
            "第一行\nabcdefghij",
            maxWidth = 40f,
            measureWidth = { s -> s.length * 10f },
        )
        assertEquals(listOf("第一行", "abcd", "efgh", "ij"), wrapped)
    }

    @Test
    fun exportMarkdownDeduplicatesImageNamesAndReportsImagesCopied() {
        val mgr = newManager()
        val state = mgr.setActiveAccount("u1", "Alice", "NUAA", true, false)
        val sess = state.getString("sessionId")
        val validPng = byteArrayOf(0x89.toByte(), 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00)
        val created = mgr.createNote(
            "c1",
            JSONObject()
                .put("timeSec", 12.0)
                .put("text", "note")
                .put("imageDataUrl", "data:image/png;base64," + Base64.getEncoder().encodeToString(validPng)),
            "u1",
            sess,
        )
        val imageName = created.body.getJSONObject("note").getString("imageName")

        val res = mgr.exportMarkdown(
            JSONObject()
                .put("filename", "notes.md")
                .put("content", "# test")
                .put("imageNames", JSONArray().put(imageName).put(imageName)),
            "u1",
            sess,
        )
        assertTrue(res.ok)
        assertEquals(1, res.body.getInt("imagesCopied"))
        mgr.shutdown()
    }

    @Test
    fun setActiveAccountCancelsActiveJobsForPreviousAccount() {
        val mgr = newManager()
        mgr.setActiveAccount("u1", "Alice", "NUAA", true, false)

        val jobClass = Class.forName("edu.nuaa.butian.StorageManager\$DownloadJob")
        val ctor = jobClass.getDeclaredConstructor(
            String::class.java,
            String::class.java,
            AtomicBoolean::class.java,
            AtomicBoolean::class.java,
            Map::class.java,
            Map::class.java,
            java.util.concurrent.Future::class.java,
        ).apply { isAccessible = true }
        val cancelled = AtomicBoolean(false)
        val job = ctor.newInstance(
            "u1",
            "cour-1",
            cancelled,
            AtomicBoolean(false),
            mutableMapOf<String, Long>(),
            mutableMapOf<String, File>(),
            null,
        )
        val jobsField = StorageManager::class.java.getDeclaredField("downloadJobs").apply { isAccessible = true }
        @Suppress("UNCHECKED_CAST")
        val jobs = jobsField.get(mgr) as MutableMap<Any, Any>
        jobs["u1|cour-1"] = job

        mgr.setActiveAccount("u2", "Bob", "NUAA", true, false)
        assertTrue(cancelled.get())
        assertTrue(jobs.isEmpty())
        mgr.shutdown()
    }

    @Test
    fun nuaaUrlWhitelist() {
        assertTrue(StorageManager.isAllowedNuaaUrl("https://ft.nuaa.edu.cn/video.mp4"))
        assertTrue(StorageManager.isAllowedNuaaUrl("https://vodserver.nuaa.edu.cn/stream.m3u8"))
        assertFalse(StorageManager.isAllowedNuaaUrl("http://ft.nuaa.edu.cn/video.mp4"))
        assertFalse(StorageManager.isAllowedNuaaUrl("https://evil.com/nuaa.edu.cn/a.mp4"))
        assertFalse(StorageManager.isAllowedNuaaUrl("file:///etc/passwd"))
        assertFalse(StorageManager.isAllowedNuaaUrl("https://nuaa.edu.cn.evil.com/a.mp4"))
    }

    @Test
    fun deletingUnknownNoteReturnsNotFound() {
        val mgr = newManager()
        val state = mgr.setActiveAccount("u1", "Alice", "NUAA", true, false)
        val result = mgr.deleteNote("c1", "missing", "u1", state.getString("sessionId"))

        assertFalse(result.ok)
        assertEquals(404, result.statusCode)
        assertEquals("not_found", result.errorCode)
    }

    @Test
    fun restoresPersistedLastActiveAccountOnStartup() {
        val baseDir = tmp.newFolder("butian")
        val first = StorageManager(baseDir)
        first.setActiveAccount("u1", "Alice", "NUAA", true, false)

        val restarted = StorageManager(baseDir)
        val state = restarted.getAccountState()

        assertEquals("u1", state.getString("activeUserId"))
        assertEquals("u1", state.getJSONObject("lastActiveAccount").getString("id"))
    }

    @Test
    fun pauseOfflinePersistsPausedStateForResumeAfterWorkerStops() {
        val baseDir = tmp.newFolder("butian")
        val mgr = StorageManager(baseDir)
        val state = mgr.setActiveAccount("u1", "Alice", "NUAA", true, false)
        val session = state.getString("sessionId")

        // Seed the same record shape used by the download worker. This keeps
        // the test deterministic without requiring campus-network access.
        val recordsDir = java.io.File(baseDir, "users/u1/offline").apply { mkdirs() }
        java.io.File(recordsDir, "records.json").writeText(
            JSONArray().put(
                JSONObject()
                    .put("courId", "cour-1")
                    .put("status", "downloading")
                    .put("stage", "下载中")
                    .put("progress", 0.25),
            ).toString(),
            Charsets.UTF_8,
        )

        val paused = mgr.pauseOffline("cour-1", "u1", session)
        assertTrue(paused.ok)
        assertEquals("paused", paused.body.getJSONObject("record").getString("status"))
        assertEquals("已暂停", paused.body.getJSONObject("record").getString("stage"))

        val listed = mgr.listOfflineRecords("u1", session)
        val record = listed.body.getJSONArray("records").getJSONObject(0)
        assertEquals("paused", record.getString("status"))
        assertEquals("已暂停", record.getString("stage"))
        mgr.shutdown()
    }

    @Test
    fun inactiveDownloadWorkerReleasesItsJobSlot() {
        val mgr = newManager()
        mgr.setActiveAccount("u1", "Alice", "NUAA", true, false)

        // Exercise the same cleanup path used when a worker observes pause or
        // cancellation after its last network part has completed.
        val jobClass = Class.forName("edu.nuaa.butian.StorageManager\$DownloadJob")
        val ctor = jobClass.getDeclaredConstructor(
            String::class.java,
            String::class.java,
            AtomicBoolean::class.java,
            AtomicBoolean::class.java,
            Map::class.java,
            Map::class.java,
            java.util.concurrent.Future::class.java,
        ).apply { isAccessible = true }
        val job = ctor.newInstance(
            "u1",
            "cour-1",
            AtomicBoolean(false),
            AtomicBoolean(true),
            mutableMapOf<String, Long>(),
            mutableMapOf<String, File>(),
            null,
        )

        val jobsField = StorageManager::class.java.getDeclaredField("downloadJobs").apply { isAccessible = true }
        @Suppress("UNCHECKED_CAST")
        val jobs = jobsField.get(mgr) as MutableMap<Any, Any>
        jobs["u1|cour-1"] = job

        val release = StorageManager::class.java
            .getDeclaredMethod("releaseInactiveJob", jobClass)
            .apply { isAccessible = true }
        release.invoke(mgr, job)

        assertTrue(jobs.isEmpty())
        mgr.shutdown()
    }

    @Test
    fun retryOfflinePreservesPartialBytesAndUpdatesRefreshedUrls() {
        val baseDir = tmp.newFolder("butian")
        val mgr = StorageManager(baseDir)
        val state = mgr.setActiveAccount("u1", "Alice", "NUAA", true, false)
        val session = state.getString("sessionId")

        val offlineDir = File(baseDir, "users/u1/offline").apply { mkdirs() }
        val tmpDir = File(offlineDir, "tmp").apply { mkdirs() }
        val partFile = File(tmpDir, "cour_1_primary.part")
        partFile.writeBytes(ByteArray(1024) { 7 })

        File(offlineDir, "records.json").writeText(
            JSONArray().put(
                JSONObject()
                    .put("courId", "cour_1")
                    .put("status", "error")
                    .put("stage", "失败")
                    .put("fileName", "cour_1_primary.mp4")
                    .put("primaryUrl", "https://vodserver.nuaa.edu.cn/old.mp4")
                    .put("totalBytes", 4096)
                    .put("receivedBytes", 1024),
            ).toString(),
            Charsets.UTF_8,
        )

        val retried = mgr.retryOffline(
            "cour_1",
            "u1",
            session,
            primaryUrl = "https://vodserver.nuaa.edu.cn/fresh.mp4",
        )
        assertTrue(retried.ok)
        assertTrue(partFile.exists())
        assertEquals(1024L, partFile.length())
        val rec = retried.body.getJSONObject("record")
        assertEquals("https://vodserver.nuaa.edu.cn/fresh.mp4", rec.getString("primaryUrl"))
        assertEquals(1024L, rec.getLong("receivedBytes"))
        assertEquals(0.25, rec.getDouble("progress"), 0.01)
        mgr.shutdown()
    }

    @Test
    fun sharedPrefsPersistVideoPreloadAndAutoCheckUpdate() {
        val mgr = newManager()
        val body = JSONObject()
            .put("videoPreload", false)
            .put("autoCheckUpdate", false)
            .toString()
            .toByteArray(Charsets.UTF_8)
        assertTrue(mgr.writePrefs(body, null, null).ok)
        val read = mgr.readPrefs(sharedOnly = true, expectedUserId = null, expectedSessionId = null)
        assertTrue(read.ok)
        assertEquals(false, read.body.getBoolean("videoPreload"))
        assertEquals(false, read.body.getBoolean("autoCheckUpdate"))
        mgr.shutdown()
    }

    @Test
    fun resumeAndRetryOfflineUpdateRefreshedUrlsIncludingAudio() {
        val baseDir = tmp.newFolder("butian_resume")
        val mgr = StorageManager(baseDir)
        val state = mgr.setActiveAccount("u1", "Alice", "NUAA", true, false)
        val session = state.getString("sessionId")

        val offlineDir = File(baseDir, "users/u1/offline").apply { mkdirs() }
        File(offlineDir, "records.json").writeText(
            JSONArray()
                .put(
                    JSONObject()
                        .put("courId", "cour_p")
                        .put("status", "paused")
                        .put("stage", "已暂停")
                        .put("fileName", "cour_p_primary.mp4")
                        .put("secondaryFileName", "cour_p_secondary.mp4")
                        .put("primaryUrl", "https://vodserver.nuaa.edu.cn/old_p.mp4")
                        .put("secondaryUrl", "https://vodserver.nuaa.edu.cn/old_s.mp4")
                        .put("audioUrl", "https://vodserver.nuaa.edu.cn/old_a.mp4"),
                )
                .put(
                    JSONObject()
                        .put("courId", "cour_e")
                        .put("status", "error")
                        .put("stage", "失败")
                        .put("fileName", "cour_e_primary.mp4")
                        .put("primaryUrl", "https://vodserver.nuaa.edu.cn/old_ep.mp4")
                        .put("audioUrl", "https://vodserver.nuaa.edu.cn/old_ea.mp4"),
                )
                .toString(),
            Charsets.UTF_8,
        )

        val resumed = mgr.resumeOffline(
            "cour_p",
            "u1",
            session,
            primaryUrl = "https://vodserver.nuaa.edu.cn/new_p.mp4",
            secondaryUrl = "https://vodserver.nuaa.edu.cn/new_s.mp4",
            audioUrl = "https://vodserver.nuaa.edu.cn/new_a.mp4",
        )
        assertTrue(resumed.ok)
        val rRec = resumed.body.getJSONObject("record")
        assertEquals("https://vodserver.nuaa.edu.cn/new_p.mp4", rRec.getString("primaryUrl"))
        assertEquals("https://vodserver.nuaa.edu.cn/new_s.mp4", rRec.getString("secondaryUrl"))
        assertEquals("https://vodserver.nuaa.edu.cn/new_a.mp4", rRec.getString("audioUrl"))

        val retried = mgr.retryOffline(
            "cour_e",
            "u1",
            session,
            audioUrl = "https://vodserver.nuaa.edu.cn/new_ea.mp4",
        )
        assertTrue(retried.ok)
        assertEquals("https://vodserver.nuaa.edu.cn/new_ea.mp4", retried.body.getJSONObject("record").getString("audioUrl"))
        mgr.shutdown()
    }
}
