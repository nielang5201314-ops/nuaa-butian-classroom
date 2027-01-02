package edu.nuaa.butian

import okhttp3.Call
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.net.URLEncoder
import java.security.MessageDigest
import java.util.Base64
import java.util.concurrent.TimeUnit

data class AndroidUpdateInfo(
    val version: String,
    val releaseNotes: String,
    val url: String,
    val sha256: String,
    val fileName: String,
)

sealed class UpdateCheckResult {
    data object UpToDate : UpdateCheckResult()
    data class Available(val info: AndroidUpdateInfo) : UpdateCheckResult()
    data class Error(val message: String) : UpdateCheckResult()
}

/**
 * Gitee-backed Android self-update helper mirroring macos/Sources/UpdateManager.swift
 * and windows/src/UpdateManager.cpp. Pure JVM parsing helpers (no android.net.Uri)
 * keep unit tests deterministic under Robolectric-free JUnit.
 */
class UpdateManager(
    private val client: OkHttpClient = defaultClient(),
) {
    private val activeCalls = HashSet<Call>()
    private val lock = Any()

    fun cancelAll() {
        val calls: List<Call>
        synchronized(lock) {
            calls = activeCalls.toList()
            activeCalls.clear()
        }
        calls.forEach { it.cancel() }
        client.dispatcher.cancelAll()
    }

    fun check(
        currentVersion: String,
        manifestUrl: String = BuildConfig.UPDATE_MANIFEST_URL,
    ): UpdateCheckResult {
        val parsedManifest = parseSafeUrl(manifestUrl)
        if (parsedManifest == null || !isTrustedUpdateUrl(parsedManifest.toString())) {
            return UpdateCheckResult.Error("更新清单地址不受信任")
        }

        val ua = "ButianClassroom/$currentVersion"
        var lastCode = 0
        var lastError = ""
        try {
            val rawResp = executeTrustedRedirects(parsedManifest, ua)
            rawResp.use { resp ->
                lastCode = resp.code
                if (resp.isSuccessful) {
                    val body = resp.body?.string().orEmpty()
                    if (body.isNotBlank()) {
                        return parseManifestJson(body, currentVersion)
                    }
                }
            }
        } catch (e: Exception) {
            lastError = e.message.orEmpty()
        }

        // Only fall back to Gitee API v5 when querying the official Gitee raw URL.
        if (manifestUrl == DEFAULT_MANIFEST_URL) {
            val apiUrl = parseSafeUrl(GITEE_API_FALLBACK_URL)
            if (apiUrl != null) {
                try {
                    executeTrustedRedirects(apiUrl, ua).use { resp ->
                        lastCode = resp.code
                        if (resp.isSuccessful) {
                            val obj = JSONObject(resp.body?.string().orEmpty())
                            val b64 = obj.optString("content", "").replace("\n", "").replace("\r", "")
                            if (b64.isNotBlank()) {
                                val decoded = String(Base64.getDecoder().decode(b64), Charsets.UTF_8)
                                return parseManifestJson(decoded, currentVersion)
                            }
                        }
                    }
                } catch (e: Exception) {
                    if (lastError.isBlank()) lastError = e.message.orEmpty()
                }
            }
        }

        val message = when {
            lastCode in 500..599 -> "Gitee 更新服务暂时不可用（HTTP $lastCode），请稍后重试"
            lastCode > 0 -> "无法读取 Gitee 更新清单（HTTP $lastCode），请稍后重试"
            lastError.isNotBlank() -> lastError
            else -> "无法连接更新服务器，请检查网络后重试"
        }
        return UpdateCheckResult.Error(message)
    }

    fun downloadApk(info: AndroidUpdateInfo, updatesDir: File, currentVersion: String = BuildConfig.VERSION_NAME): File {
        val targetUrl = parseSafeUrl(info.url)
            ?: throw IllegalStateException("更新包地址无效")
        if (!isTrustedUpdateUrl(targetUrl.toString())) {
            throw IllegalStateException("更新包地址不受信任")
        }
        val expectedSha = info.sha256.trim().lowercase()
        if (!isValidSha256(expectedSha)) {
            throw IllegalStateException("更新清单缺少有效的 SHA-256")
        }

        val safeName = sanitizeApkFileName(info.fileName, info.version)
        updatesDir.mkdirs()
        val partFile = File(updatesDir, "$safeName.part")
        val finalFile = File(updatesDir, safeName)
        partFile.delete()

        val digest = MessageDigest.getInstance("SHA-256")
        var totalWritten = 0L
        try {
            executeTrustedRedirects(targetUrl, "ButianClassroom/$currentVersion").use { resp ->
                if (!resp.isSuccessful) {
                    val msg = if (resp.code in 500..599) {
                        "Gitee 更新服务暂时不可用（HTTP ${resp.code}），请稍后重试"
                    } else {
                        "下载更新包失败（HTTP ${resp.code}）"
                    }
                    throw IllegalStateException(msg)
                }
                val body = resp.body ?: throw IllegalStateException("更新包响应为空")
                val declaredLen = body.contentLength()
                if (declaredLen > MAX_DOWNLOAD_BYTES) {
                    throw IllegalStateException("更新包超过大小限制")
                }
                body.byteStream().use { input ->
                    FileOutputStream(partFile).use { output ->
                        val buffer = ByteArray(64 * 1024)
                        while (true) {
                            val read = input.read(buffer)
                            if (read <= 0) break
                            totalWritten += read
                            if (totalWritten > MAX_DOWNLOAD_BYTES) {
                                throw IllegalStateException("更新包超过大小限制")
                            }
                            digest.update(buffer, 0, read)
                            output.write(buffer, 0, read)
                        }
                    }
                }
            }
            if (totalWritten <= 0L) {
                throw IllegalStateException("下载的更新包为空")
            }
            val actualSha = digest.digest().joinToString("") { "%02x".format(it) }
            if (actualSha != expectedSha) {
                throw IllegalStateException("更新包 SHA-256 校验失败，请重试")
            }
            updatesDir.listFiles()?.forEach { file ->
                if (file.isFile && file.name.endsWith(".apk") && file.name != finalFile.name) {
                    file.delete()
                }
            }
            if (finalFile.exists()) finalFile.delete()
            if (!partFile.renameTo(finalFile)) {
                partFile.copyTo(finalFile, overwrite = true)
                partFile.delete()
            }
            return finalFile
        } catch (e: Exception) {
            partFile.delete()
            throw e
        }
    }

    private fun executeTrustedRedirects(initialUrl: HttpUrl, userAgent: String): Response {
        var current = initialUrl
        repeat(MAX_REDIRECTS) {
            if (!isTrustedUpdateUrl(current.toString())) {
                throw IllegalStateException("更新跳转地址不受信任")
            }
            val req = Request.Builder()
                .url(current)
                .header("User-Agent", userAgent)
                .header("Cache-Control", "no-cache")
                .build()
            val call = client.newCall(req)
            synchronized(lock) { activeCalls.add(call) }
            val resp = try {
                call.execute()
            } catch (e: Exception) {
                synchronized(lock) { activeCalls.remove(call) }
                throw e
            }
            if (resp.code !in 300..399) {
                synchronized(lock) { activeCalls.remove(call) }
                return resp
            }
            val location = resp.header("Location")?.trim()
            resp.close()
            synchronized(lock) { activeCalls.remove(call) }
            if (location.isNullOrEmpty()) {
                throw IllegalStateException("更新服务器返回空跳转地址")
            }
            val next = parseSafeUrl(location) ?: current.resolve(location)
                ?: throw IllegalStateException("更新跳转地址无效")
            if (!isTrustedUpdateUrl(next.toString())) {
                throw IllegalStateException("更新跳转地址不受信任")
            }
            current = next
        }
        throw IllegalStateException("更新重定向次数过多")
    }

    companion object {
        const val DEFAULT_MANIFEST_URL = "https://gitee.com/liucheng270/nuaa-butian-classroom-releases/raw/main/update.json"
        const val GITEE_API_FALLBACK_URL = "https://gitee.com/api/v5/repos/liucheng270/nuaa-butian-classroom-releases/contents/update.json"
        const val RELEASES_PAGE_URL = "https://github.com/nielang5201314-ops/nuaa-butian-classroom/releases"
        private const val MAX_REDIRECTS = 5
        private const val MAX_DOWNLOAD_BYTES = 512L * 1024L * 1024L

        private fun defaultClient(): OkHttpClient = OkHttpClient.Builder()
            .followRedirects(false)
            .followSslRedirects(false)
            .connectTimeout(20, TimeUnit.SECONDS)
            .readTimeout(60, TimeUnit.SECONDS)
            .build()

        fun isTrustedUpdateUrl(raw: String): Boolean {
            val parsed = parseSafeUrl(raw) ?: return false
            if (!parsed.isHttps) return false
            val host = parsed.host.lowercase()
            return host == "gitee.com" ||
                host.endsWith(".gitee.com") ||
                host == "raw.giteeusercontent.com" ||
                host.endsWith(".giteeusercontent.com") ||
                host == "github.com" ||
                host == "api.github.com" ||
                host.endsWith(".github.com") ||
                host.endsWith(".githubusercontent.com")
        }

        /** Percent-encodes non-ASCII characters (e.g. Chinese APK names) without double-encoding ASCII or %XX. */
        fun parseSafeUrl(raw: String): HttpUrl? {
            val trimmed = raw.trim()
            if (trimmed.isEmpty()) return null
            val sb = StringBuilder(trimmed.length)
            for (ch in trimmed) {
                if (ch.code <= 0x7F) {
                    sb.append(ch)
                } else {
                    sb.append(URLEncoder.encode(ch.toString(), "UTF-8").replace("+", "%20"))
                }
            }
            return sb.toString().toHttpUrlOrNull()
        }

        fun isValidSha256(value: String?): Boolean {
            if (value == null) return false
            val trimmed = value.trim()
            return trimmed.length == 64 && trimmed.all { it in '0'..'9' || it in 'a'..'f' || it in 'A'..'F' }
        }

        fun sanitizeApkFileName(rawName: String?, version: String): String {
            val candidate = rawName?.trim()?.substringAfterLast('/')?.substringAfterLast('\\').orEmpty()
            if (candidate.isNotEmpty() && candidate != "." && candidate != ".." && candidate.lowercase().endsWith(".apk")) {
                return candidate
            }
            val safeVer = version.replace(Regex("[^A-Za-z0-9._-]"), "_")
            return "butian-v$safeVer-android.apk"
        }

        fun parseManifestJson(rawJson: String, currentVersion: String): UpdateCheckResult {
            val manifest = try {
                JSONObject(rawJson)
            } catch (_: Exception) {
                return UpdateCheckResult.Error("更新清单格式无效")
            }
            val latestVer = manifest.optString("version", "").trim()
            if (latestVer.isEmpty()) {
                return UpdateCheckResult.Error("更新清单缺少版本号")
            }
            if (!isNewerVersion(latestVer, currentVersion)) {
                return UpdateCheckResult.UpToDate
            }
            val releaseNotes = manifest.optString("releaseNotes", manifest.optString("notes", "")).trim()
            val platforms = manifest.optJSONObject("platforms")
            val target = platforms?.optJSONObject("android-arm64") ?: platforms?.optJSONObject("android")
                ?: return UpdateCheckResult.Error("已发布新版本 $latestVer，但暂未包含 Android 安装包")

            val url = target.optString("url", target.optString("installerUrl", "")).trim()
            val safeUrl = parseSafeUrl(url)
            if (safeUrl == null || !isTrustedUpdateUrl(safeUrl.toString())) {
                return UpdateCheckResult.Error("更新包地址不受信任")
            }
            val sha256 = target.optString("sha256", "").trim().lowercase()
            if (!isValidSha256(sha256)) {
                return UpdateCheckResult.Error("更新清单缺少有效的 SHA-256")
            }
            val fileName = sanitizeApkFileName(target.optString("fileName", ""), latestVer)
            return UpdateCheckResult.Available(
                AndroidUpdateInfo(
                    version = latestVer,
                    releaseNotes = releaseNotes,
                    url = safeUrl.toString(),
                    sha256 = sha256,
                    fileName = fileName,
                ),
            )
        }

        private fun parseVersion(raw: String): Pair<List<Long>, String> {
            var s = raw.trim()
            if (s.startsWith("v", ignoreCase = true)) s = s.substring(1)
            val nums = ArrayList<Long>()
            var pos = 0
            while (pos < s.length && s[pos] in '0'..'9') {
                var v = 0L
                while (pos < s.length && s[pos] in '0'..'9') {
                    val digit = (s[pos] - '0').toLong()
                    v = if (v > (Long.MAX_VALUE - digit) / 10L) Long.MAX_VALUE else v * 10L + digit
                    pos++
                }
                nums.add(v)
                if (pos < s.length && s[pos] == '.') {
                    pos++
                } else {
                    break
                }
            }
            while (pos < s.length && (s[pos] == '-' || s[pos] == '.')) pos++
            val prerelease = if (pos < s.length) s.substring(pos).lowercase() else ""
            return nums to prerelease
        }

        fun isNewerVersion(candidate: String, current: String): Boolean {
            val (lNums, lPre) = parseVersion(candidate)
            val (rNums, rPre) = parseVersion(current)
            val count = maxOf(lNums.size, rNums.size)
            for (i in 0 until count) {
                val a = if (i < lNums.size) lNums[i] else 0L
                val b = if (i < rNums.size) rNums[i] else 0L
                if (a != b) return a > b
            }
            if (lPre.isEmpty() && rPre.isNotEmpty()) return true
            if (lPre.isNotEmpty() && rPre.isEmpty()) return false
            if (lPre.isNotEmpty() && rPre.isNotEmpty()) {
                val lp = lPre.split('.')
                val rp = rPre.split('.')
                val n = maxOf(lp.size, rp.size)
                for (i in 0 until n) {
                    if (i >= lp.size) return false
                    if (i >= rp.size) return true
                    if (lp[i] == rp[i]) continue
                    val ln = lp[i].toLongOrNull()
                    val rn = rp[i].toLongOrNull()
                    return if (ln != null && rn != null) ln > rn else lp[i] > rp[i]
                }
            }
            return false
        }
    }
}
