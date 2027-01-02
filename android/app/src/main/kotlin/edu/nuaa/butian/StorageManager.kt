package edu.nuaa.butian

import android.content.Context
import android.content.Intent
import android.graphics.BitmapFactory
import android.graphics.Paint
import android.graphics.RectF
import android.graphics.pdf.PdfDocument
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.OkHttpClient
import okhttp3.Request
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.text.SimpleDateFormat
import java.util.Date
import java.net.URLDecoder
import java.util.Locale
import java.util.Base64
import java.util.UUID
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.Future
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.zip.ZipEntry
import java.util.zip.ZipOutputStream

data class StorageApiResult(
    val ok: Boolean,
    val statusCode: Int,
    val body: JSONObject,
    val errorCode: String? = null,
    val errorMessage: String? = null,
) {
    fun toResponseJson(): JSONObject {
        if (ok) return body
        val out = JSONObject(body.toString())
        out.put("error", errorMessage ?: "操作失败")
        if (!errorCode.isNullOrEmpty()) {
            out.put("errorCode", errorCode)
        }
        return out
    }
}

data class ResolvedFile(
    val file: File? = null,
    val error: StorageApiResult? = null,
)

/**
 * Multi-account local storage manager matching macos/Sources/StorageManager.swift
 * and the /local/... API contract expected by web/src/services/api.ts.
 */
class StorageManager(
    val baseDir: File,
    val exportCacheDir: File = File(baseDir, "exports"),
    private val onShareTextFile: ((file: File, mimeType: String, title: String) -> Unit)? = null,
    private val cookieStore: CookieStore? = null,
    private val appContext: Context? = null,
) {
    private val lock = Any()
    private val prefsFile = File(baseDir, "prefs.json")
    private val accountsMetaFile = File(baseDir, "accounts.json")
    private val usersDir = File(baseDir, "users")

    private var activeUserId: String? = null
    private var sessionId: String = UUID.randomUUID().toString()
    private val downloadExecutor = Executors.newFixedThreadPool(2)
    private val downloadJobs = mutableMapOf<String, DownloadJob>()
    private val httpClient = OkHttpClient.Builder()
        // Video and PDF downloads must validate every redirect target before
        // following it. OkHttp's automatic redirect handling could otherwise
        // send campus cookies or bytes to an arbitrary host.
        .followRedirects(false)
        .followSslRedirects(false)
        .connectTimeout(20, TimeUnit.SECONDS)
        .readTimeout(60, TimeUnit.SECONDS)
        .build()

    private data class DownloadJob(
        val userId: String,
        val courId: String,
        val cancelled: AtomicBoolean = AtomicBoolean(false),
        val paused: AtomicBoolean = AtomicBoolean(false),
        val partTotals: MutableMap<String, Long> = mutableMapOf(),
        val partFiles: MutableMap<String, File> = mutableMapOf(),
        var future: Future<*>? = null,
    ) {
        @Volatile var activeCall: okhttp3.Call? = null
        val finished = CountDownLatch(1)
        @Volatile var previousJob: DownloadJob? = null
        var lastSpeedBytes: Long = 0L
        var lastSpeedTimeMs: Long = 0L
        var currentSpeedBps: Long = 0L

        fun cancelTransport() {
            activeCall?.cancel()
        }
    }

    private data class DownloadPart(
        val role: String,
        val url: String,
        val temp: File,
        val destination: File,
    )

    private enum class DownloadOutcome { DONE, PAUSED, CANCELLED }

    init {
        baseDir.mkdirs()
        usersDir.mkdirs()
        exportCacheDir.mkdirs()
        // Restore the last explicitly persisted account after process recreation.
        // A fresh session ID is retained, so callers still need to bind with the
        // current account state before making account-scoped mutations.
        activeUserId = readJsonObjectOrDefault(accountsMetaFile)
            .optJSONObject("lastActiveAccount")
            ?.optString("id", "")
            ?.trim()
            ?.takeIf { it.isNotEmpty() }
    }

    fun shutdown() {
        synchronized(lock) {
            downloadJobs.values.forEach { cancelJobLocked(it) }
            downloadJobs.clear()
        }
        downloadExecutor.shutdownNow()
        appContext?.stopService(Intent(appContext, OfflineDownloadService::class.java))
    }

    private fun cancelJobLocked(job: DownloadJob, markCancelled: Boolean = true) {
        if (markCancelled) {
            job.cancelled.set(true)
        }
        job.cancelTransport()
        if (markCancelled) {
            job.future?.cancel(true)
        }
    }

    fun getAccountState(): JSONObject = synchronized(lock) {
        buildAccountStateLocked()
    }

    fun setActiveAccount(
        userId: String?,
        userName: String?,
        orgaName: String?,
        persistLastActive: Boolean,
        clearLastActive: Boolean,
    ): JSONObject = synchronized(lock) {
        val cleaned = userId?.trim()?.takeIf { it.isNotEmpty() }
        val previousUserId = activeUserId
        if (previousUserId != null && previousUserId != cleaned) {
            val staleKeys = downloadJobs.entries
                .filter { it.value.userId == previousUserId }
                .map { it.key }
            for (k in staleKeys) {
                val job = downloadJobs.remove(k) ?: continue
                job.paused.set(true)
                cancelJobLocked(job)
                findOfflineRecordLocked(job.userId, job.courId)?.let { rec ->
                    if (rec.optString("status") == "downloading") {
                        rec.put("status", "paused")
                            .put("stage", "切换账号已暂停")
                            .put("speedBytesPerSec", 0)
                        upsertOfflineRecordLocked(job.userId, rec)
                    }
                }
            }
            stopDownloadServiceIfIdle()
        }
        activeUserId = cleaned
        sessionId = UUID.randomUUID().toString()

        val meta = readJsonObjectOrDefault(accountsMetaFile)
        val known = meta.optJSONArray("knownAccounts") ?: JSONArray()
        val now = System.currentTimeMillis()

        if (clearLastActive) {
            meta.remove("lastActiveAccount")
        }

        if (cleaned != null) {
            ensureUserDirs(cleaned)
            val entry = JSONObject()
                .put("id", cleaned)
                .put("userName", userName?.trim().orEmpty())
                .put("orgaName", orgaName?.trim().orEmpty())
                .put("updatedAt", now)

            val updatedKnown = JSONArray()
            var replaced = false
            for (i in 0 until known.length()) {
                val item = known.optJSONObject(i) ?: continue
                if (item.optString("id") == cleaned) {
                    val merged = JSONObject()
                        .put("id", cleaned)
                        .put("userName", entry.optString("userName").ifEmpty { item.optString("userName") })
                        .put("orgaName", entry.optString("orgaName").ifEmpty { item.optString("orgaName") })
                        .put("updatedAt", now)
                    updatedKnown.put(merged)
                    replaced = true
                } else {
                    updatedKnown.put(item)
                }
            }
            if (!replaced) {
                updatedKnown.put(entry)
            }
            meta.put("knownAccounts", updatedKnown)

            if (persistLastActive) {
                meta.put("lastActiveAccount", entry)
            }
        }

        writeJsonAtomically(accountsMetaFile, meta)
        buildAccountStateLocked()
    }

    private fun buildAccountStateLocked(): JSONObject {
        val meta = readJsonObjectOrDefault(accountsMetaFile)
        val known = meta.optJSONArray("knownAccounts") ?: JSONArray()
        val lastActive = meta.optJSONObject("lastActiveAccount")
        val legacy = JSONObject()
            .put("hasUnclaimed", false)
            .put("notesCount", 0)
            .put("offlineCount", 0)
            .put("searchIndexCount", 0)
            .put("hasLearningPrefs", false)
        return JSONObject()
            .put("sessionId", sessionId)
            .put("activeUserId", activeUserId ?: JSONObject.NULL)
            .put("lastActiveAccount", lastActive ?: JSONObject.NULL)
            .put("knownAccounts", known)
            .put("legacyData", legacy)
    }

    fun claimLegacyData(expectedUserId: String?, expectedSessionId: String?): StorageApiResult = synchronized(lock) {
        verifyAccountLocked(expectedUserId, expectedSessionId)?.let { return it }
        StorageApiResult(
            ok = true,
            statusCode = 200,
            body = JSONObject()
                .put("claimed", false)
                .put("message", "没有待导入的旧版数据")
                .put(
                    "legacyData",
                    JSONObject()
                        .put("hasUnclaimed", false)
                        .put("notesCount", 0)
                        .put("offlineCount", 0)
                        .put("searchIndexCount", 0)
                        .put("hasLearningPrefs", false),
                ),
        )
    }

    fun dismissLegacyData(expectedUserId: String?, expectedSessionId: String?): StorageApiResult = synchronized(lock) {
        verifyAccountLocked(expectedUserId, expectedSessionId)?.let { return it }
        StorageApiResult(ok = true, statusCode = 200, body = JSONObject().put("ok", true))
    }

    fun readPrefs(sharedOnly: Boolean, expectedUserId: String?, expectedSessionId: String?): StorageApiResult =
        synchronized(lock) {
            if (!sharedOnly) {
                verifyAccountLocked(expectedUserId, expectedSessionId)?.let { return it }
            }
            val shared = readJsonObjectOrDefault(prefsFile)
            val result = JSONObject()
            for (k in SHARED_PREF_KEYS) {
                if (shared.has(k)) result.put(k, shared.get(k))
            }
            if (!sharedOnly) {
                val uid = activeUserId ?: return authError()
                val userPrefs = readJsonObjectOrDefault(userPrefsFile(uid))
                for (k in LEARNING_PREF_KEYS) {
                    if (userPrefs.has(k)) result.put(k, userPrefs.get(k))
                }
            }
            StorageApiResult(ok = true, statusCode = 200, body = result)
        }

    fun writePrefs(rawBody: ByteArray, expectedUserId: String?, expectedSessionId: String?): StorageApiResult =
        synchronized(lock) {
            val incoming = parseJsonObject(rawBody)
                ?: return StorageApiResult(false, 400, JSONObject(), "invalid_json", "无效的 JSON 数据")

            val keys = incoming.keys().asSequence().toList()
            val touchesLearning = keys.any { it in LEARNING_PREF_KEYS }
            if (touchesLearning) {
                verifyAccountLocked(expectedUserId, expectedSessionId)?.let { return it }
            } else if (!expectedUserId.isNullOrEmpty() || !expectedSessionId.isNullOrEmpty()) {
                verifyAccountLocked(expectedUserId, expectedSessionId)?.let { return it }
            }

            val shared = readJsonObjectOrDefault(prefsFile)
            var sharedChanged = false
            for (k in SHARED_PREF_KEYS) {
                if (incoming.has(k)) {
                    shared.put(k, incoming.get(k))
                    sharedChanged = true
                }
            }
            if (sharedChanged && !writeJsonAtomically(prefsFile, shared)) {
                return StorageApiResult(false, 500, JSONObject(), "write_failed", "保存共享偏好失败")
            }

            if (touchesLearning) {
                val uid = activeUserId ?: return authError()
                val uFile = userPrefsFile(uid)
                val userPrefs = readJsonObjectOrDefault(uFile)
                for (k in LEARNING_PREF_KEYS) {
                    if (incoming.has(k)) userPrefs.put(k, incoming.get(k))
                }
                if (!writeJsonAtomically(uFile, userPrefs)) {
                    return StorageApiResult(false, 500, JSONObject(), "write_failed", "保存账号学习偏好失败")
                }
            }
            StorageApiResult(ok = true, statusCode = 200, body = JSONObject().put("ok", true))
        }

    fun readUserData(expectedUserId: String?, expectedSessionId: String?): StorageApiResult = synchronized(lock) {
        verifyAccountLocked(expectedUserId, expectedSessionId)?.let { return it }
        val uid = activeUserId ?: return authError()
        val data = readJsonObjectOrDefault(File(userDir(uid), "user_data.json"))
        StorageApiResult(ok = true, statusCode = 200, body = data)
    }

    fun writeUserData(rawBody: ByteArray, expectedUserId: String?, expectedSessionId: String?): StorageApiResult =
        synchronized(lock) {
            verifyAccountLocked(expectedUserId, expectedSessionId)?.let { return it }
            val uid = activeUserId ?: return authError()
            val obj = parseJsonObject(rawBody)
                ?: return StorageApiResult(false, 400, JSONObject(), "invalid_json", "无效的 JSON 数据")
            if (!writeJsonAtomically(File(userDir(uid), "user_data.json"), obj)) {
                return StorageApiResult(false, 500, JSONObject(), "write_failed", "保存用户数据失败")
            }
            StorageApiResult(ok = true, statusCode = 200, body = JSONObject().put("ok", true))
        }

    // MARK: - Search Index

    fun readAllSearchIndices(expectedUserId: String?, expectedSessionId: String?): StorageApiResult = synchronized(lock) {
        verifyAccountLocked(expectedUserId, expectedSessionId)?.let { return it }
        val uid = activeUserId ?: return authError()
        val dir = searchIndexDir(uid)
        val courses = JSONObject()
        if (dir.exists()) {
            dir.listFiles { f -> f.isFile && f.extension.equals("json", true) }?.forEach { file ->
                val obj = readJsonObjectOrNull(file) ?: return@forEach
                val key = obj.optString("teclId").ifEmpty { file.nameWithoutExtension }
                courses.put(key, obj)
            }
        }
        StorageApiResult(ok = true, statusCode = 200, body = JSONObject().put("courses", courses))
    }

    fun writeSearchIndex(
        teclId: String,
        rawBody: ByteArray,
        expectedUserId: String?,
        expectedSessionId: String?,
    ): StorageApiResult = synchronized(lock) {
        verifyAccountLocked(expectedUserId, expectedSessionId)?.let { return it }
        val uid = activeUserId ?: return authError()
        if (teclId.isBlank()) {
            return StorageApiResult(false, 400, JSONObject(), "invalid_id", "课程 ID 不能为空")
        }
        val obj = parseJsonObject(rawBody)
            ?: return StorageApiResult(false, 400, JSONObject(), "invalid_json", "无效的索引数据")
        val target = File(searchIndexDir(uid), "${sanitizeToken(teclId)}.json")
        if (!writeJsonAtomically(target, obj)) {
            return StorageApiResult(false, 500, JSONObject(), "write_failed", "保存搜索索引失败")
        }
        StorageApiResult(ok = true, statusCode = 200, body = JSONObject().put("ok", true))
    }

    fun clearAllSearchIndices(expectedUserId: String?, expectedSessionId: String?): StorageApiResult =
        synchronized(lock) {
            verifyAccountLocked(expectedUserId, expectedSessionId)?.let { return it }
            val uid = activeUserId ?: return authError()
            val dir = searchIndexDir(uid)
            dir.listFiles()?.forEach { it.delete() }
            StorageApiResult(ok = true, statusCode = 200, body = JSONObject().put("ok", true))
        }

    // MARK: - Notes & Screenshot Images

    fun listAllNotes(expectedUserId: String?, expectedSessionId: String?): StorageApiResult = synchronized(lock) {
        verifyAccountLocked(expectedUserId, expectedSessionId)?.let { return it }
        val uid = activeUserId ?: return authError()
        val dir = notesDir(uid)
        val merged = mutableListOf<JSONObject>()
        if (dir.exists()) {
            dir.listFiles { f -> f.isFile && f.extension.equals("json", true) }?.forEach { file ->
                val arr = readJsonArrayOrDefault(file)
                for (i in 0 until arr.length()) {
                    arr.optJSONObject(i)?.let { merged.add(it) }
                }
            }
        }
        merged.sortByDescending { it.optLong("createdAt", 0L) }
        val out = JSONArray()
        merged.forEach { out.put(it) }
        StorageApiResult(ok = true, statusCode = 200, body = JSONObject().put("notes", out))
    }

    fun listNotes(courId: String, expectedUserId: String?, expectedSessionId: String?): StorageApiResult =
        synchronized(lock) {
            verifyAccountLocked(expectedUserId, expectedSessionId)?.let { return it }
            val uid = activeUserId ?: return authError()
            if (courId.isBlank()) {
                return StorageApiResult(false, 400, JSONObject(), "invalid_id", "课次 ID 不能为空")
            }
            val arr = readJsonArrayOrDefault(noteFile(uid, courId))
            StorageApiResult(ok = true, statusCode = 200, body = JSONObject().put("notes", arr))
        }

    fun createNote(
        courId: String,
        payload: JSONObject,
        expectedUserId: String?,
        expectedSessionId: String?,
    ): StorageApiResult = synchronized(lock) {
        verifyAccountLocked(expectedUserId, expectedSessionId)?.let { return it }
        val uid = activeUserId ?: return authError()
        if (courId.isBlank()) {
            return StorageApiResult(false, 400, JSONObject(), "invalid_id", "课次 ID 不能为空")
        }
        ensureUserDirs(uid)

        val noteId = "note-${System.currentTimeMillis()}-${UUID.randomUUID().toString().take(8)}"
        var imageName: String? = null
        var imageUrl: String? = null

        val dataUrl = payload.optString("imageDataUrl", "").trim()
        if (dataUrl.isNotEmpty()) {
            val base64Part = if (dataUrl.contains(",")) dataUrl.substringAfter(",") else dataUrl
            val pngBytes = try {
                Base64.getDecoder().decode(base64Part)
            } catch (_: IllegalArgumentException) {
                return StorageApiResult(false, 400, JSONObject(), "invalid_image", "截图数据格式无效")
            }
            if (!hasPngHeader(pngBytes)) {
                return StorageApiResult(false, 400, JSONObject(), "invalid_image", "仅支持有效 PNG 截图数据")
            }
            val fname = "${sanitizeToken(courId)}_${noteId}.png"
            val imgFile = File(noteImagesDir(uid), fname)
            if (!CookieStore.writeAtomically(imgFile, pngBytes)) {
                return StorageApiResult(false, 500, JSONObject(), "write_failed", "保存截图失败")
            }
            imageName = fname
            imageUrl = "/local/note-image/$fname"
        }

        val note = JSONObject()
            .put("id", noteId)
            .put("courId", courId)
            .put("timeSec", payload.optDouble("timeSec", 0.0))
            .put("text", payload.optString("text", ""))
            .put("createdAt", System.currentTimeMillis())

        for (optKey in listOf("teclId", "courseName", "teacherName", "slideTitle")) {
            val v = payload.optString(optKey, "")
            if (v.isNotEmpty()) note.put(optKey, v)
        }
        if (imageName != null && imageUrl != null) {
            note.put("imageName", imageName)
            note.put("imageUrl", imageUrl)
        }

        val file = noteFile(uid, courId)
        val existing = readJsonArrayOrDefault(file)
        val updated = JSONArray()
        updated.put(note)
        for (i in 0 until existing.length()) {
            updated.put(existing.get(i))
        }
        if (!CookieStore.writeAtomically(file, updated.toString().toByteArray(Charsets.UTF_8))) {
            return StorageApiResult(false, 500, JSONObject(), "write_failed", "保存笔记失败")
        }
        StorageApiResult(ok = true, statusCode = 200, body = JSONObject().put("note", note))
    }

    fun updateNote(
        courId: String,
        noteId: String,
        text: String,
        expectedUserId: String?,
        expectedSessionId: String?,
    ): StorageApiResult = synchronized(lock) {
        verifyAccountLocked(expectedUserId, expectedSessionId)?.let { return it }
        val uid = activeUserId ?: return authError()
        val file = noteFile(uid, courId)
        val existing = readJsonArrayOrDefault(file)
        var updatedNote: JSONObject? = null
        for (i in 0 until existing.length()) {
            val obj = existing.optJSONObject(i) ?: continue
            if (obj.optString("id") == noteId) {
                obj.put("text", text)
                updatedNote = obj
                break
            }
        }
        if (updatedNote == null) {
            return StorageApiResult(false, 404, JSONObject(), "not_found", "未找到该笔记")
        }
        if (!CookieStore.writeAtomically(file, existing.toString().toByteArray(Charsets.UTF_8))) {
            return StorageApiResult(false, 500, JSONObject(), "write_failed", "更新笔记失败")
        }
        StorageApiResult(ok = true, statusCode = 200, body = JSONObject().put("note", updatedNote))
    }

    fun deleteNote(
        courId: String,
        noteId: String,
        expectedUserId: String?,
        expectedSessionId: String?,
    ): StorageApiResult = synchronized(lock) {
        verifyAccountLocked(expectedUserId, expectedSessionId)?.let { return it }
        val uid = activeUserId ?: return authError()
        val file = noteFile(uid, courId)
        val existing = readJsonArrayOrDefault(file)
        val remaining = JSONArray()
        var removedImageName: String? = null
        var found = false
        for (i in 0 until existing.length()) {
            val obj = existing.optJSONObject(i) ?: continue
            if (obj.optString("id") == noteId) {
                found = true
                removedImageName = obj.optString("imageName", "").takeIf { it.isNotEmpty() }
            } else {
                remaining.put(obj)
            }
        }
        if (!found) {
            return StorageApiResult(false, 404, JSONObject(), "not_found", "未找到该笔记")
        }
        if (!CookieStore.writeAtomically(file, remaining.toString().toByteArray(Charsets.UTF_8))) {
            return StorageApiResult(false, 500, JSONObject(), "write_failed", "删除笔记失败")
        }
        if (removedImageName != null) {
            val safeName = sanitizeFilenameOnly(removedImageName)
            if (safeName != null) {
                File(noteImagesDir(uid), safeName).delete()
            }
        }
        StorageApiResult(ok = true, statusCode = 200, body = JSONObject().put("ok", true))
    }

    fun resolveNoteImage(
        fileName: String,
        expectedUserId: String?,
        expectedSessionId: String?,
    ): ResolvedFile = synchronized(lock) {
        verifyAccountLocked(expectedUserId, expectedSessionId)?.let { return ResolvedFile(error = it) }
        val uid = activeUserId ?: return ResolvedFile(error = authError())
        val safeName = sanitizeFilenameOnly(fileName)
            ?: return ResolvedFile(error = StorageApiResult(false, 400, JSONObject(), "invalid_name", "非法文件名"))
        val file = File(noteImagesDir(uid), safeName)
        if (!file.isFile) {
            return ResolvedFile(error = StorageApiResult(false, 404, JSONObject(), "not_found", "图片不存在"))
        }
        ResolvedFile(file = file)
    }

    // MARK: - Offline Records

    fun listOfflineRecords(expectedUserId: String?, expectedSessionId: String?): StorageApiResult = synchronized(lock) {
        verifyAccountLocked(expectedUserId, expectedSessionId)?.let { return it }
        val uid = activeUserId ?: return authError()
        val records = readJsonArrayOrDefault(offlineRecordsFile(uid))
        var recovered = false
        for (i in 0 until records.length()) {
            val record = records.optJSONObject(i) ?: continue
            if (record.optString("status") == "downloading" && downloadJobs[jobKey(uid, record.optString("courId"))] == null) {
                record.put("status", "paused").put("stage", "应用重启后已暂停").put("speedBytesPerSec", 0)
                recovered = true
            }
        }
        if (recovered) CookieStore.writeAtomically(offlineRecordsFile(uid), records.toString().toByteArray(Charsets.UTF_8))
        StorageApiResult(ok = true, statusCode = 200, body = JSONObject().put("records", records))
    }

    fun deleteOfflineRecord(
        courId: String,
        expectedUserId: String?,
        expectedSessionId: String?,
    ): StorageApiResult {
        val cancelledJob: DownloadJob?
        val uid: String
        val base = sanitizeToken(courId)
        val tmpDir: File
        synchronized(lock) {
            verifyAccountLocked(expectedUserId, expectedSessionId)?.let { return it }
            uid = activeUserId ?: return authError()
            cancelledJob = downloadJobs.remove(jobKey(uid, courId))?.also { cancelJobLocked(it) }
            stopDownloadServiceIfIdle()
            val file = offlineRecordsFile(uid)
            val existing = readJsonArrayOrDefault(file)
            val remaining = JSONArray()
            for (i in 0 until existing.length()) {
                val obj = existing.optJSONObject(i) ?: continue
                if (obj.optString("courId") == courId) {
                    sanitizeFilenameOnly(obj.optString("fileName", ""))?.let {
                        File(offlineVideosDir(uid), it).delete()
                    }
                    sanitizeFilenameOnly(obj.optString("secondaryFileName", ""))?.let {
                        File(offlineVideosDir(uid), it).delete()
                    }
                } else {
                    remaining.put(obj)
                }
            }
            CookieStore.writeAtomically(file, remaining.toString().toByteArray(Charsets.UTF_8))
            tmpDir = File(offlineDir(uid), "tmp")
            tmpDir.listFiles()?.filter { it.name.startsWith(base) }?.forEach { it.delete() }
        }
        if (cancelledJob != null) {
            try {
                cancelledJob.finished.await(1, TimeUnit.SECONDS)
            } catch (_: InterruptedException) {
                Thread.currentThread().interrupt()
            }
            tmpDir.listFiles()?.filter { it.name.startsWith(base) }?.forEach { it.delete() }
        }
        return StorageApiResult(ok = true, statusCode = 200, body = JSONObject().put("ok", true))
    }

    fun resolveOfflineVideo(
        fileName: String,
        expectedUserId: String?,
        expectedSessionId: String?,
    ): ResolvedFile = synchronized(lock) {
        verifyAccountLocked(expectedUserId, expectedSessionId)?.let { return ResolvedFile(error = it) }
        val uid = activeUserId ?: return ResolvedFile(error = authError())
        val safeName = sanitizeFilenameOnly(fileName)
            ?: return ResolvedFile(error = StorageApiResult(false, 400, JSONObject(), "invalid_name", "非法文件名"))
        val file = File(offlineVideosDir(uid), safeName)
        if (!file.isFile) {
            return ResolvedFile(error = StorageApiResult(false, 404, JSONObject(), "not_found", "离线视频不存在"))
        }
        ResolvedFile(file = file)
    }

    fun startOfflineDownload(
        payload: JSONObject,
        expectedUserId: String?,
        expectedSessionId: String?,
    ): StorageApiResult = synchronized(lock) {
        verifyAccountLocked(expectedUserId, expectedSessionId)?.let { return it }
        val uid = activeUserId ?: return authError()
        val courId = payload.optString("courId", "").trim()
        val primaryUrl = payload.optString("primaryUrl", payload.optString("rawUrl", "")).trim()
        if (courId.isEmpty() || !isAllowedNuaaUrl(primaryUrl)) {
            return StorageApiResult(false, 400, JSONObject(), "invalid_url", "无效或不受支持的视频地址")
        }
        if (primaryUrl.lowercase().contains(".m3u8")) {
            return StorageApiResult(false, 400, JSONObject(), "hls_unsupported", "安卓端暂不支持直接缓存 HLS 播放列表")
        }
        val viewMode = payload.optString("viewMode", "ppt").ifBlank { "ppt" }
        val quality = payload.optString("quality", "original").ifBlank { "original" }
        val courseName = payload.optString("courseName", "课程回放")
        val lectureTitle = payload.optString("lectureTitle", "")
        val qualityLabel = qualityLabel(quality)
        val base = sanitizeToken(courId)
        val fileName = offlineVideoFileName(courseName, lectureTitle, base, viewMode, qualityLabel)
        val secondaryUrl = payload.optString("secondaryUrl", "").trim()
            .takeIf { viewMode == "dual" && isAllowedNuaaUrl(it) && !it.lowercase().contains(".m3u8") }
        val secondaryFileName = secondaryUrl?.let {
            offlineVideoFileName(courseName, lectureTitle, base, viewMode, qualityLabel, true)
        }
        ensureUserDirs(uid)
        val key = jobKey(uid, courId)
        val prev = downloadJobs.remove(key)?.also { cancelJobLocked(it) }
        cleanupOfflineFilesLocked(uid, courId, fileName, secondaryFileName)

        val record = JSONObject()
            .put("courId", courId)
            .put("teclId", payload.optString("teclId", ""))
            .put("courseName", courseName)
            .put("lectureTitle", lectureTitle)
            .put("teacherName", payload.optString("teacherName", ""))
            .put("fileName", fileName)
            .put("localUrl", "/local/offline-video/$fileName")
            .put("viewMode", viewMode)
            .put("viewLabel", viewLabel(viewMode))
            .put("quality", quality)
            .put("qualityLabel", qualityLabel)
            .put("stage", "下载中")
            .put("progress", 0.0)
            .put("status", "downloading")
            .put("totalBytes", 0)
            .put("receivedBytes", 0)
            .put("createdAt", System.currentTimeMillis())
            .put("primaryRole", if (viewMode == "teacher") "teacher" else "ppt")
            .put("primaryUrl", primaryUrl)
        secondaryFileName?.let {
            record.put("secondaryFileName", it)
                .put("secondaryLocalUrl", "/local/offline-video/$it")
                .put("secondaryRole", "teacher")
                .put("secondaryUrl", secondaryUrl)
        }
        payload.optString("teacherAudioUrl", "").trim().takeIf { isAllowedNuaaUrl(it) }?.let {
            record.put("audioUrl", it)
        }
        payload.optString("courBeginTime", "").takeIf { it.isNotBlank() }?.let { record.put("courBeginTime", it) }
        if (payload.has("durationSec")) record.put("durationSec", payload.optDouble("durationSec", 0.0))
        upsertOfflineRecordLocked(uid, record)
        val job = DownloadJob(uid, courId).apply { previousJob = prev }
        downloadJobs[key] = job
        job.future = downloadExecutor.submit { runDownload(job) }
        startDownloadService()
        StorageApiResult(true, 200, JSONObject().put("record", record))
    }

    fun pauseOffline(courId: String, expectedUserId: String?, expectedSessionId: String?): StorageApiResult = synchronized(lock) {
        verifyAccountLocked(expectedUserId, expectedSessionId)?.let { return it }
        val uid = activeUserId ?: return authError()
        val record = findOfflineRecordLocked(uid, courId)
            ?: return StorageApiResult(false, 404, JSONObject(), "not_found", "未找到该离线任务")
        if (record.optString("status") != "downloading") {
            return StorageApiResult(false, 404, JSONObject(), "not_downloading", "该任务当前未在下载中")
        }
        downloadJobs[jobKey(uid, courId)]?.let {
            it.paused.set(true)
            it.cancelTransport()
        }
        record.put("status", "paused").put("stage", "已暂停").put("speedBytesPerSec", 0)
        upsertOfflineRecordLocked(uid, record)
        StorageApiResult(true, 200, JSONObject().put("record", record))
    }

    fun resumeOffline(
        courId: String,
        expectedUserId: String?,
        expectedSessionId: String?,
        primaryUrl: String? = null,
        secondaryUrl: String? = null,
        audioUrl: String? = null,
    ): StorageApiResult = synchronized(lock) {
        verifyAccountLocked(expectedUserId, expectedSessionId)?.let { return it }
        val uid = activeUserId ?: return authError()
        val record = findOfflineRecordLocked(uid, courId)
            ?: return StorageApiResult(false, 404, JSONObject(), "not_found", "未找到该离线任务")
        if (record.optString("status") != "paused") {
            return StorageApiResult(false, 404, JSONObject(), "not_paused", "没有可恢复的暂停任务")
        }
        if (!primaryUrl.isNullOrBlank() && isAllowedNuaaUrl(primaryUrl)) {
            record.put("primaryUrl", primaryUrl.trim())
        }
        if (!secondaryUrl.isNullOrBlank() && isAllowedNuaaUrl(secondaryUrl)) {
            record.put("secondaryUrl", secondaryUrl.trim())
        }
        if (!audioUrl.isNullOrBlank() && isAllowedNuaaUrl(audioUrl)) {
            record.put("audioUrl", audioUrl.trim())
        }
        val key = jobKey(uid, courId)
        val prev = downloadJobs.remove(key)?.also { cancelJobLocked(it) }
        record.put("status", "downloading").put("stage", "下载中").remove("error")
        upsertOfflineRecordLocked(uid, record)
        val job = DownloadJob(uid, courId).apply { previousJob = prev }
        downloadJobs[key] = job
        job.future = downloadExecutor.submit { runDownload(job) }
        startDownloadService()
        StorageApiResult(true, 200, JSONObject().put("record", record))
    }

    fun retryOffline(
        courId: String,
        expectedUserId: String?,
        expectedSessionId: String?,
        primaryUrl: String? = null,
        secondaryUrl: String? = null,
        audioUrl: String? = null,
    ): StorageApiResult = synchronized(lock) {
        verifyAccountLocked(expectedUserId, expectedSessionId)?.let { return it }
        val uid = activeUserId ?: return authError()
        val record = findOfflineRecordLocked(uid, courId)
            ?: return StorageApiResult(false, 404, JSONObject(), "not_found", "未找到该离线任务")
        if (!primaryUrl.isNullOrBlank() && isAllowedNuaaUrl(primaryUrl)) {
            record.put("primaryUrl", primaryUrl.trim())
        }
        if (!secondaryUrl.isNullOrBlank() && isAllowedNuaaUrl(secondaryUrl)) {
            record.put("secondaryUrl", secondaryUrl.trim())
        }
        if (!audioUrl.isNullOrBlank() && isAllowedNuaaUrl(audioUrl)) {
            record.put("audioUrl", audioUrl.trim())
        }
        if (!isAllowedNuaaUrl(record.optString("primaryUrl", ""))) {
            return StorageApiResult(false, 409, JSONObject(), "missing_url", "缺少原始下载地址，请从课程页面重新下载")
        }
        val key = jobKey(uid, courId)
        val prev = downloadJobs.remove(key)?.also { cancelJobLocked(it) }
        val existingReceived = buildDownloadPartsLocked(uid, record)
            .sumOf { if (it.temp.isFile) it.temp.length() else 0L }
        val total = record.optLong("totalBytes", 0L).coerceAtLeast(existingReceived)
        val progress = if (total > 0L) (existingReceived.toDouble() / total.toDouble()).coerceIn(0.0, 0.99) else 0.0
        record.put("status", "downloading").put("stage", if (existingReceived > 0L) "续传中" else "下载中")
            .put("progress", progress)
            .put("totalBytes", total)
            .put("receivedBytes", existingReceived)
            .put("speedBytesPerSec", 0)
            .remove("error")
        upsertOfflineRecordLocked(uid, record)
        val job = DownloadJob(uid, courId).apply { previousJob = prev }
        downloadJobs[key] = job
        job.future = downloadExecutor.submit { runDownload(job) }
        startDownloadService()
        StorageApiResult(true, 200, JSONObject().put("record", record))
    }

    private fun startDownloadService() {
        val context = appContext ?: return
        try {
            val intent = Intent(context, OfflineDownloadService::class.java)
            if (android.os.Build.VERSION.SDK_INT >= 26) context.startForegroundService(intent) else context.startService(intent)
        } catch (_: Exception) {
            // The in-process executor remains functional if the service is unavailable.
        }
    }

    private fun stopDownloadServiceIfIdle() {
        if (downloadJobs.isEmpty()) {
            appContext?.stopService(Intent(appContext, OfflineDownloadService::class.java))
        }
    }

    private fun runDownload(job: DownloadJob) {
        try {
            val prev = job.previousJob
            job.previousJob = null
            if (prev != null) {
                try {
                    prev.finished.await(5, TimeUnit.SECONDS)
                } catch (_: InterruptedException) {
                    releaseInactiveJob(job)
                    return
                }
            }
            val record = synchronized(lock) {
                if (!isCurrentJobLocked(job)) return
                findOfflineRecordLocked(job.userId, job.courId)?.let { JSONObject(it.toString()) }
            } ?: return
            val parts = synchronized(lock) { buildDownloadPartsLocked(job.userId, record) }
            if (parts.isEmpty()) throw IllegalStateException("没有可下载的视频流")
            parts.forEach { job.partFiles[it.role] = it.temp }
            for (part in parts) {
                val doneMarker = File(part.temp.parentFile, "${part.temp.name}.done")
                if (doneMarker.isFile && part.temp.isFile && part.temp.length() > 0L) {
                    job.partTotals[part.role] = part.temp.length()
                    updateDownloadProgress(job)
                    continue
                }
                when (downloadPart(job, part)) {
                    DownloadOutcome.DONE -> {
                        if (part.temp.isFile && part.temp.length() > 0L) {
                            doneMarker.writeText("ok", Charsets.UTF_8)
                        }
                    }
                    DownloadOutcome.PAUSED, DownloadOutcome.CANCELLED -> {
                        releaseInactiveJob(job)
                        return
                    }
                }
            }
            if (job.cancelled.get() || job.paused.get()) {
                releaseInactiveJob(job)
                return
            }
            synchronized(lock) {
                if (!isCurrentJobLocked(job)) return
                if (job.cancelled.get() || job.paused.get()) {
                    releaseInactiveJob(job)
                    return
                }
                parts.forEach { part ->
                    if (!part.temp.isFile || part.temp.length() <= 0L) {
                        throw IllegalStateException("下载文件为空")
                    }
                    moveFile(part.temp, part.destination)
                    File(part.temp.parentFile, "${part.temp.name}.done").delete()
                }
                val latest = findOfflineRecordLocked(job.userId, job.courId) ?: return
                val received = parts.sumOf { it.destination.length() }
                latest.put("status", "done").put("stage", "已缓存")
                    .put("progress", 1.0).put("receivedBytes", received).put("totalBytes", received)
                    .put("speedBytesPerSec", 0)
                upsertOfflineRecordLocked(job.userId, latest)
                downloadJobs.remove(jobKey(job.userId, job.courId))
                stopDownloadServiceIfIdle()
            }
        } catch (e: Exception) {
            if (job.cancelled.get() || job.paused.get()) {
                releaseInactiveJob(job)
                return
            }
            synchronized(lock) {
                if (!isCurrentJobLocked(job)) return
                val latest = findOfflineRecordLocked(job.userId, job.courId) ?: return
                latest.put("status", "error").put("stage", "失败")
                    .put("error", e.message ?: "下载失败").put("speedBytesPerSec", 0)
                upsertOfflineRecordLocked(job.userId, latest)
                downloadJobs.remove(jobKey(job.userId, job.courId))
                stopDownloadServiceIfIdle()
            }
        } finally {
            job.activeCall = null
            job.finished.countDown()
        }
    }

    private fun releaseInactiveJob(job: DownloadJob) {
        synchronized(lock) {
            if (downloadJobs[jobKey(job.userId, job.courId)] === job) {
                downloadJobs.remove(jobKey(job.userId, job.courId))
                stopDownloadServiceIfIdle()
            }
        }
    }

    private fun downloadPart(job: DownloadJob, part: DownloadPart, allowRestart: Boolean = true): DownloadOutcome {
        if (job.cancelled.get()) return DownloadOutcome.CANCELLED
        if (job.paused.get()) return DownloadOutcome.PAUSED
        part.temp.parentFile?.mkdirs()
        var offset = if (part.temp.isFile) part.temp.length() else 0L
        val builder = Request.Builder().url(part.url).header("Referer", "https://ft.nuaa.edu.cn/")
        if (offset > 0L) builder.header("Range", "bytes=$offset-")
        cookieStore?.headerFor(part.url)?.let { builder.header("Cookie", it) }
        val response = executeAllowedDownloadRequest(
            initial = builder.build(),
            onCallCreated = { call ->
                job.activeCall = call
                if (job.cancelled.get() || job.paused.get()) {
                    call.cancel()
                }
            },
        )
        response.use { resp ->
            if (resp.code == 416 && offset > 0L) {
                val contentRange = resp.header("Content-Range")?.trim()?.lowercase().orEmpty()
                if (contentRange.startsWith("bytes */")) {
                    val totalFrom416 = contentRange.removePrefix("bytes */").trim().toLongOrNull()
                    if (totalFrom416 != null && totalFrom416 == offset) {
                        job.partTotals[part.role] = offset
                        updateDownloadProgress(job)
                        return DownloadOutcome.DONE
                    }
                }
                if (allowRestart) {
                    part.temp.delete()
                    return downloadPart(job, part, false)
                }
            }
            if (resp.code !in 200..299) throw IllegalStateException("视频服务器返回 HTTP ${resp.code}")
            val contentType = resp.header("Content-Type")?.trim()?.lowercase().orEmpty()
            if (contentType.startsWith("text/html") || contentType.startsWith("application/json")) {
                throw IllegalStateException("登录状态已失效或视频地址无效")
            }
            val append = offset > 0L && resp.code == 206
            if (!append) {
                part.temp.delete()
                offset = 0L
            }
            val body = resp.body ?: throw IllegalStateException("视频响应为空")
            val contentLength = body.contentLength()
            if (contentLength >= 0L && offset <= Long.MAX_VALUE - contentLength) {
                job.partTotals[part.role] = offset + contentLength
            }
            FileOutputStream(part.temp, append).use { output ->
                body.byteStream().use { input ->
                    val buffer = ByteArray(64 * 1024)
                    var lastReport = 0L
                    while (true) {
                        if (job.cancelled.get()) return DownloadOutcome.CANCELLED
                        if (job.paused.get()) return DownloadOutcome.PAUSED
                        val count = input.read(buffer)
                        if (count <= 0) break
                        output.write(buffer, 0, count)
                        val now = System.currentTimeMillis()
                        if (now - lastReport > 300L) {
                            updateDownloadProgress(job)
                            lastReport = now
                        }
                    }
                }
            }
        }
        updateDownloadProgress(job)
        return DownloadOutcome.DONE
    }

    /** Execute a campus download while validating each HTTPS redirect target. */
    private fun executeAllowedDownloadRequest(
        initial: Request,
        onCallCreated: ((okhttp3.Call) -> Unit)? = null,
    ): okhttp3.Response {
        var request = initial
        repeat(MAX_DOWNLOAD_REDIRECTS) {
            if (!isAllowedNuaaUrl(request.url) || isAuthRedirectUrl(request.url)) {
                throw IllegalStateException("下载地址不受支持")
            }
            val call = httpClient.newCall(request)
            onCallCreated?.invoke(call)
            val response = call.execute()
            if (response.code !in 300..399) return response
            val location = response.header("Location")
            val resolvedNext = location?.let { request.url.resolve(it) }
            if (resolvedNext != null && isAuthRedirectUrl(resolvedNext)) {
                response.close()
                throw IllegalStateException("登录状态已失效，请重新登录后再试")
            }
            val next = resolveAllowedNuaaRedirect(request.url.toString(), location)
            response.close()
            if (next == null) {
                throw IllegalStateException("下载重定向地址不受支持")
            }
            val nextUrl = next.toHttpUrlOrNull()
                ?: throw IllegalStateException("下载重定向地址无效")
            // Do not forward a Cookie header collected for the previous host.
            // Rebuild it for the validated destination instead.
            val nextBuilder = request.newBuilder().url(nextUrl).removeHeader("Cookie")
            cookieStore?.headerFor(nextUrl)?.let { nextBuilder.header("Cookie", it) }
            request = nextBuilder.build()
        }
        throw IllegalStateException("下载重定向次数过多")
    }

    private fun updateDownloadProgress(job: DownloadJob) {
        synchronized(lock) {
            if (!isCurrentJobLocked(job)) return
            val record = findOfflineRecordLocked(job.userId, job.courId) ?: return
            val received = job.partFiles.values.sumOf { if (it.isFile) it.length() else 0L }
            val total = job.partTotals.values.sum().coerceAtLeast(received)
            val progress = if (total > 0L) (received.toDouble() / total).coerceIn(0.0, 0.99) else 0.0
            val now = System.currentTimeMillis()
            if (job.lastSpeedTimeMs == 0L) {
                job.lastSpeedTimeMs = now
                job.lastSpeedBytes = received
            } else {
                val elapsed = now - job.lastSpeedTimeMs
                if (elapsed >= 250L) {
                    val delta = (received - job.lastSpeedBytes).coerceAtLeast(0L)
                    job.currentSpeedBps = (delta * 1000L) / elapsed
                    job.lastSpeedTimeMs = now
                    job.lastSpeedBytes = received
                }
            }
            record.put("receivedBytes", received).put("totalBytes", total).put("progress", progress)
            record.put("speedBytesPerSec", job.currentSpeedBps)
            upsertOfflineRecordLocked(job.userId, record)
        }
    }

    private fun buildDownloadPartsLocked(uid: String, record: JSONObject): List<DownloadPart> {
        val dir = offlineVideosDir(uid)
        val tmpDir = File(offlineDir(uid), "tmp").apply { mkdirs() }
        val base = sanitizeToken(record.optString("courId", ""))
        val result = mutableListOf<DownloadPart>()
        val fileName = sanitizeFilenameOnly(record.optString("fileName", ""))
        val url = record.optString("primaryUrl", "")
        if (fileName != null && isAllowedNuaaUrl(url)) {
            result += DownloadPart("primary", url, File(tmpDir, "${base}_primary.part"), File(dir, fileName))
        }
        val secondaryName = sanitizeFilenameOnly(record.optString("secondaryFileName", ""))
        val secondaryUrl = record.optString("secondaryUrl", "")
        if (secondaryName != null && isAllowedNuaaUrl(secondaryUrl)) {
            result += DownloadPart("secondary", secondaryUrl, File(tmpDir, "${base}_secondary.part"), File(dir, secondaryName))
        }
        return result
    }

    private fun isCurrentJobLocked(job: DownloadJob): Boolean =
        activeUserId == job.userId && downloadJobs[jobKey(job.userId, job.courId)] === job && !job.cancelled.get()

    private fun moveFile(from: File, to: File) {
        to.parentFile?.mkdirs()
        if (to.exists()) to.delete()
        if (!from.renameTo(to)) {
            from.copyTo(to, overwrite = true)
            from.delete()
        }
    }

    private fun jobKey(uid: String, courId: String): String = "$uid|$courId"

    // MARK: - Exports (M1 supports text/subtitle share sheet; others honest 501)

    fun exportText(filename: String, content: String, title: String): StorageApiResult {
        val safeName = sanitizeExportFilename(filename, "export.txt")
        return try {
            cleanupOldExports()
            exportCacheDir.mkdirs()
            val file = File(exportCacheDir, safeName)
            file.writeText(content, Charsets.UTF_8)
            val mime = when (file.extension.lowercase()) {
                "srt" -> "application/x-subrip"
                "md", "markdown" -> "text/markdown"
                else -> "text/plain"
            }
            onShareTextFile?.invoke(file, mime, title)
            StorageApiResult(ok = true, statusCode = 200, body = JSONObject().put("saved", true))
        } catch (e: Exception) {
            StorageApiResult(false, 500, JSONObject(), "export_failed", e.message ?: "导出失败")
        }
    }

    fun exportMarkdown(payload: JSONObject, expectedUserId: String?, expectedSessionId: String?): StorageApiResult {
        val imagesDir: File
        synchronized(lock) {
            verifyAccountLocked(expectedUserId, expectedSessionId)?.let { return it }
            val uid = activeUserId ?: return authError()
            imagesDir = noteImagesDir(uid)
        }
        val filename = sanitizeExportFilename(payload.optString("filename", "notes.md"), "notes.md")
        val zipName = if (filename.endsWith(".zip", true)) filename else "$filename.zip"
        var imagesCopied = 0
        val result = exportZip(zipName, "导出 Markdown 笔记") { zip ->
            val usedNames = mutableSetOf<String>()
            val mdName = uniqueZipEntryName(filename.removeSuffix(".zip"), usedNames)
            addZipText(zip, mdName, payload.optString("content", ""))
            val images = payload.optJSONArray("imageNames") ?: JSONArray()
            val addedImages = mutableSetOf<String>()
            for (i in 0 until images.length()) {
                val safe = sanitizeFilenameOnly(images.optString(i, "")) ?: continue
                if (!addedImages.add(safe.lowercase(Locale.ROOT))) continue
                val image = File(imagesDir, safe)
                if (image.isFile) {
                    val entryName = uniqueZipEntryName("images/$safe", usedNames)
                    addZipBytes(zip, entryName, image.readBytes())
                    imagesCopied += 1
                }
            }
        }
        if (result.ok) {
            result.body.put("imagesCopied", imagesCopied)
        }
        return result
    }

    fun exportHtml(payload: JSONObject, expectedUserId: String?, expectedSessionId: String?): StorageApiResult {
        val imagesDir: File
        synchronized(lock) {
            verifyAccountLocked(expectedUserId, expectedSessionId)?.let { return it }
            val uid = activeUserId ?: return authError()
            imagesDir = noteImagesDir(uid)
        }
        val filename = sanitizeExportFilename(payload.optString("filename", "notes.html"), "notes.html")
        val notes = payload.optJSONArray("notes") ?: JSONArray()
        val html = StringBuilder("<!doctype html><meta charset=\"utf-8\"><title>补天云课堂笔记</title><h1>")
            .append(htmlEscape(payload.optString("courseName", "课程笔记"))).append("</h1>")
            .append("<h2>").append(htmlEscape(payload.optString("lectureTitle", ""))).append("</h2>")
        for (i in 0 until notes.length()) {
            val note = notes.optJSONObject(i) ?: continue
            html.append("<article><p><b>").append(String.format(Locale.CHINA, "%.1fs", note.optDouble("timeSec", 0.0)))
                .append("</b> ").append(htmlEscape(note.optString("text", ""))).append("</p>")
            val imageName = sanitizeFilenameOnly(note.optString("imageName", ""))
            val image = imageName?.let { File(imagesDir, it) }
            if (image?.isFile == true) {
                val encoded = Base64.getEncoder().encodeToString(image.readBytes())
                html.append("<img style=\"max-width:100%\" src=\"data:image/png;base64,").append(encoded).append("\">")
            }
            html.append("</article>")
        }
        return saveAndShareTextFile(filename, html.toString(), "text/html", "导出 HTML 笔记")
    }

    fun exportPdf(payload: JSONObject, expectedUserId: String?, expectedSessionId: String?): StorageApiResult {
        val imagesDir: File
        synchronized(lock) {
            verifyAccountLocked(expectedUserId, expectedSessionId)?.let { return it }
            val uid = activeUserId ?: return authError()
            imagesDir = noteImagesDir(uid)
        }
        val filename = sanitizeExportFilename(payload.optString("filename", "notes.pdf"), "notes.pdf")
        val document = PdfDocument()
        return try {
            cleanupOldExports()
            exportCacheDir.mkdirs()
            val file = File(exportCacheDir, filename)
            val pageWidth = 595
            val pageHeight = 842
            val margin = 40f
            val contentWidth = pageWidth - margin * 2f
            val maxY = 800f
            val paint = Paint(Paint.ANTI_ALIAS_FLAG).apply { textSize = 13f; color = android.graphics.Color.BLACK }
            val titlePaint = Paint(paint).apply { textSize = 18f; isFakeBoldText = true }
            val notes = payload.optJSONArray("notes") ?: JSONArray()
            var pageNumber = 1
            var page = document.startPage(PdfDocument.PageInfo.Builder(pageWidth, pageHeight, pageNumber).create())
            var y = 48f

            fun ensureSpace(heightNeeded: Float) {
                if (y + heightNeeded > maxY) {
                    document.finishPage(page)
                    pageNumber += 1
                    page = document.startPage(PdfDocument.PageInfo.Builder(pageWidth, pageHeight, pageNumber).create())
                    y = 48f
                }
            }

            val titleLines = wrapLinesByWidth(
                payload.optString("courseName", "课程笔记"),
                contentWidth,
                { titlePaint.measureText(it) },
                fallbackMaxChars = 26,
            )
            for (text in titleLines) {
                ensureSpace(26f)
                page.canvas.drawText(text, margin, y, titlePaint)
                y += 26f
            }

            val subtitle = payload.optString("lectureTitle", "")
            if (subtitle.isNotBlank()) {
                val subLines = wrapLinesByWidth(subtitle, contentWidth, { paint.measureText(it) }, fallbackMaxChars = 36)
                for (text in subLines) {
                    ensureSpace(20f)
                    page.canvas.drawText(text, margin, y, paint)
                    y += 20f
                }
            }
            y += 12f

            for (i in 0 until notes.length()) {
                val note = notes.optJSONObject(i) ?: continue
                val line = String.format(Locale.CHINA, "[%.1fs] %s", note.optDouble("timeSec", 0.0), note.optString("text", ""))
                val lines = wrapLinesByWidth(line, contentWidth, { paint.measureText(it) }, fallbackMaxChars = 36)
                for (text in lines) {
                    ensureSpace(20f)
                    page.canvas.drawText(text, margin, y, paint)
                    y += 20f
                }

                val safeImgName = sanitizeFilenameOnly(note.optString("imageName", ""))
                val imgFile = safeImgName?.let { File(imagesDir, it) }
                if (imgFile?.isFile == true) {
                    val bitmap = decodeSampledBitmap(imgFile, maxWidth = 1200)
                    if (bitmap != null) {
                        try {
                            val srcW = bitmap.width.toFloat().coerceAtLeast(1f)
                            val srcH = bitmap.height.toFloat().coerceAtLeast(1f)
                            val scale = minOf(contentWidth / srcW, 260f / srcH, 1f)
                            val drawW = srcW * scale
                            val drawH = srcH * scale
                            ensureSpace(drawH + 8f)
                            page.canvas.drawBitmap(bitmap, null, RectF(margin, y, margin + drawW, y + drawH), null)
                            y += drawH + 12f
                        } finally {
                            bitmap.recycle()
                        }
                    }
                }
                y += 10f
            }
            document.finishPage(page)
            FileOutputStream(file).use { document.writeTo(it) }
            onShareTextFile?.invoke(file, "application/pdf", "导出 PDF 笔记")
            StorageApiResult(true, 200, JSONObject().put("saved", true))
        } catch (e: Exception) {
            StorageApiResult(false, 500, JSONObject(), "export_failed", e.message ?: "PDF 导出失败")
        } finally {
            document.close()
        }
    }

    fun exportTextBatch(payload: JSONObject, expectedUserId: String?, expectedSessionId: String?): StorageApiResult {
        synchronized(lock) { verifyAccountLocked(expectedUserId, expectedSessionId)?.let { return it } }
        val filename = sanitizeExportFilename(payload.optString("folderName", "字幕导出"), "字幕导出") + ".zip"
        return try {
            cleanupOldExports()
            exportCacheDir.mkdirs()
            val file = File(exportCacheDir, filename)
            var count = 0
            ZipOutputStream(FileOutputStream(file)).use { zip ->
                val usedNames = mutableSetOf<String>()
                val files = payload.optJSONArray("files") ?: JSONArray()
                for (i in 0 until files.length()) {
                    val item = files.optJSONObject(i) ?: continue
                    val rawName = sanitizeExportFilename(item.optString("filename", "subtitle-$i.txt"), "subtitle-$i.txt")
                    val name = uniqueZipEntryName(rawName, usedNames)
                    addZipText(zip, name, item.optString("content", ""))
                    count += 1
                }
            }
            onShareTextFile?.invoke(file, "application/zip", payload.optString("title", "批量导出字幕"))
            StorageApiResult(true, 200, JSONObject().put("savedCount", count))
        } catch (e: Exception) {
            StorageApiResult(false, 500, JSONObject(), "export_failed", e.message ?: "批量导出失败")
        }
    }

    fun downloadAndSavePdf(url: String, filename: String, expectedUserId: String?, expectedSessionId: String?): StorageApiResult {
        synchronized(lock) { verifyAccountLocked(expectedUserId, expectedSessionId)?.let { return it } }
        val resolvedUrl = resolveCoursewareUrl(url)
            ?: return StorageApiResult(false, 400, JSONObject(), "invalid_url", "课件地址不受支持")
        val expectPdf = filename.endsWith(".pdf", true)
            || resolvedUrl.substringBefore('?').endsWith(".pdf", true)
            || url.contains("/download/pdf", true)
        val safeName = sanitizeExportFilename(filename, "courseware.pdf")
        val tempFile = File(exportCacheDir, ".$safeName.tmp.${UUID.randomUUID()}")
        return try {
            cleanupOldExports()
            exportCacheDir.mkdirs()
            val file = File(exportCacheDir, safeName)
            val request = Request.Builder().url(resolvedUrl).header("Referer", "https://ft.nuaa.edu.cn/jy-application-resourcemanage-ui/").apply {
                cookieStore?.headerFor(resolvedUrl)?.let { header("Cookie", it) }
            }.build()
            executeAllowedDownloadRequest(request).use { response ->
                if (!response.isSuccessful) {
                    return StorageApiResult(false, 502, JSONObject(), "download_failed", "课件下载失败（HTTP ${response.code}）")
                }
                val contentType = response.header("Content-Type")
                val body = response.body ?: return StorageApiResult(false, 502, JSONObject(), "download_failed", "课件响应为空")
                if (body.contentLength() > MAX_PDF_DOWNLOAD_BYTES) {
                    return StorageApiResult(false, 502, JSONObject(), "download_failed", "课件文件超过 100 MB 上限")
                }
                val headBuf = java.io.ByteArrayOutputStream()
                var totalRead = 0L
                FileOutputStream(tempFile).use { out ->
                    body.byteStream().use { input ->
                        val buffer = ByteArray(32 * 1024)
                        while (true) {
                            val read = input.read(buffer)
                            if (read <= 0) break
                            totalRead += read
                            if (totalRead > MAX_PDF_DOWNLOAD_BYTES) {
                                tempFile.delete()
                                return StorageApiResult(false, 502, JSONObject(), "download_failed", "课件文件超过 100 MB 上限")
                            }
                            if (headBuf.size() < 512) {
                                val take = minOf(read, 512 - headBuf.size())
                                headBuf.write(buffer, 0, take)
                            }
                            out.write(buffer, 0, read)
                        }
                    }
                }
                val validationError = validateCoursewareBytes(contentType, headBuf.toByteArray(), expectPdf)
                if (validationError != null) {
                    tempFile.delete()
                    return StorageApiResult(false, 502, JSONObject(), "download_failed", validationError)
                }
            }
            moveFile(tempFile, file)
            onShareTextFile?.invoke(file, "application/pdf", "保存课件")
            StorageApiResult(true, 200, JSONObject().put("saved", true))
        } catch (e: Exception) {
            tempFile.delete()
            StorageApiResult(false, 502, JSONObject(), "download_failed", e.message ?: "课件下载失败")
        }
    }

    private fun exportZip(
        filename: String,
        title: String,
        fill: (ZipOutputStream) -> Unit,
    ): StorageApiResult {
        return try {
            cleanupOldExports()
            exportCacheDir.mkdirs()
            val file = File(exportCacheDir, filename)
            ZipOutputStream(FileOutputStream(file)).use(fill)
            onShareTextFile?.invoke(file, "application/zip", title)
            StorageApiResult(true, 200, JSONObject().put("saved", true))
        } catch (e: Exception) {
            StorageApiResult(false, 500, JSONObject(), "export_failed", e.message ?: "导出失败")
        }
    }

    private fun saveAndShareTextFile(filename: String, content: String, mime: String, title: String): StorageApiResult {
        return try {
            cleanupOldExports()
            exportCacheDir.mkdirs()
            val file = File(exportCacheDir, sanitizeExportFilename(filename, "export.html"))
            file.writeText(content, Charsets.UTF_8)
            onShareTextFile?.invoke(file, mime, title)
            StorageApiResult(true, 200, JSONObject().put("saved", true))
        } catch (e: Exception) {
            StorageApiResult(false, 500, JSONObject(), "export_failed", e.message ?: "导出失败")
        }
    }

    private fun decodeSampledBitmap(file: File, maxWidth: Int): android.graphics.Bitmap? {
        return try {
            val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
            BitmapFactory.decodeFile(file.absolutePath, bounds)
            var sampleSize = 1
            while (bounds.outWidth / sampleSize > maxWidth && sampleSize < 32) {
                sampleSize *= 2
            }
            val opts = BitmapFactory.Options().apply { inSampleSize = sampleSize }
            BitmapFactory.decodeFile(file.absolutePath, opts)
        } catch (_: Exception) {
            null
        }
    }

    private fun cleanupOldExports(maxAgeMs: Long = 24L * 3600L * 1000L, maxFiles: Int = 20) {
        try {
            if (!exportCacheDir.isDirectory) return
            val files = exportCacheDir.listFiles { f -> f.isFile }?.sortedByDescending { it.lastModified() } ?: return
            val now = System.currentTimeMillis()
            files.forEachIndexed { idx, file ->
                if (idx >= maxFiles || now - file.lastModified() > maxAgeMs) {
                    file.delete()
                }
            }
        } catch (_: Exception) {
            // Best-effort cleanup
        }
    }

    private fun addZipText(zip: ZipOutputStream, name: String, content: String) {
        addZipBytes(zip, name, content.toByteArray(Charsets.UTF_8))
    }

    private fun addZipBytes(zip: ZipOutputStream, name: String, data: ByteArray) {
        zip.putNextEntry(ZipEntry(name))
        zip.write(data)
        zip.closeEntry()
    }

    private fun htmlEscape(raw: String): String = raw
        .replace("&", "&amp;")
        .replace("<", "&lt;")
        .replace(">", "&gt;")
        .replace("\"", "&quot;")

    private fun wrapText(raw: String, maxChars: Int): List<String> {
        if (raw.length <= maxChars) return listOf(raw)
        val lines = mutableListOf<String>()
        var index = 0
        while (index < raw.length) {
            val end = (index + maxChars).coerceAtMost(raw.length)
            lines += raw.substring(index, end)
            index = end
        }
        return lines
    }

    fun getOfflineCacheDirInfo(expectedUserId: String?, expectedSessionId: String?): StorageApiResult = synchronized(lock) {
        verifyAccountLocked(expectedUserId, expectedSessionId)?.let { return it }
        val uid = activeUserId ?: return authError()
        val dir = offlineVideosDir(uid).absolutePath
        StorageApiResult(true, 200, JSONObject().put("customDir", JSONObject.NULL).put("effectiveDir", dir)
            .put("defaultDir", dir).put("isCustom", false))
    }

    fun pickOfflineCacheDir(expectedUserId: String?, expectedSessionId: String?): StorageApiResult = synchronized(lock) {
        val result = getOfflineCacheDirInfo(expectedUserId, expectedSessionId)
        if (result.ok) result.body.put("cancelled", true)
        result
    }

    fun resetOfflineCacheDir(expectedUserId: String?, expectedSessionId: String?): StorageApiResult =
        getOfflineCacheDirInfo(expectedUserId, expectedSessionId)

    fun openOfflineFolder(fileName: String?, expectedUserId: String?, expectedSessionId: String?): StorageApiResult = synchronized(lock) {
        verifyAccountLocked(expectedUserId, expectedSessionId)?.let { return it }
        val uid = activeUserId ?: return authError()
        val safe = fileName?.let { sanitizeFilenameOnly(it) }
        val file = safe?.let { File(offlineVideosDir(uid), it) }
        if (file?.isFile == true) {
            onShareTextFile?.invoke(file, "video/mp4", "分享离线视频")
            return StorageApiResult(true, 200, JSONObject().put("ok", true))
        }
        StorageApiResult(true, 200, JSONObject().put("ok", false).put("unsupported", true))
    }

    fun appendDiagnostic(payload: JSONObject): StorageApiResult {
        return try {
            val line = "[${SimpleDateFormat("yyyy-MM-dd HH:mm:ss", Locale.US).format(Date())}] " +
                "[${payload.optString("level", "INFO")}] [${payload.optString("category", "web")}] " +
                payload.optString("message", "").replace(Regex("[\r\n]+"), " ").take(1200) + "\n"
            val file = File(baseDir, "diagnostics.log")
            file.parentFile?.mkdirs()
            file.appendText(line, Charsets.UTF_8)
            StorageApiResult(true, 200, JSONObject().put("ok", true))
        } catch (e: Exception) {
            StorageApiResult(false, 500, JSONObject(), "write_failed", e.message ?: "写入诊断日志失败")
        }
    }

    fun exportDiagnostics(payload: JSONObject): StorageApiResult {
        return try {
            cleanupOldExports()
            exportCacheDir.mkdirs()
            val file = File(exportCacheDir, "butian-diagnostics-${System.currentTimeMillis()}.log")
            val native = File(baseDir, "diagnostics.log").takeIf { it.isFile }?.readText(Charsets.UTF_8).orEmpty()
            file.writeText(payload.optString("clientSummary", "") + "\n\n" +
                "----- 前端诊断日志 -----\n" + payload.optString("clientLogs", "") + "\n\n" +
                "----- 安卓端诊断日志 -----\n" + native, Charsets.UTF_8)
            onShareTextFile?.invoke(file, "text/plain", "导出诊断日志")
            StorageApiResult(true, 200, JSONObject().put("saved", true).put("cancelled", false))
        } catch (e: Exception) {
            StorageApiResult(false, 500, JSONObject(), "export_failed", e.message ?: "导出诊断日志失败")
        }
    }

    fun clearDiagnostics(): StorageApiResult {
        return try {
            File(baseDir, "diagnostics.log").delete()
            StorageApiResult(true, 200, JSONObject().put("ok", true))
        } catch (e: Exception) {
            StorageApiResult(false, 500, JSONObject(), "delete_failed", e.message ?: "清理诊断日志失败")
        }
    }

    // MARK: - Validation helpers

    private fun verifyAccountLocked(expectedUserId: String?, expectedSessionId: String?): StorageApiResult? {
        val active = activeUserId
            ?: return authError()
        val expUser = expectedUserId?.trim().orEmpty()
        val expSess = expectedSessionId?.trim().orEmpty()
        if (expUser.isNotEmpty() && expUser != active) {
            return StorageApiResult(false, 409, JSONObject(), "account_mismatch", "账号已切换，请刷新页面")
        }
        if (expSess.isNotEmpty() && expSess != sessionId) {
            return StorageApiResult(false, 409, JSONObject(), "account_mismatch", "会话已切换，请刷新页面")
        }
        return null
    }

    private fun authError(): StorageApiResult =
        StorageApiResult(false, 401, JSONObject(), "account_required", "请先登录统一身份认证")

    private fun ensureUserDirs(uid: String) {
        userDir(uid).mkdirs()
        notesDir(uid).mkdirs()
        noteImagesDir(uid).mkdirs()
        searchIndexDir(uid).mkdirs()
        offlineVideosDir(uid).mkdirs()
    }

    private fun qualityLabel(quality: String): String = when (quality.lowercase()) {
        "original" -> "原画"
        "540p" -> "540P"
        "480p" -> "480P"
        else -> "720P"
    }

    private fun viewLabel(viewMode: String): String = when (viewMode.lowercase()) {
        "dual" -> "双屏"
        "teacher" -> "仅教师/黑板"
        else -> "仅 PPT"
    }

    private fun offlineVideoFileName(
        courseName: String,
        lectureTitle: String,
        courId: String,
        viewMode: String,
        qualityLabel: String,
        teacherStream: Boolean = false,
    ): String {
        fun part(raw: String, fallback: String): String {
            val cleaned = raw.replace(Regex("[\\\\/:*?\"<>|\\u0000\\r\\n\\t]"), "_")
                .trim(' ', '.')
                .take(48)
            return cleaned.ifEmpty { fallback }
        }
        val course = part(courseName, "课程")
        val lecture = part(lectureTitle, "课程回放")
        val stream = if (teacherStream) "教师画面" else when (viewMode) {
            "dual" -> "双屏PPT"
            "teacher" -> "教师画面"
            else -> "仅PPT"
        }
        val id = sanitizeToken(courId).takeLast(8).ifEmpty { "未知" }
        return "${course}_${lecture}_${stream}_${qualityLabel}_课次$id.mp4"
    }

    private fun userDir(uid: String) = File(usersDir, sanitizeToken(uid))
    private fun userPrefsFile(uid: String) = File(userDir(uid), "user_prefs.json")
    private fun notesDir(uid: String) = File(userDir(uid), "notes")
    private fun noteFile(uid: String, courId: String) = File(notesDir(uid), "${sanitizeToken(courId)}.json")
    private fun noteImagesDir(uid: String) = File(userDir(uid), "note_images")
    private fun searchIndexDir(uid: String) = File(userDir(uid), "search_index")
    private fun offlineDir(uid: String) = File(userDir(uid), "offline")
    private fun offlineVideosDir(uid: String) = File(offlineDir(uid), "videos")
    private fun offlineRecordsFile(uid: String) = File(offlineDir(uid), "records.json")

    private fun cleanupOfflineFilesLocked(uid: String, courId: String, vararg names: String?) {
        names.forEach { raw ->
            val safe = raw?.takeIf { it.isNotBlank() }?.let { sanitizeFilenameOnly(it) } ?: return@forEach
            File(offlineVideosDir(uid), safe).delete()
        }
        val base = sanitizeToken(courId)
        File(offlineDir(uid), "tmp").listFiles()
            ?.filter { it.name.startsWith(base) }
            ?.forEach { it.delete() }
    }

    private fun findOfflineRecordLocked(uid: String, courId: String): JSONObject? {
        val records = readJsonArrayOrDefault(offlineRecordsFile(uid))
        for (i in 0 until records.length()) {
            val record = records.optJSONObject(i) ?: continue
            if (record.optString("courId") == courId) return record
        }
        return null
    }

    private fun upsertOfflineRecordLocked(uid: String, record: JSONObject) {
        val records = readJsonArrayOrDefault(offlineRecordsFile(uid))
        val courId = record.optString("courId")
        var replaced = false
        for (i in 0 until records.length()) {
            val existing = records.optJSONObject(i) ?: continue
            if (existing.optString("courId") == courId) {
                records.put(i, record)
                replaced = true
                break
            }
        }
        if (!replaced) records.put(record)
        CookieStore.writeAtomically(offlineRecordsFile(uid), records.toString().toByteArray(Charsets.UTF_8))
    }

    private fun parseJsonObject(bytes: ByteArray): JSONObject? = try {
        if (bytes.isEmpty()) JSONObject() else JSONObject(String(bytes, Charsets.UTF_8))
    } catch (_: Exception) {
        null
    }

    private fun readJsonObjectOrNull(file: File): JSONObject? = try {
        if (!file.isFile) null else JSONObject(file.readText(Charsets.UTF_8))
    } catch (_: Exception) {
        null
    }

    private fun readJsonObjectOrDefault(file: File): JSONObject =
        readJsonObjectOrNull(file) ?: JSONObject()

    private fun readJsonArrayOrDefault(file: File): JSONArray = try {
        if (!file.isFile) JSONArray() else JSONArray(file.readText(Charsets.UTF_8))
    } catch (_: Exception) {
        JSONArray()
    }

    private fun writeJsonAtomically(file: File, obj: JSONObject): Boolean =
        CookieStore.writeAtomically(file, obj.toString().toByteArray(Charsets.UTF_8))

    companion object {
        val SHARED_PREF_KEYS = setOf(
            "theme", "defaultSpeed", "subtitleEnabled", "sidebarOpen",
            "layoutMode", "videoFit", "enhanceLevel", "audioEnhance",
            "autoCheckUpdate", "videoPreload", "onboardingCompleted",
        )
        val LEARNING_PREF_KEYS = setOf(
            "favorites", "favoriteLectures", "courseRemarks", "watchProgress",
        )
        private val PNG_MAGIC = byteArrayOf(0x89.toByte(), 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A)
        private val PDF_MAGIC = byteArrayOf(0x25, 0x50, 0x44, 0x46, 0x2D) // %PDF-
        private const val MAX_DOWNLOAD_REDIRECTS = 5
        private const val MAX_PDF_DOWNLOAD_BYTES = 100L * 1024L * 1024L

        fun isAuthRedirectUrl(url: HttpUrl): Boolean {
            val host = url.host.lowercase()
            if (host == "authserver.nuaa.edu.cn") return true
            val path = url.encodedPath.lowercase()
            return path.contains("/authserver") || path.contains("/login")
        }

        /** Resolve a redirect and accept only non-auth HTTPS hosts under nuaa.edu.cn. */
        fun resolveAllowedNuaaRedirect(currentUrl: String, location: String?): String? {
            if (location.isNullOrBlank()) return null
            val current = currentUrl.toHttpUrlOrNull() ?: return null
            val next = current.resolve(location) ?: return null
            return next.takeIf { isAllowedNuaaUrl(it) && !isAuthRedirectUrl(it) }?.toString()
        }

        /** Resolve /api/... courseware URLs and validate against NUAA HTTPS whitelist. */
        fun resolveCoursewareUrl(rawUrl: String): String? {
            val trimmed = rawUrl.trim()
            if (trimmed.isEmpty()) return null
            val resolved = if (trimmed.startsWith("/api/")) {
                "https://ft.nuaa.edu.cn/jy-application-resourcemanage${trimmed.removePrefix("/api")}"
            } else {
                trimmed
            }
            val httpUrl = resolved.toHttpUrlOrNull() ?: return null
            if (!isAllowedNuaaUrl(httpUrl) || isAuthRedirectUrl(httpUrl)) return null
            return httpUrl.toString()
        }

        /** Validate downloaded courseware response bytes against HTML/JSON error pages and PDF header. */
        fun validateCoursewareBytes(contentType: String?, headBytes: ByteArray, expectPdf: Boolean): String? {
            val ct = contentType?.trim()?.lowercase().orEmpty()
            var start = 0
            if (headBytes.size >= 3 &&
                headBytes[0] == 0xEF.toByte() &&
                headBytes[1] == 0xBB.toByte() &&
                headBytes[2] == 0xBF.toByte()
            ) {
                start = 3
            }
            val headText = String(headBytes, start, (headBytes.size - start).coerceAtLeast(0), Charsets.UTF_8)
                .trimStart()
                .lowercase(Locale.ROOT)
            val looksLikeMarkupOrJson = headText.startsWith("<!doctype html")
                || headText.startsWith("<html")
                || headText.startsWith("<head")
                || headText.startsWith("<body")
                || headText.startsWith("<script")
                || headText.startsWith("<?xml")
                || headText.startsWith("{")
                || headText.startsWith("[{\"")
            if (looksLikeMarkupOrJson) {
                return "下载内容疑似网页或错误响应，请重新登录后重试"
            }
            if (expectPdf) {
                if (ct.startsWith("text/html") || ct.startsWith("application/json")) {
                    return "服务器返回的不是 PDF 文件，请重新登录后重试"
                }
                if (headBytes.size < PDF_MAGIC.size || !PDF_MAGIC.indices.all { headBytes[it] == PDF_MAGIC[it] }) {
                    return "文件内容缺少有效 PDF 文件头，可能登录已失效或文件已损坏"
                }
            }
            return null
        }

        fun uniqueZipEntryName(rawName: String, used: MutableSet<String>): String {
            val dotIdx = rawName.lastIndexOf('.')
            val base = if (dotIdx > 0) rawName.substring(0, dotIdx) else rawName
            val ext = if (dotIdx > 0) rawName.substring(dotIdx) else ""
            var candidate = rawName
            var seq = 2
            while (!used.add(candidate.lowercase(Locale.ROOT))) {
                candidate = "$base-$seq$ext"
                seq += 1
            }
            return candidate
        }

        fun wrapLinesByWidth(
            text: String,
            maxWidth: Float,
            measureWidth: (String) -> Float,
            fallbackMaxChars: Int = 36,
        ): List<String> {
            val normalized = text.replace("\r\n", "\n").replace('\r', '\n')
            val paragraphs = normalized.split('\n')
            val useFallback = measureWidth("测") <= 0f || maxWidth <= 0f
            val result = mutableListOf<String>()
            for (para in paragraphs) {
                if (para.isEmpty()) {
                    result += ""
                    continue
                }
                if (useFallback) {
                    var idx = 0
                    while (idx < para.length) {
                        val end = (idx + fallbackMaxChars).coerceAtMost(para.length)
                        result += para.substring(idx, end)
                        idx = end
                    }
                    continue
                }
                val current = StringBuilder()
                for (ch in para) {
                    val candidate = current.toString() + ch
                    if (current.isNotEmpty() && measureWidth(candidate) > maxWidth) {
                        result += current.toString()
                        current.setLength(0)
                    }
                    current.append(ch)
                }
                if (current.isNotEmpty()) {
                    result += current.toString()
                }
            }
            return result
        }

        fun isAllowedNuaaUrl(rawUrl: String): Boolean {
            val httpUrl = rawUrl.toHttpUrlOrNull() ?: return false
            return isAllowedNuaaUrl(httpUrl)
        }

        fun isAllowedNuaaUrl(url: HttpUrl): Boolean {
            val scheme = url.scheme.lowercase()
            if (scheme != "https") return false
            val host = url.host.lowercase()
            return host == "nuaa.edu.cn" || host.endsWith(".nuaa.edu.cn")
        }

        fun hasPngHeader(bytes: ByteArray): Boolean {
            if (bytes.size < PNG_MAGIC.size) return false
            for (i in PNG_MAGIC.indices) {
                if (bytes[i] != PNG_MAGIC[i]) return false
            }
            return true
        }

        fun sanitizeToken(raw: String): String {
            val cleaned = raw.replace(Regex("[^a-zA-Z0-9._-]"), "_").trim('_', '.')
            return cleaned.take(120).ifEmpty { "default" }
        }

        fun sanitizeFilenameOnly(raw: String): String? {
            val decoded = try {
                URLDecoder.decode(raw, "UTF-8")
            } catch (_: Exception) {
                raw
            }
            if (decoded.isBlank() || decoded.contains('/') || decoded.contains('\\') || decoded.contains("..")) {
                return null
            }
            return decoded
        }

        fun sanitizeExportFilename(raw: String, fallback: String): String {
            val cleaned = raw.replace(Regex("[\\\\/:*?\"<>|\\u0000\\r\\n\\t]"), "_")
                .trim(' ', '.')
                .replace(Regex("__+"), "_")
                .take(120)
            return cleaned.ifEmpty { fallback }
        }
    }
}
