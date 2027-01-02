package edu.nuaa.butian

import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.MediaType.Companion.toMediaTypeOrNull
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject
import java.io.BufferedInputStream
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.InputStream
import java.io.OutputStream
import java.io.RandomAccessFile
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.net.URLDecoder
import java.security.MessageDigest
import java.security.SecureRandom
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

fun interface AssetProvider {
    fun open(relativePath: String): ByteArray?
}

/**
 * Embedded loopback HTTP/1.1 server bound strictly to 127.0.0.1:0.
 * Handles:
 *   - Static SPA assets from APK assets/web/
 *   - /api/... authenticated proxy to https://ft.nuaa.edu.cn/jy-application-resourcemanage/...
 *   - /media?url=... streaming HTTP Range proxy to nuaa.edu.cn subdomains (zero full-file RAM buffering)
 *   - /local/... persistence APIs backed by StorageManager
 */
class LocalServer(
    private val assetProvider: AssetProvider,
    private val cookieStore: CookieStore,
    private val storageManager: StorageManager,
    providedToken: String? = null,
    preloadCacheDir: File = File(storageManager.exportCacheDir.parentFile ?: storageManager.baseDir, "media-preload"),
) {
    val authToken: String = if (!providedToken.isNullOrBlank()) {
        providedToken
    } else {
        val bytes = ByteArray(32)
        SecureRandom().nextBytes(bytes)
        bytes.joinToString("") { "%02x".format(it) }
    }

    var port: Int = 0
        private set

    private val running = AtomicBoolean(false)
    private var serverSocket: ServerSocket? = null
    private var executor: ExecutorService? = null
    private var acceptThread: Thread? = null

    private val apiClient = OkHttpClient.Builder()
        .followRedirects(false)
        .followSslRedirects(false)
        .connectTimeout(15, TimeUnit.SECONDS)
        .readTimeout(25, TimeUnit.SECONDS)
        .writeTimeout(25, TimeUnit.SECONDS)
        .build()

    private val mediaClient = OkHttpClient.Builder()
        .followRedirects(false)
        .connectTimeout(15, TimeUnit.SECONDS)
        .readTimeout(60, TimeUnit.SECONDS)
        .build()

    internal val preloadCache = MediaPreloadCache(preloadCacheDir, mediaClient, cookieStore)

    fun start(): Int {
        if (running.get()) return port
        val socket = ServerSocket(0, 64, InetAddress.getByName("127.0.0.1"))
        serverSocket = socket
        port = socket.localPort
        running.set(true)
        // Bound local request concurrency on a dedicated worker pool while keeping
        // the accept loop on its own daemon thread so long-lived media streams
        // never starve connection acceptance.
        val pool = Executors.newFixedThreadPool(MAX_CONNECTION_THREADS)
        executor = pool
        val thread = Thread({ acceptLoop(socket, pool) }, "butian-local-accept").apply {
            isDaemon = true
            start()
        }
        acceptThread = thread
        return port
    }

    fun stop() {
        running.set(false)
        preloadCache.shutdown()
        try {
            serverSocket?.close()
        } catch (_: Exception) {
        }
        serverSocket = null
        acceptThread?.interrupt()
        acceptThread = null
        executor?.shutdownNow()
        executor = null
    }

    private fun acceptLoop(server: ServerSocket, pool: ExecutorService) {
        while (running.get() && !server.isClosed) {
            val client = try {
                server.accept()
            } catch (_: Exception) {
                if (!running.get()) break
                continue
            }
            try {
                client.tcpNoDelay = true
                client.soTimeout = 30_000
                pool.execute { handleClient(client) }
            } catch (_: Exception) {
                try {
                    client.close()
                } catch (_: Exception) {
                }
            }
        }
    }

    private fun handleClient(socket: Socket) {
        socket.use { sock ->
            val input = BufferedInputStream(sock.getInputStream())
            val output = sock.getOutputStream()

            val request = when (val result = readHttpRequest(input)) {
                is ReadResult.Ok -> result.req
                ReadResult.PayloadTooLarge -> {
                    sendJson(
                        output,
                        413,
                        JSONObject().put("error", "请求体超过 32 MB 上限").put("errorCode", "payload_too_large"),
                    )
                    return
                }
                ReadResult.Failed -> return
            }

            val qIdx = request.target.indexOf('?')
            val path = if (qIdx >= 0) request.target.substring(0, qIdx) else request.target
            val query = if (qIdx >= 0) request.target.substring(qIdx + 1) else ""

            try {
                when {
                    path == "/api" || path.startsWith("/api/") -> {
                        if (!isAuthorized(request.headers, query, allowQueryToken = false)) {
                            sendUnauthorized(output)
                            return
                        }
                        handleApiProxy(output, request, path, query)
                    }
                    path == "/media" || path == "/media.mp4" || path == "/media.m3u8" -> {
                        if (!isAuthorized(request.headers, query, allowQueryToken = true)) {
                            sendUnauthorized(output)
                            return
                        }
                        handleMediaProxy(output, request, path, query)
                    }
                    path.startsWith("/local/") -> {
                        val allowQuery = path.startsWith("/local/note-image/") || path.startsWith("/local/offline-video/")
                        if (!isAuthorized(request.headers, query, allowQueryToken = allowQuery)) {
                            sendUnauthorized(output)
                            return
                        }
                        handleLocalApi(output, request, path, query)
                    }
                    else -> handleStatic(output, request.method, path)
                }
            } catch (_: Exception) {
                // Client disconnected mid-stream (e.g. seek cancel) or unexpected socket error
            }
        }
    }

    // MARK: - Static SPA Assets

    private fun handleStatic(output: OutputStream, method: String, rawPath: String) {
        val cleanPath = rawPath.removePrefix("/").ifEmpty { "index.html" }
        if (cleanPath.contains("..")) {
            sendJson(output, 403, JSONObject().put("error", "forbidden"))
            return
        }
        var bytes = assetProvider.open(cleanPath)
        var servedPath = cleanPath
        if (bytes == null && !cleanPath.contains('.')) {
            // SPA fallback
            bytes = assetProvider.open("index.html")
            servedPath = "index.html"
        }
        if (bytes == null) {
            sendRaw(output, 404, "text/plain; charset=utf-8", "Not Found".toByteArray(Charsets.UTF_8), method == "HEAD")
            return
        }

        // The local auth token is provided through the Android JS bridge. Do
        // not inject it into HTML, because another app on the device could
        // scan the loopback port and read an unauthenticated index response.
        val finalBytes = bytes
        val mime = guessMimeType(servedPath)
        val extraHeaders = if (servedPath == "index.html") {
            mapOf("Cache-Control" to "no-store")
        } else {
            mapOf("Cache-Control" to "public, max-age=3600")
        }
        sendRaw(output, 200, mime, finalBytes, method == "HEAD", extraHeaders)
    }

    // MARK: - API Proxy

    private fun handleApiProxy(output: OutputStream, req: HttpRequest, path: String, query: String) {
        val subPath = path.removePrefix("/api")
        val lowerSub = subPath.lowercase()
        if (lowerSub.contains("..") || lowerSub.contains('\\') || lowerSub.contains("%2e")) {
            sendJson(output, 400, JSONObject().put("error", "invalid api path"))
            return
        }
        val targetUrlStr = buildString {
            append("https://ft.nuaa.edu.cn/jy-application-resourcemanage")
            append(subPath)
            if (query.isNotEmpty()) {
                append('?')
                append(query)
            }
        }
        val targetUrl = targetUrlStr.toHttpUrlOrNull()
        if (targetUrl == null || !targetUrl.encodedPath.startsWith("/jy-application-resourcemanage/")) {
            sendJson(output, 400, JSONObject().put("error", "invalid url"))
            return
        }

        val builder = Request.Builder()
            .url(targetUrl)
            .header("Referer", "https://ft.nuaa.edu.cn/jy-application-resourcemanage-ui/")
            .header("Origin", "https://ft.nuaa.edu.cn")
            .header("Accept", req.headers["accept"] ?: "application/json")

        cookieStore.headerFor(targetUrl)?.let { builder.header("Cookie", it) }

        val method = req.method.uppercase()
        if (method == "GET" || method == "HEAD") {
            builder.method(method, null)
        } else {
            val ct = req.headers["content-type"] ?: "application/json; charset=utf-8"
            builder.method(method, req.body.toRequestBody(ct.toMediaTypeOrNull()))
        }

        try {
            apiClient.newCall(builder.build()).execute().use { resp ->
                val setCookies = resp.headers("Set-Cookie")
                if (setCookies.isNotEmpty()) {
                    cookieStore.updateFromSetCookieHeaders(targetUrl, setCookies)
                }

                if (resp.code in 300..399) {
                    val loc = resp.header("Location")?.lowercase().orEmpty()
                    if (loc.contains("authserver") || loc.contains("login")) {
                        sendJson(output, 401, JSONObject().put("authRequired", true))
                        return
                    }
                }
                if (resp.code == 401) {
                    sendJson(output, 401, JSONObject().put("authRequired", true))
                    return
                }

                val ct = resp.header("Content-Type") ?: "application/json; charset=utf-8"
                val bodyBytes = if (method == "HEAD") {
                    ByteArray(0)
                } else {
                    readLimitedBody(resp.body, MAX_API_RESPONSE_BYTES) ?: run {
                        sendJson(
                            output,
                            502,
                            JSONObject().put("error", "上游响应超过 32 MB 上限").put("errorCode", "response_too_large"),
                        )
                        return
                    }
                }
                sendRaw(output, resp.code, ct, bodyBytes, method == "HEAD")
            }
        } catch (e: Exception) {
            sendJson(output, 502, JSONObject().put("error", e.message ?: "上游服务不可达"))
        }
    }

    // MARK: - Streaming Media Proxy

    private class AuthRequiredMediaException : RuntimeException("auth required")

    private fun handleMediaProxy(output: OutputStream, req: HttpRequest, requestPath: String, query: String) {
        val rawParam = queryParam(query, "url")
        val decoded = rawParam?.let { urlDecode(it) }.orEmpty()
        val mediaUrl = decoded.toHttpUrlOrNull()
        if (mediaUrl == null || !StorageManager.isAllowedNuaaUrl(mediaUrl) || StorageManager.isAuthRedirectUrl(mediaUrl)) {
            sendJson(output, 403, JSONObject().put("error", "disallowed media url"))
            return
        }

        val method = if (req.method.equals("HEAD", true)) "HEAD" else "GET"
        val isPreview = queryParam(query, "preview") == "1"
        val isM3u8 = requestPath.endsWith(".m3u8", ignoreCase = true) ||
            mediaUrl.encodedPath.endsWith(".m3u8", ignoreCase = true)
        val rangeHeader = req.headers["range"]
        if (!isPreview && !isM3u8) {
            if (preloadCache.serveCachedRange(output, decoded, rangeHeader, method == "HEAD")) {
                return
            }
            val startOffset = MediaPreloadCache.parseOpenByteRange(rangeHeader)?.first ?: 0L
            preloadCache.notePlaybackOffset(decoded, startOffset)
        }

        val builder = Request.Builder()
            .url(mediaUrl)
            .method(method, null)
            .header("Referer", "https://ft.nuaa.edu.cn/")

        rangeHeader?.let { builder.header("Range", it) }
        cookieStore.headerFor(mediaUrl)?.let { builder.header("Cookie", it) }

        var headersSent = false
        try {
            executeMediaRequest(builder.build()).use { resp ->
                val rawCt = resp.header("Content-Type")
                val normalizedCt = rawCt?.let { normalizeMediaContentType(requestPath, sanitizeHeaderValue(it)) }
                val rawContentLength = resp.header("Content-Length")
                val rawContentRange = resp.header("Content-Range")
                if (!isPreview && !isM3u8 && (resp.code == 200 || resp.code == 206)) {
                    val totalLength = when (resp.code) {
                        206 -> rawContentRange?.substringAfter('/', "")?.trim()?.toLongOrNull() ?: 0L
                        else -> rawContentLength?.trim()?.toLongOrNull() ?: 0L
                    }
                    if (totalLength > 0L) {
                        preloadCache.updateMetadata(decoded, totalLength, normalizedCt ?: "video/mp4")
                    }
                }
                val statusText = statusReason(resp.code)
                val headerBuilder = StringBuilder()
                headerBuilder.append("HTTP/1.1 ${resp.code} $statusText\r\n")
                normalizedCt?.let { headerBuilder.append("Content-Type: $it\r\n") }
                rawContentLength?.let { headerBuilder.append("Content-Length: ${sanitizeHeaderValue(it)}\r\n") }
                rawContentRange?.let { headerBuilder.append("Content-Range: ${sanitizeHeaderValue(it)}\r\n") }
                resp.header("Accept-Ranges")?.let { headerBuilder.append("Accept-Ranges: ${sanitizeHeaderValue(it)}\r\n") }
                    ?: headerBuilder.append("Accept-Ranges: bytes\r\n")
                headerBuilder.append("Cache-Control: no-store\r\n")
                headerBuilder.append("Connection: close\r\n\r\n")
                headersSent = true
                output.write(headerBuilder.toString().toByteArray(Charsets.ISO_8859_1))
                output.flush()

                if (method == "HEAD") return
                val bodyStream = resp.body?.byteStream() ?: return
                val buffer = ByteArray(32 * 1024)
                while (true) {
                    val read = bodyStream.read(buffer)
                    if (read <= 0) break
                    output.write(buffer, 0, read)
                }
                output.flush()
            }
        } catch (_: AuthRequiredMediaException) {
            if (!headersSent) {
                try {
                    sendJson(output, 401, JSONObject().put("authRequired", true))
                } catch (_: Exception) {
                }
            }
        } catch (e: Exception) {
            if (!headersSent) {
                try {
                    sendJson(output, 502, JSONObject().put("error", e.message ?: "媒体流连接失败"))
                } catch (_: Exception) {
                }
            }
        }
    }

    private fun sanitizeHeaderValue(value: String): String =
        value.replace("\r", "").replace("\n", "")

    private fun normalizeMediaContentType(requestPath: String, raw: String): String {
        val lower = raw.trim().lowercase()
        if (lower.startsWith("application/octet-stream")) {
            if (requestPath == "/media.m3u8") return "application/vnd.apple.mpegurl"
            if (requestPath == "/media.mp4") return "video/mp4"
        }
        return raw
    }

    private fun executeMediaRequest(initial: Request): okhttp3.Response {
        var request = initial
        repeat(5) {
            val response = mediaClient.newCall(request).execute()
            if (response.code !in 300..399) return response
            val location = response.header("Location")
            val next = location?.let { request.url.resolve(it) }
            response.close()
            if (next != null && StorageManager.isAuthRedirectUrl(next)) {
                throw AuthRequiredMediaException()
            }
            if (next == null || !StorageManager.isAllowedNuaaUrl(next)) {
                throw IllegalStateException("媒体重定向地址不受支持")
            }
            val nextBuilder = Request.Builder().url(next).header("Referer", "https://ft.nuaa.edu.cn/")
            request.header("Range")?.let { nextBuilder.header("Range", it) }
            cookieStore.headerFor(next)?.let { nextBuilder.header("Cookie", it) }
            request = nextBuilder.method(request.method, request.body).build()
        }
        throw IllegalStateException("媒体重定向次数过多")
    }

    // MARK: - Local Persistence APIs

    private fun handleLocalApi(output: OutputStream, req: HttpRequest, path: String, query: String) {
        val method = req.method.uppercase()
        val expAccount = req.headers["x-feitian-account"]
        val expSession = req.headers["x-feitian-session"]

        when {
            path == "/local/diagnostics/log" && method == "POST" -> {
                val payload = parseJson(req.body) ?: JSONObject()
                sendStorageResult(output, storageManager.appendDiagnostic(payload))
            }
            path == "/local/diagnostics/export" && method == "POST" -> {
                val payload = parseJson(req.body) ?: JSONObject()
                sendStorageResult(output, storageManager.exportDiagnostics(payload))
            }
            path == "/local/diagnostics" && method == "DELETE" -> {
                sendStorageResult(output, storageManager.clearDiagnostics())
            }
            path == "/local/offline/cache-dir" && method == "GET" -> {
                sendStorageResult(output, storageManager.getOfflineCacheDirInfo(expAccount, expSession))
            }
            path == "/local/offline/cache-dir/pick" && method == "POST" -> {
                sendStorageResult(output, storageManager.pickOfflineCacheDir(expAccount, expSession))
            }
            path == "/local/offline/cache-dir/reset" && method == "POST" -> {
                sendStorageResult(output, storageManager.resetOfflineCacheDir(expAccount, expSession))
            }
            path == "/local/account" && method == "GET" -> {
                sendJson(output, 200, storageManager.getAccountState())
            }
            path == "/local/account" && method == "POST" -> {
                val obj = parseJson(req.body) ?: run {
                    sendJson(output, 400, JSONObject().put("error", "invalid json"))
                    return
                }
                val userId = if (obj.isNull("userId")) null else obj.optString("userId", "").takeIf { it.isNotEmpty() }
                val userName = if (obj.isNull("userName")) null else obj.optString("userName", "")
                val orgaName = if (obj.isNull("orgaName")) null else obj.optString("orgaName", "")
                val persist = if (obj.has("persistLastActive")) obj.optBoolean("persistLastActive") else (userId != null)
                val clearLast = obj.optBoolean("clearLastActive", false)
                val prevUser = storageManager.getAccountState().optString("activeUserId", "")
                val state = storageManager.setActiveAccount(userId, userName, orgaName, persist, clearLast)
                val nextUser = state.optString("activeUserId", "")
                if (prevUser != nextUser) {
                    preloadCache.clearAll()
                }
                sendJson(output, 200, state)
            }
            path == "/local/legacy-data/claim" && method == "POST" -> {
                sendStorageResult(output, storageManager.claimLegacyData(expAccount, expSession))
            }
            path == "/local/legacy-data/dismiss" && method == "POST" -> {
                sendStorageResult(output, storageManager.dismissLegacyData(expAccount, expSession))
            }
            path == "/local/user-data" && method == "GET" -> {
                sendStorageResult(output, storageManager.readUserData(expAccount, expSession))
            }
            path == "/local/user-data" && (method == "PUT" || method == "POST") -> {
                sendStorageResult(output, storageManager.writeUserData(req.body, expAccount, expSession))
            }
            path == "/local/prefs" && method == "GET" -> {
                val sharedOnly = queryParam(query, "sharedOnly") == "1"
                sendStorageResult(output, storageManager.readPrefs(sharedOnly, expAccount, expSession))
            }
            path == "/local/prefs" && (method == "PUT" || method == "POST") -> {
                sendStorageResult(output, storageManager.writePrefs(req.body, expAccount, expSession))
            }
            path == "/local/search-index" && method == "GET" -> {
                sendStorageResult(output, storageManager.readAllSearchIndices(expAccount, expSession))
            }
            path == "/local/search-index" && method == "DELETE" -> {
                sendStorageResult(output, storageManager.clearAllSearchIndices(expAccount, expSession))
            }
            path.startsWith("/local/search-index/") && (method == "PUT" || method == "POST") -> {
                val teclId = urlDecode(path.removePrefix("/local/search-index/"))
                sendStorageResult(output, storageManager.writeSearchIndex(teclId, req.body, expAccount, expSession))
            }
            path == "/local/notes" && method == "GET" -> {
                sendStorageResult(output, storageManager.listAllNotes(expAccount, expSession))
            }
            path.startsWith("/local/notes/") -> {
                val courId = urlDecode(path.removePrefix("/local/notes/"))
                when (method) {
                    "GET" -> sendStorageResult(output, storageManager.listNotes(courId, expAccount, expSession))
                    "POST" -> {
                        val payload = parseJson(req.body) ?: run {
                            sendJson(output, 400, JSONObject().put("error", "invalid json"))
                            return
                        }
                        sendStorageResult(output, storageManager.createNote(courId, payload, expAccount, expSession))
                    }
                    "PATCH", "PUT" -> {
                        val payload = parseJson(req.body) ?: run {
                            sendJson(output, 400, JSONObject().put("error", "invalid json"))
                            return
                        }
                        val noteId = payload.optString("id", "")
                        val text = payload.optString("text", "")
                        if (noteId.isEmpty()) {
                            sendJson(output, 400, JSONObject().put("error", "missing note id"))
                            return
                        }
                        sendStorageResult(output, storageManager.updateNote(courId, noteId, text, expAccount, expSession))
                    }
                    "DELETE" -> {
                        val noteId = queryParam(query, "id")?.let { urlDecode(it) }.orEmpty()
                        sendStorageResult(output, storageManager.deleteNote(courId, noteId, expAccount, expSession))
                    }
                    else -> sendJson(output, 405, JSONObject().put("error", "method not allowed"))
                }
            }
            path.startsWith("/local/note-image/") -> {
                val name = urlDecode(path.removePrefix("/local/note-image/"))
                val acct = expAccount?.takeIf { it.isNotEmpty() } ?: queryParam(query, "account")?.let { urlDecode(it) }
                val sess = expSession?.takeIf { it.isNotEmpty() } ?: queryParam(query, "session")?.let { urlDecode(it) }
                val resolved = storageManager.resolveNoteImage(name, acct, sess)
                if (resolved.error != null) {
                    sendStorageResult(output, resolved.error)
                    return
                }
                val file = resolved.file ?: run {
                    sendJson(output, 404, JSONObject().put("error", "not found"))
                    return
                }
                sendRaw(output, 200, "image/png", file.readBytes(), method == "HEAD")
            }
            path == "/local/offline" && method == "GET" -> {
                sendStorageResult(output, storageManager.listOfflineRecords(expAccount, expSession))
            }
            path == "/local/offline/download" && method == "POST" -> {
                val payload = parseJson(req.body) ?: run {
                    sendJson(output, 400, JSONObject().put("error", "invalid json"))
                    return
                }
                sendStorageResult(output, storageManager.startOfflineDownload(payload, expAccount, expSession))
            }
            path == "/local/offline/pause" && method == "POST" -> {
                val payload = parseJson(req.body) ?: run {
                    sendJson(output, 400, JSONObject().put("error", "invalid json"))
                    return
                }
                sendStorageResult(output, storageManager.pauseOffline(payload.optString("courId", ""), expAccount, expSession))
            }
            path == "/local/offline/resume" && method == "POST" -> {
                val payload = parseJson(req.body) ?: run {
                    sendJson(output, 400, JSONObject().put("error", "invalid json"))
                    return
                }
                val primaryUrl = payload.optString("primaryUrl", "").takeIf { it.isNotBlank() }
                val secondaryUrl = payload.optString("secondaryUrl", "").takeIf { it.isNotBlank() }
                val audioUrl = payload.optString("teacherAudioUrl", "").takeIf { it.isNotBlank() }
                sendStorageResult(
                    output,
                    storageManager.resumeOffline(
                        payload.optString("courId", ""),
                        expAccount,
                        expSession,
                        primaryUrl,
                        secondaryUrl,
                        audioUrl,
                    ),
                )
            }
            path == "/local/offline/retry" && method == "POST" -> {
                val payload = parseJson(req.body) ?: run {
                    sendJson(output, 400, JSONObject().put("error", "invalid json"))
                    return
                }
                val primaryUrl = payload.optString("primaryUrl", "").takeIf { it.isNotBlank() }
                val secondaryUrl = payload.optString("secondaryUrl", "").takeIf { it.isNotBlank() }
                val audioUrl = payload.optString("teacherAudioUrl", "").takeIf { it.isNotBlank() }
                sendStorageResult(
                    output,
                    storageManager.retryOffline(
                        payload.optString("courId", ""),
                        expAccount,
                        expSession,
                        primaryUrl,
                        secondaryUrl,
                        audioUrl,
                    ),
                )
            }
            path == "/local/media/preload" && method == "POST" -> {
                val payload = parseJson(req.body) ?: run {
                    sendJson(output, 400, JSONObject().put("error", "invalid json"))
                    return
                }
                val enabled = if (payload.has("enabled")) payload.optBoolean("enabled", true) else true
                val rawList = ArrayList<String>()
                val urlsArray = payload.optJSONArray("urls")
                if (urlsArray != null) {
                    for (i in 0 until urlsArray.length()) {
                        val item = urlsArray.optString(i, "").trim()
                        if (item.isNotEmpty()) rawList.add(item)
                    }
                }
                if (rawList.isEmpty()) {
                    val singleUrl = payload.optString("url", "").trim()
                    if (singleUrl.isNotEmpty()) rawList.add(singleUrl)
                }
                if (payload.optBoolean("clear", false)) {
                    preloadCache.clearAll()
                }
                val allowedUrls = rawList.filter { raw ->
                    val parsed = raw.toHttpUrlOrNull() ?: return@filter false
                    StorageManager.isAllowedNuaaUrl(parsed) &&
                        !StorageManager.isAuthRedirectUrl(parsed) &&
                        !parsed.encodedPath.lowercase().endsWith(".m3u8")
                }
                preloadCache.configure(allowedUrls, enabled)
                sendJson(
                    output,
                    200,
                    JSONObject()
                        .put("ok", true)
                        .put("count", allowedUrls.size)
                        .put("enabled", enabled),
                )
            }
            path == "/local/media/preload-status" && method == "GET" -> {
                val url = queryParam(query, "url")?.let { urlDecode(it) }?.takeIf { it.isNotBlank() }
                if (url != null) {
                    val parsed = url.toHttpUrlOrNull()
                    if (parsed == null || !StorageManager.isAllowedNuaaUrl(parsed)) {
                        sendJson(output, 400, JSONObject().put("error", "invalid url"))
                        return
                    }
                }
                sendJson(output, 200, preloadCache.status(url))
            }
            path == "/local/offline/open-folder" && method == "POST" -> {
                val payload = parseJson(req.body) ?: JSONObject()
                sendStorageResult(output, storageManager.openOfflineFolder(payload.optString("fileName", "").takeIf { it.isNotBlank() }, expAccount, expSession))
            }
            path.startsWith("/local/offline/") && method == "DELETE" -> {
                val courId = urlDecode(path.removePrefix("/local/offline/"))
                sendStorageResult(output, storageManager.deleteOfflineRecord(courId, expAccount, expSession))
            }
            path.startsWith("/local/offline-video/") -> {
                val name = urlDecode(path.removePrefix("/local/offline-video/"))
                val acct = expAccount?.takeIf { it.isNotEmpty() } ?: queryParam(query, "account")?.let { urlDecode(it) }
                val sess = expSession?.takeIf { it.isNotEmpty() } ?: queryParam(query, "session")?.let { urlDecode(it) }
                val resolved = storageManager.resolveOfflineVideo(name, acct, sess)
                if (resolved.error != null) {
                    sendStorageResult(output, resolved.error)
                    return
                }
                val file = resolved.file ?: run {
                    sendJson(output, 404, JSONObject().put("error", "video not found"))
                    return
                }
                serveLocalVideoWithRange(output, file, req.headers["range"], method == "HEAD")
            }
            path == "/local/export-text" && method == "POST" -> {
                val obj = parseJson(req.body) ?: run {
                    sendJson(output, 400, JSONObject().put("error", "invalid payload"))
                    return
                }
                val filename = obj.optString("filename", "export.txt")
                val content = obj.optString("content", "")
                val title = obj.optString("title", "导出文件")
                sendStorageResult(output, storageManager.exportText(filename, content, title))
            }
            path == "/local/export-markdown" && method == "POST" -> {
                val payload = parseJson(req.body) ?: JSONObject()
                sendStorageResult(output, storageManager.exportMarkdown(payload, expAccount, expSession))
            }
            path == "/local/export-pdf" && method == "POST" -> {
                val payload = parseJson(req.body) ?: JSONObject()
                sendStorageResult(output, storageManager.exportPdf(payload, expAccount, expSession))
            }
            path == "/local/export-html" && method == "POST" -> {
                val payload = parseJson(req.body) ?: JSONObject()
                sendStorageResult(output, storageManager.exportHtml(payload, expAccount, expSession))
            }
            path == "/local/export-text-batch" && method == "POST" -> {
                val payload = parseJson(req.body) ?: JSONObject()
                sendStorageResult(output, storageManager.exportTextBatch(payload, expAccount, expSession))
            }
            path == "/local/download-pdf" && method == "POST" -> {
                val payload = parseJson(req.body) ?: JSONObject()
                sendStorageResult(output, storageManager.downloadAndSavePdf(payload.optString("url", ""), payload.optString("filename", "courseware.pdf"), expAccount, expSession))
            }
            else -> sendJson(output, 404, JSONObject().put("error", "unknown local endpoint"))
        }
    }

    private fun serveLocalVideoWithRange(output: OutputStream, file: File, rangeHeader: String?, headOnly: Boolean) {
        val fileSize = file.length()
        if (fileSize <= 0L) {
            sendRaw(output, 200, "video/mp4", ByteArray(0), headOnly)
            return
        }
        val (start, end, status) = when (val parsed = parseByteRange(rangeHeader, fileSize)) {
            ByteRangeResult.Full -> Triple(0L, fileSize - 1L, 200)
            is ByteRangeResult.Partial -> Triple(parsed.start, parsed.end, 206)
            ByteRangeResult.Unsatisfiable -> {
                val headers = buildString {
                    append("HTTP/1.1 416 ${statusReason(416)}\r\n")
                    append("Content-Range: bytes */$fileSize\r\n")
                    append("Content-Length: 0\r\n")
                    append("Connection: close\r\n\r\n")
                }
                output.write(headers.toByteArray(Charsets.ISO_8859_1))
                output.flush()
                return
            }
        }

        val contentLength = (end - start + 1L).coerceAtLeast(0L)
        val headers = StringBuilder()
        headers.append("HTTP/1.1 $status ${statusReason(status)}\r\n")
        headers.append("Content-Type: video/mp4\r\n")
        headers.append("Accept-Ranges: bytes\r\n")
        headers.append("Content-Length: $contentLength\r\n")
        if (status == 206) {
            headers.append("Content-Range: bytes $start-$end/$fileSize\r\n")
        }
        headers.append("Connection: close\r\n\r\n")
        output.write(headers.toString().toByteArray(Charsets.ISO_8859_1))
        output.flush()
        if (headOnly || contentLength == 0L) return

        RandomAccessFile(file, "r").use { raf ->
            raf.seek(start)
            val buffer = ByteArray(32 * 1024)
            var remaining = contentLength
            while (remaining > 0L) {
                val toRead = minOf(remaining, buffer.size.toLong()).toInt()
                val read = raf.read(buffer, 0, toRead)
                if (read <= 0) break
                output.write(buffer, 0, read)
                remaining -= read
            }
            output.flush()
        }
    }

    // MARK: - Auth & HTTP Parsing Helpers

    private fun isAuthorized(headers: Map<String, String>, query: String, allowQueryToken: Boolean): Boolean {
        val origin = headers["origin"]?.trim()
        if (!origin.isNullOrEmpty()) {
            val expectedLoopback = "http://127.0.0.1:$port"
            val expectedLocalhost = "http://localhost:$port"
            if (!origin.equals(expectedLoopback, true) && !origin.equals(expectedLocalhost, true)) {
                return false
            }
        }
        headers["x-feitian-token"]?.let { if (tokenMatches(it)) return true }
        headers["authorization"]?.let { auth ->
            val trimmed = auth.trim()
            if (trimmed.length > 7 && trimmed.substring(0, 7).equals("bearer ", true)) {
                if (tokenMatches(trimmed.substring(7).trim())) return true
            }
        }
        if (allowQueryToken) {
            queryParam(query, "token")?.let {
                if (tokenMatches(urlDecode(it))) return true
            }
        }
        return false
    }

    private fun tokenMatches(candidate: String): Boolean {
        val expectedBytes = authToken.toByteArray(Charsets.UTF_8)
        val candidateBytes = candidate.toByteArray(Charsets.UTF_8)
        return expectedBytes.isNotEmpty() && MessageDigest.isEqual(expectedBytes, candidateBytes)
    }

    private fun sendUnauthorized(output: OutputStream) {
        sendJson(
            output,
            403,
            JSONObject().put("error", "未授权的本地请求").put("errorCode", "unauthorized_local"),
        )
    }

    private fun sendStorageResult(output: OutputStream, result: StorageApiResult) {
        sendJson(output, result.statusCode, result.toResponseJson())
    }

    private fun sendJson(output: OutputStream, status: Int, json: JSONObject) {
        sendRaw(output, status, "application/json; charset=utf-8", json.toString().toByteArray(Charsets.UTF_8), false)
    }

    /** Read an upstream API response without allowing an unbounded allocation. */
    private fun readLimitedBody(body: okhttp3.ResponseBody?, maxBytes: Int): ByteArray? {
        if (body == null) return ByteArray(0)
        if (body.contentLength() > maxBytes.toLong()) return null
        val out = ByteArrayOutputStream()
        body.byteStream().use { input ->
            val buffer = ByteArray(32 * 1024)
            while (true) {
                val read = input.read(buffer)
                if (read <= 0) break
                if (out.size() > maxBytes - read) return null
                out.write(buffer, 0, read)
            }
        }
        return out.toByteArray()
    }

    private fun sendRaw(
        output: OutputStream,
        status: Int,
        contentType: String,
        body: ByteArray,
        headOnly: Boolean,
        extraHeaders: Map<String, String> = emptyMap(),
    ) {
        val headers = StringBuilder()
        headers.append("HTTP/1.1 $status ${statusReason(status)}\r\n")
        headers.append("Content-Type: $contentType\r\n")
        headers.append("Content-Length: ${body.size}\r\n")
        for ((k, v) in extraHeaders) {
            headers.append("$k: $v\r\n")
        }
        headers.append("Connection: close\r\n\r\n")
        output.write(headers.toString().toByteArray(Charsets.ISO_8859_1))
        if (!headOnly && body.isNotEmpty()) {
            output.write(body)
        }
        output.flush()
    }

    private data class HttpRequest(
        val method: String,
        val target: String,
        val headers: Map<String, String>,
        val body: ByteArray,
    )

    private sealed class ReadResult {
        data class Ok(val req: HttpRequest) : ReadResult()
        data object PayloadTooLarge : ReadResult()
        data object Failed : ReadResult()
    }

    private fun readHttpRequest(input: InputStream): ReadResult {
        val headerBytes = ByteArrayOutputStream()
        var matched = 0
        while (true) {
            val b = input.read()
            if (b < 0) return ReadResult.Failed
            headerBytes.write(b)
            if (headerBytes.size() > MAX_HEADER_BYTES) return ReadResult.Failed
            matched = when {
                (matched == 0 || matched == 2) && b == '\r'.code -> matched + 1
                (matched == 1 || matched == 3) && b == '\n'.code -> matched + 1
                b == '\r'.code -> 1
                else -> 0
            }
            if (matched == 4) break
        }

        val headerStr = headerBytes.toString(Charsets.ISO_8859_1.name())
        val lines = headerStr.split("\r\n").filter { it.isNotEmpty() }
        if (lines.isEmpty()) return ReadResult.Failed
        val requestParts = lines[0].split(' ', limit = 3)
        if (requestParts.size < 2) return ReadResult.Failed
        val method = requestParts[0].trim()
        val target = requestParts[1].trim()

        val headers = HashMap<String, String>()
        for (i in 1 until lines.size) {
            val idx = lines[i].indexOf(':')
            if (idx > 0) {
                headers[lines[i].substring(0, idx).trim().lowercase()] = lines[i].substring(idx + 1).trim()
            }
        }

        val transferEncoding = headers["transfer-encoding"]?.lowercase().orEmpty()
        val body = if (transferEncoding.contains("chunked")) {
            readChunkedBody(input) ?: return ReadResult.PayloadTooLarge
        } else {
            val contentLength = headers["content-length"]?.toIntOrNull() ?: 0
            if (contentLength < 0) return ReadResult.Failed
            if (contentLength > MAX_BODY_BYTES) return ReadResult.PayloadTooLarge
            readFixedBody(input, contentLength) ?: return ReadResult.Failed
        }
        return ReadResult.Ok(HttpRequest(method, target, headers, body))
    }

    private fun readFixedBody(input: InputStream, length: Int): ByteArray? {
        if (length == 0) return ByteArray(0)
        val out = ByteArray(length)
        var offset = 0
        while (offset < length) {
            val n = input.read(out, offset, length - offset)
            if (n < 0) return null
            offset += n
        }
        return out
    }

    private fun readChunkedBody(input: InputStream): ByteArray? {
        val out = ByteArrayOutputStream()
        while (true) {
            val sizeLine = readAsciiLine(input) ?: return null
            val chunkSize = sizeLine.substringBefore(';').trim().toIntOrNull(16) ?: return null
            if (chunkSize == 0) {
                readAsciiLine(input) // consume trailing CRLF
                break
            }
            if (out.size() + chunkSize > MAX_BODY_BYTES) return null
            val chunk = readFixedBody(input, chunkSize) ?: return null
            out.write(chunk)
            readAsciiLine(input) // consume CRLF after chunk
        }
        return out.toByteArray()
    }

    private fun readAsciiLine(input: InputStream): String? {
        val buf = ByteArrayOutputStream()
        while (true) {
            val b = input.read()
            if (b < 0) return null
            if (b == '\n'.code) break
            if (b != '\r'.code) buf.write(b)
            if (buf.size() > 8192) return null
        }
        return buf.toString(Charsets.ISO_8859_1.name())
    }

    private fun queryParam(query: String, name: String): String? {
        if (query.isEmpty()) return null
        for (pair in query.split('&')) {
            val idx = pair.indexOf('=')
            val k = if (idx >= 0) pair.substring(0, idx) else pair
            if (k == name) {
                return if (idx >= 0) pair.substring(idx + 1) else ""
            }
        }
        return null
    }

    private fun urlDecode(value: String): String = try {
        URLDecoder.decode(value, "UTF-8")
    } catch (_: Exception) {
        value
    }

    private fun parseJson(bytes: ByteArray): JSONObject? = try {
        if (bytes.isEmpty()) JSONObject() else JSONObject(String(bytes, Charsets.UTF_8))
    } catch (_: Exception) {
        null
    }

    private fun guessMimeType(path: String): String = when (path.substringAfterLast('.', "").lowercase()) {
        "html", "htm" -> "text/html; charset=utf-8"
        "js", "mjs" -> "application/javascript; charset=utf-8"
        "css" -> "text/css; charset=utf-8"
        "json" -> "application/json; charset=utf-8"
        "svg" -> "image/svg+xml"
        "png" -> "image/png"
        "jpg", "jpeg" -> "image/jpeg"
        "webp" -> "image/webp"
        "ico" -> "image/x-icon"
        "woff" -> "font/woff"
        "woff2" -> "font/woff2"
        "ttf" -> "font/ttf"
        "wasm" -> "application/wasm"
        else -> "application/octet-stream"
    }

    private fun statusReason(code: Int): String = when (code) {
        200 -> "OK"
        201 -> "Created"
        204 -> "No Content"
        206 -> "Partial Content"
        301 -> "Moved Permanently"
        302 -> "Found"
        304 -> "Not Modified"
        400 -> "Bad Request"
        401 -> "Unauthorized"
        403 -> "Forbidden"
        404 -> "Not Found"
        405 -> "Method Not Allowed"
        409 -> "Conflict"
        413 -> "Payload Too Large"
        416 -> "Range Not Satisfiable"
        500 -> "Internal Server Error"
        501 -> "Not Implemented"
        502 -> "Bad Gateway"
        else -> "Status"
    }

    internal sealed class ByteRangeResult {
        data object Full : ByteRangeResult()
        data class Partial(val start: Long, val end: Long) : ByteRangeResult()
        data object Unsatisfiable : ByteRangeResult()
    }

    companion object {
        private const val MAX_HEADER_BYTES = 64 * 1024
        private const val MAX_BODY_BYTES = 32 * 1024 * 1024
        private const val MAX_API_RESPONSE_BYTES = 32 * 1024 * 1024
        private const val MAX_CONNECTION_THREADS = 24

        internal fun parseByteRange(rangeHeader: String?, fileSize: Long): ByteRangeResult {
            if (fileSize <= 0L) return ByteRangeResult.Full
            if (rangeHeader.isNullOrBlank()) return ByteRangeResult.Full
            val trimmed = rangeHeader.trim()
            if (!trimmed.startsWith("bytes=", ignoreCase = true)) return ByteRangeResult.Full
            val spec = trimmed.substring(6).substringBefore(',').trim()
            val dashIdx = spec.indexOf('-')
            if (dashIdx < 0) return ByteRangeResult.Full
            val startRaw = spec.substring(0, dashIdx).trim()
            val endRaw = spec.substring(dashIdx + 1).trim()
            if (startRaw.isEmpty() && endRaw.isEmpty()) return ByteRangeResult.Full

            if (startRaw.isEmpty()) {
                val suffixLength = endRaw.toLongOrNull() ?: return ByteRangeResult.Full
                if (suffixLength <= 0L) return ByteRangeResult.Unsatisfiable
                val start = (fileSize - suffixLength).coerceAtLeast(0L)
                return ByteRangeResult.Partial(start, fileSize - 1L)
            }

            val start = startRaw.toLongOrNull() ?: return ByteRangeResult.Full
            if (start < 0L || start >= fileSize) return ByteRangeResult.Unsatisfiable
            if (endRaw.isEmpty()) {
                return ByteRangeResult.Partial(start, fileSize - 1L)
            }

            val end = endRaw.toLongOrNull() ?: return ByteRangeResult.Full
            if (end < start) return ByteRangeResult.Unsatisfiable
            return ByteRangeResult.Partial(start, end.coerceAtMost(fileSize - 1L))
        }
    }
}

/**
 * Multi-stream disk-backed HTTP Range read-ahead cache matching 1.3dev desktop behavior.
 * Supports open-ended Range requests (bytes=X-) capped to MAX_SERVE_SPAN_BYTES per response,
 * LRU eviction across all streams, and cross-account clearing.
 */
internal class MediaPreloadCache(
    private val cacheDir: File,
    private val client: OkHttpClient,
    private val cookieStore: CookieStore,
) {
    private data class ChunkEntry(
        val key: String,
        val chunkIndex: Long,
        val size: Long,
        var lastAccessNanos: Long,
        val file: File,
    )

    private data class StreamMeta(
        var url: String,
        val key: String,
        var totalLength: Long = 0L,
        var contentType: String = "video/mp4",
        var anchorOffset: Long = 0L,
        val chunks: MutableMap<Long, ChunkEntry> = LinkedHashMap(),
    )

    private data class PrefetchTarget(
        val key: String,
        val url: String,
        val chunkIndex: Long,
    )

    private data class Slice(
        val file: File,
        val offsetInChunk: Long,
        val length: Long,
    )

    private val lock = Any()
    private val executor = Executors.newFixedThreadPool(2) { r ->
        Thread(r, "butian-preload").apply { isDaemon = true }
    }
    private val streams = LinkedHashMap<String, StreamMeta>()
    private val activeKeys = ArrayList<String>()
    private val inFlight = HashSet<String>()
    private val activeCalls = HashMap<String, okhttp3.Call>()
    private var enabled = false
    private var totalCachedBytes = 0L
    private var generation = 0L
    private var shutdownFlag = false

    fun configure(urls: List<String>, isEnabled: Boolean) {
        val callsToCancel = ArrayList<okhttp3.Call>()
        val gen: Long
        val shouldPrefetch: Boolean
        synchronized(lock) {
            if (shutdownFlag) return
            enabled = isEnabled
            val nextKeys = ArrayList<String>()
            for (raw in urls) {
                val cleaned = raw.trim()
                if (!isPrefetchableUrl(cleaned)) continue
                val key = keyForUrl(cleaned)
                if (!nextKeys.contains(key)) {
                    nextKeys.add(key)
                }
                val existing = streams[key]
                if (existing == null) {
                    streams[key] = StreamMeta(url = cleaned, key = key)
                } else {
                    existing.url = cleaned
                }
            }
            activeKeys.clear()
            if (isEnabled) {
                activeKeys.addAll(nextKeys)
            }
            val iter = activeCalls.entries.iterator()
            while (iter.hasNext()) {
                val entry = iter.next()
                val entryKey = entry.key.substringBefore('_')
                if (!activeKeys.contains(entryKey)) {
                    callsToCancel.add(entry.value)
                    iter.remove()
                }
            }
            gen = generation
            shouldPrefetch = enabled && activeKeys.isNotEmpty()
        }
        callsToCancel.forEach { it.cancel() }
        if (shouldPrefetch) {
            scheduleNextPrefetch(gen)
        }
    }

    fun updateMetadata(url: String, totalLength: Long, contentType: String) {
        if (totalLength <= 0L) return
        val cleaned = url.trim()
        if (!isPrefetchableUrl(cleaned)) return
        val key = keyForUrl(cleaned)
        val gen: Long
        val shouldWake: Boolean
        synchronized(lock) {
            if (shutdownFlag) return
            val meta = streams.getOrPut(key) { StreamMeta(url = cleaned, key = key) }
            meta.url = cleaned
            meta.totalLength = totalLength
            if (contentType.isNotBlank()) {
                meta.contentType = contentType
            }
            gen = generation
            shouldWake = enabled && activeKeys.contains(key)
        }
        if (shouldWake) {
            scheduleNextPrefetch(gen)
        }
    }

    fun notePlaybackOffset(url: String, byteOffset: Long) {
        if (byteOffset < 0L) return
        val cleaned = url.trim()
        if (cleaned.isEmpty()) return
        val key = keyForUrl(cleaned)
        val gen: Long
        val shouldWake: Boolean
        synchronized(lock) {
            if (shutdownFlag) return
            val meta = streams[key] ?: StreamMeta(url = cleaned, key = key).also {
                if (!isPrefetchableUrl(cleaned)) return
                streams[key] = it
            }
            meta.anchorOffset = byteOffset
            gen = generation
            shouldWake = enabled && activeKeys.contains(key)
        }
        if (shouldWake) {
            scheduleNextPrefetch(gen)
        }
    }

    fun serveCachedRange(output: OutputStream, url: String, rangeHeader: String?, headOnly: Boolean): Boolean {
        val parsedRange = parseOpenByteRange(rangeHeader) ?: return false
        val start = parsedRange.first
        val requestedEnd = parsedRange.second
        val key = keyForUrl(url.trim())
        val now = System.nanoTime()

        val slices = ArrayList<Slice>()
        val totalLength: Long
        val contentType: String
        val serveLen: Long
        val gen: Long
        var missedFirst = false

        synchronized(lock) {
            if (shutdownFlag || !enabled || !activeKeys.contains(key)) return false
            val meta = streams[key] ?: return false
            if (meta.totalLength <= 0L || start >= meta.totalLength) return false
            totalLength = meta.totalLength
            contentType = meta.contentType.ifBlank { "video/mp4" }
            val maxEnd = minOf(
                totalLength - 1L,
                requestedEnd ?: (start + MAX_SERVE_SPAN_BYTES - 1L),
                start + MAX_SERVE_SPAN_BYTES - 1L,
            )
            if (maxEnd < start) return false
            var cursor = start
            while (cursor <= maxEnd) {
                val idx = cursor / CHUNK_SIZE
                val entry = meta.chunks[idx] ?: break
                if (!entry.file.isFile) {
                    meta.chunks.remove(idx)
                    totalCachedBytes = (totalCachedBytes - entry.size).coerceAtLeast(0L)
                    break
                }
                val chunkStart = idx * CHUNK_SIZE
                val chunkEnd = chunkStart + entry.size - 1L
                if (cursor < chunkStart || cursor > chunkEnd) break
                val localOffset = cursor - chunkStart
                val takeEnd = minOf(maxEnd, chunkEnd)
                val takeLen = takeEnd - cursor + 1L
                entry.lastAccessNanos = now
                slices.add(Slice(entry.file, localOffset, takeLen))
                cursor = takeEnd + 1L
            }
            if (slices.isEmpty()) {
                meta.anchorOffset = start
                missedFirst = true
                serveLen = 0L
            } else {
                serveLen = slices.sumOf { it.length }
                meta.anchorOffset = start + serveLen
            }
            gen = generation
        }

        if (missedFirst) {
            scheduleNextPrefetch(gen)
            return false
        }

        val serveEnd = start + serveLen - 1L
        val headers = buildString {
            append("HTTP/1.1 206 Partial Content\r\n")
            append("Content-Type: $contentType\r\n")
            append("Accept-Ranges: bytes\r\n")
            append("Content-Length: $serveLen\r\n")
            append("Content-Range: bytes $start-$serveEnd/$totalLength\r\n")
            append("Cache-Control: no-store\r\n")
            append("Connection: close\r\n\r\n")
        }
        output.write(headers.toByteArray(Charsets.ISO_8859_1))
        output.flush()
        if (!headOnly && serveLen > 0L) {
            val buf = ByteArray(32 * 1024)
            for (slice in slices) {
                var remaining = slice.length
                RandomAccessFile(slice.file, "r").use { raf ->
                    if (slice.offsetInChunk >= raf.length()) return@use
                    raf.seek(slice.offsetInChunk)
                    while (remaining > 0L) {
                        val toRead = minOf(remaining, buf.size.toLong()).toInt()
                        val n = raf.read(buf, 0, toRead)
                        if (n <= 0) break
                        output.write(buf, 0, n)
                        remaining -= n
                    }
                }
            }
            output.flush()
        }
        scheduleNextPrefetch(gen)
        return true
    }

    fun status(url: String?): JSONObject = synchronized(lock) {
        val targetKey = if (!url.isNullOrBlank()) keyForUrl(url.trim()) else activeKeys.firstOrNull()
        val meta = targetKey?.let { streams[it] }
        if (meta == null) {
            return JSONObject()
                .put("totalBytes", 0L)
                .put("contiguousEndBytes", 0L)
                .put("cachedBytes", 0L)
                .put("active", false)
                .put("enabled", enabled)
                .put("cachedChunks", 0)
        }
        val cachedBytes = meta.chunks.values.sumOf { if (it.file.isFile) it.size else 0L }
        var contiguousEnd = meta.anchorOffset
        if (meta.totalLength > 0L) {
            var idx = (meta.anchorOffset / CHUNK_SIZE).coerceAtLeast(0L)
            while (true) {
                val entry = meta.chunks[idx] ?: break
                if (!entry.file.isFile) break
                val chunkEnd = idx * CHUNK_SIZE + entry.size
                if (chunkEnd > contiguousEnd) contiguousEnd = chunkEnd
                if (chunkEnd >= meta.totalLength) {
                    contiguousEnd = meta.totalLength
                    break
                }
                idx += 1L
            }
            contiguousEnd = contiguousEnd.coerceAtMost(meta.totalLength)
        } else {
            contiguousEnd = 0L
        }
        JSONObject()
            .put("totalBytes", meta.totalLength)
            .put("contiguousEndBytes", contiguousEnd)
            .put("cachedBytes", cachedBytes)
            .put("active", enabled && activeKeys.contains(meta.key))
            .put("enabled", enabled)
            .put("cachedChunks", meta.chunks.size)
    }

    /** Test helper to deterministically insert a cached chunk without network calls. */
    internal fun putChunkForTest(url: String, chunkIndex: Long, data: ByteArray, totalLength: Long, contentType: String = "video/mp4") {
        val key = keyForUrl(url.trim())
        cacheDir.mkdirs()
        val file = File(cacheDir, "${key}_${chunkIndex}.chunk")
        file.writeBytes(data)
        synchronized(lock) {
            val meta = streams.getOrPut(key) { StreamMeta(url = url.trim(), key = key) }
            meta.totalLength = totalLength
            meta.contentType = contentType
            val old = meta.chunks.put(chunkIndex, ChunkEntry(key, chunkIndex, data.size.toLong(), System.nanoTime(), file))
            if (old != null) totalCachedBytes = (totalCachedBytes - old.size).coerceAtLeast(0L)
            totalCachedBytes += data.size.toLong()
        }
    }

    fun clearAll() {
        val callsToCancel: List<okhttp3.Call>
        val filesToDelete = ArrayList<File>()
        synchronized(lock) {
            generation += 1L
            enabled = false
            activeKeys.clear()
            callsToCancel = activeCalls.values.toList()
            activeCalls.clear()
            inFlight.clear()
            streams.values.forEach { meta ->
                meta.chunks.values.forEach { filesToDelete.add(it.file) }
            }
            streams.clear()
            totalCachedBytes = 0L
        }
        callsToCancel.forEach { it.cancel() }
        filesToDelete.forEach { it.delete() }
        cacheDir.listFiles()?.forEach { file ->
            if (file.name.endsWith(".chunk") || file.name.endsWith(".tmp")) {
                file.delete()
            }
        }
    }

    fun shutdown() {
        synchronized(lock) {
            shutdownFlag = true
        }
        clearAll()
        executor.shutdownNow()
    }

    private fun isPrefetchableUrl(url: String?): Boolean {
        if (url.isNullOrBlank()) return false
        val parsed = url.toHttpUrlOrNull() ?: return false
        if (parsed.encodedPath.lowercase().endsWith(".m3u8")) return false
        return StorageManager.isAllowedNuaaUrl(parsed) && !StorageManager.isAuthRedirectUrl(parsed)
    }

    private fun keyForUrl(url: String): String {
        val digest = MessageDigest.getInstance("SHA-256").digest(url.toByteArray(Charsets.UTF_8))
        return digest.take(16).joinToString("") { "%02x".format(it) }
    }

    private fun scheduleNextPrefetch(gen: Long) {
        val targets = ArrayList<PrefetchTarget>()
        synchronized(lock) {
            if (shutdownFlag || !enabled || gen != generation) return
            for (key in activeKeys) {
                if (targets.size >= MAX_PREFETCH_BATCH) break
                val meta = streams[key] ?: continue
                if (!isPrefetchableUrl(meta.url)) continue
                val startChunk = (meta.anchorOffset / CHUNK_SIZE).coerceAtLeast(0L)
                val maxEndByte = if (meta.totalLength > 0L) {
                    minOf(meta.totalLength - 1L, meta.anchorOffset + READ_AHEAD_BYTES - 1L)
                } else {
                    startChunk * CHUNK_SIZE
                }
                val lastChunk = maxOf(startChunk, maxEndByte / CHUNK_SIZE)
                var idx = startChunk
                while (idx <= lastChunk && targets.size < MAX_PREFETCH_BATCH) {
                    val chunkId = "${key}_$idx"
                    if (!meta.chunks.containsKey(idx) && !inFlight.contains(chunkId)) {
                        inFlight.add(chunkId)
                        targets.add(PrefetchTarget(key, meta.url, idx))
                    }
                    idx += 1L
                }
            }
        }
        for (target in targets) {
            val chunkId = "${target.key}_${target.chunkIndex}"
            try {
                executor.execute { fetchChunk(gen, target) }
            } catch (_: Exception) {
                synchronized(lock) { inFlight.remove(chunkId) }
            }
        }
    }

    private fun fetchChunk(gen: Long, target: PrefetchTarget) {
        val chunkId = "${target.key}_${target.chunkIndex}"
        val start = target.chunkIndex * CHUNK_SIZE
        val end = start + CHUNK_SIZE - 1L
        val parsedUrl = target.url.toHttpUrlOrNull() ?: run {
            synchronized(lock) { inFlight.remove(chunkId) }
            return
        }
        cacheDir.mkdirs()
        val tmpFile = File(cacheDir, "c_${gen}_${chunkId}.tmp")
        val finalFile = File(cacheDir, "${target.key}_${target.chunkIndex}.chunk")
        var call: okhttp3.Call? = null
        var succeeded = false
        try {
            var currentUrl = parsedUrl
            var response: okhttp3.Response? = null
            for (hop in 0 until 5) {
                if (!StorageManager.isAllowedNuaaUrl(currentUrl) || StorageManager.isAuthRedirectUrl(currentUrl)) {
                    return
                }
                val rb = Request.Builder()
                    .url(currentUrl)
                    .header("Referer", "https://ft.nuaa.edu.cn/")
                    .header("Range", "bytes=$start-$end")
                cookieStore.headerFor(currentUrl)?.let { rb.header("Cookie", it) }
                val c = client.newCall(rb.build())
                synchronized(lock) {
                    if (shutdownFlag || !enabled || gen != generation || !activeKeys.contains(target.key)) return
                    activeCalls[chunkId] = c
                }
                call = c
                val resp = c.execute()
                if (resp.code in 300..399) {
                    val loc = resp.header("Location")
                    val next = loc?.let { currentUrl.resolve(it) }
                    resp.close()
                    synchronized(lock) { activeCalls.remove(chunkId) }
                    if (next == null || !StorageManager.isAllowedNuaaUrl(next) || StorageManager.isAuthRedirectUrl(next)) {
                        return
                    }
                    currentUrl = next
                    continue
                }
                response = resp
                break
            }
            val resp = response ?: return
            resp.use { r ->
                if (r.code != 206 && !(r.code == 200 && start == 0L)) return
                val ct = r.header("Content-Type")?.trim()?.lowercase().orEmpty()
                if (ct.startsWith("text/html") || ct.startsWith("application/json") || ct.contains("mpegurl")) {
                    return
                }
                val normalizedCt = if (ct.isEmpty() || ct.startsWith("application/octet-stream")) "video/mp4" else ct
                val cr = r.header("Content-Range")?.trim().orEmpty()
                var detectedTotal = 0L
                if (r.code == 206) {
                    if (!cr.startsWith("bytes $start-", ignoreCase = true)) return
                    val slashIdx = cr.indexOf('/')
                    if (slashIdx > 0) {
                        cr.substring(slashIdx + 1).trim().toLongOrNull()?.let { detectedTotal = it }
                    }
                } else {
                    r.body?.contentLength()?.let { if (it > 0L) detectedTotal = it }
                }
                val bodyStream = r.body?.byteStream() ?: return
                var written = 0L
                tmpFile.outputStream().use { out ->
                    val buf = ByteArray(32 * 1024)
                    while (true) {
                        val n = bodyStream.read(buf)
                        if (n <= 0) break
                        if (written + n > CHUNK_SIZE) return
                        out.write(buf, 0, n)
                        written += n
                    }
                }
                if (written <= 0L) return
                if (!tmpFile.renameTo(finalFile)) {
                    tmpFile.copyTo(finalFile, overwrite = true)
                    tmpFile.delete()
                }
                synchronized(lock) {
                    if (shutdownFlag || !enabled || gen != generation || !activeKeys.contains(target.key)) {
                        finalFile.delete()
                        return
                    }
                    val meta = streams.getOrPut(target.key) { StreamMeta(url = target.url, key = target.key) }
                    if (detectedTotal > 0L) meta.totalLength = detectedTotal
                    meta.contentType = normalizedCt
                    val old = meta.chunks.put(
                        target.chunkIndex,
                        ChunkEntry(target.key, target.chunkIndex, written, System.nanoTime(), finalFile),
                    )
                    if (old != null) {
                        totalCachedBytes = (totalCachedBytes - old.size).coerceAtLeast(0L)
                        if (old.file != finalFile) old.file.delete()
                    }
                    totalCachedBytes += written
                    evictIfNeededLocked(target.key, target.chunkIndex)
                }
                succeeded = true
            }
        } catch (_: Exception) {
            tmpFile.delete()
            finalFile.delete()
        } finally {
            tmpFile.delete()
            synchronized(lock) {
                call?.let { if (activeCalls[chunkId] === it) activeCalls.remove(chunkId) }
                inFlight.remove(chunkId)
            }
        }
        if (succeeded) {
            scheduleNextPrefetch(gen)
        }
    }

    private fun evictIfNeededLocked(protectKey: String, protectIndex: Long) {
        if (totalCachedBytes <= MAX_CACHE_BYTES) return
        val all = ArrayList<ChunkEntry>()
        for (meta in streams.values) {
            for (entry in meta.chunks.values) {
                if (entry.key == protectKey && entry.chunkIndex == protectIndex) continue
                all.add(entry)
            }
        }
        all.sortBy { it.lastAccessNanos }
        for (entry in all) {
            if (totalCachedBytes <= MAX_CACHE_BYTES) break
            entry.file.delete()
            streams[entry.key]?.chunks?.remove(entry.chunkIndex)
            totalCachedBytes = (totalCachedBytes - entry.size).coerceAtLeast(0L)
        }
    }

    companion object {
        private const val CHUNK_SIZE = 2L * 1024L * 1024L
        private const val READ_AHEAD_BYTES = 16L * 1024L * 1024L
        private const val MAX_CACHE_BYTES = 48L * 1024L * 1024L
        private const val MAX_SERVE_SPAN_BYTES = 4L * 1024L * 1024L
        private const val MAX_PREFETCH_BATCH = 2

        /** Parses a single non-suffix Range header: bytes=start- or bytes=start-end. */
        internal fun parseOpenByteRange(header: String?): Pair<Long, Long?>? {
            val raw = header?.trim() ?: return null
            if (!raw.startsWith("bytes=", ignoreCase = true)) return null
            val spec = raw.substring(6).trim()
            if (spec.contains(',')) return null
            val dashIdx = spec.indexOf('-')
            if (dashIdx <= 0) return null
            val startRaw = spec.substring(0, dashIdx).trim()
            val endRaw = spec.substring(dashIdx + 1).trim()
            val start = startRaw.toLongOrNull() ?: return null
            if (start < 0L) return null
            if (endRaw.isEmpty()) return start to null
            val end = endRaw.toLongOrNull() ?: return null
            if (end < start) return null
            return start to end
        }
    }
}
