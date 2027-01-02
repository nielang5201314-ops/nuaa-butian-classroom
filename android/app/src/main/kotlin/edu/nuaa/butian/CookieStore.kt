package edu.nuaa.butian

import okhttp3.Cookie
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.util.UUID

/**
 * Thread-safe persistent cookie jar restricted strictly to *.nuaa.edu.cn.
 * Mirrors macos/Sources/StorageManager.swift CookieStore.
 */
class CookieStore(baseDir: File) {
    data class StoredCookie(
        val name: String,
        val value: String,
        val domain: String,
        val path: String = "/",
        val expiresAtMs: Long = Long.MAX_VALUE,
        val secure: Boolean = false,
        val httpOnly: Boolean = false,
    ) {
        val key: String get() = "$domain|$path|$name"
    }

    private val lock = Any()
    private val persistFile = File(baseDir, "session_cookies.json")
    private val cookies = LinkedHashMap<String, StoredCookie>()

    init {
        baseDir.mkdirs()
        loadFromDisk()
    }

    fun updateFromCookieHeader(domain: String, rawCookieHeader: String?, cookiePath: String = "/") {
        if (rawCookieHeader.isNullOrBlank()) return
        val normalizedDomain = domain.trim().lowercase()
        if (!isAllowedDomain(normalizedDomain)) return
        val normalizedPath = cookiePath.trim().let { if (it.startsWith("/")) it else "/$it" }
        val now = System.currentTimeMillis()
        val parsed = rawCookieHeader.split(';')
            .mapNotNull { part ->
                val idx = part.indexOf('=')
                if (idx <= 0) return@mapNotNull null
                val name = part.substring(0, idx).trim()
                val value = part.substring(idx + 1).trim()
                if (name.isEmpty()) return@mapNotNull null
                StoredCookie(
                    name = name,
                    value = value,
                    domain = normalizedDomain,
                    path = normalizedPath,
                    expiresAtMs = now + 30L * 24L * 3600L * 1000L,
                )
            }
        if (parsed.isEmpty()) return
        synchronized(lock) {
            for (c in parsed) {
                // CookieManager returns a header without path attributes. Treat
                // this snapshot as authoritative for each name on the domain so
                // a stale value from a previous path cannot be sent alongside it.
                cookies.entries.removeIf { (_, existing) ->
                    existing.domain == c.domain && existing.name == c.name
                }
                cookies[c.key] = c
            }
            // Persist while holding the same lock as the in-memory update.
            // Otherwise concurrent responses can write snapshots out of order.
            saveToDisk(cookies.values.toList())
        }
    }

    fun updateFromSetCookieHeaders(url: HttpUrl, setCookieHeaders: List<String>) {
        if (setCookieHeaders.isEmpty()) return
        synchronized(lock) {
            val now = System.currentTimeMillis()
            var changed = false
            for (header in setCookieHeaders) {
                val parsed = Cookie.parse(url, header) ?: continue
                if (!isAllowedDomain(parsed.domain)) continue
                val key = "${parsed.domain.lowercase()}|${parsed.path}|${parsed.name}"
                if (parsed.expiresAt <= now) {
                    cookies.remove(key)
                } else {
                    cookies[key] = StoredCookie(
                        name = parsed.name,
                        value = parsed.value,
                        domain = parsed.domain.lowercase(),
                        path = parsed.path,
                        expiresAtMs = if (parsed.persistent) parsed.expiresAt else Long.MAX_VALUE,
                        secure = parsed.secure,
                        httpOnly = parsed.httpOnly,
                    )
                }
                changed = true
            }
            if (!changed) return
            saveToDisk(cookies.values.toList())
        }
    }

    fun headerFor(url: String): String? {
        val httpUrl = url.toHttpUrlOrNull() ?: return null
        return headerFor(httpUrl)
    }

    fun headerFor(url: HttpUrl): String? {
        val host = url.host.lowercase()
        val now = System.currentTimeMillis()
        val path = url.encodedPath.ifEmpty { "/" }
        val matching = synchronized(lock) {
            val expiredKeys = cookies.filterValues { it.expiresAtMs < now }.keys.toList()
            expiredKeys.forEach { cookies.remove(it) }
            cookies.values.filter { c ->
                val cleanDom = c.domain.removePrefix(".").lowercase()
                if (host != cleanDom && !host.endsWith(".$cleanDom")) return@filter false
                if (c.secure && url.scheme.lowercase() != "https") return@filter false
                if (!cookiePathMatches(path, c.path)) return@filter false
                true
            }
        }
        if (matching.isEmpty()) return null
        return matching.joinToString("; ") { "${it.name}=${it.value}" }
    }

    fun clearAll() {
        synchronized(lock) {
            cookies.clear()
            if (persistFile.exists()) {
                persistFile.delete()
            }
        }
    }

    /** Reload cookies written by the isolated login WebView instance. */
    fun reloadFromDisk() {
        loadFromDisk()
    }

    private fun isAllowedDomain(domain: String): Boolean {
        val d = domain.removePrefix(".").lowercase()
        return d == "nuaa.edu.cn" || d.endsWith(".nuaa.edu.cn")
    }

    /** RFC 6265 path matching. A cookie at /foo must not match /foobar. */
    private fun cookiePathMatches(requestPath: String, cookiePath: String): Boolean {
        val cookie = if (cookiePath.isBlank() || !cookiePath.startsWith('/')) "/" else cookiePath
        if (requestPath == cookie) return true
        if (!requestPath.startsWith(cookie)) return false
        return cookie.endsWith('/') || requestPath.getOrNull(cookie.length) == '/'
    }

    private fun saveToDisk(list: List<StoredCookie>) {
        val arr = JSONArray()
        for (c in list) {
            arr.put(
                JSONObject()
                    .put("name", c.name)
                    .put("value", c.value)
                    .put("domain", c.domain)
                    .put("path", c.path)
                    .put("expiresAtMs", c.expiresAtMs)
                    .put("secure", c.secure)
                    .put("httpOnly", c.httpOnly),
            )
        }
        writeAtomically(persistFile, arr.toString().toByteArray(Charsets.UTF_8))
    }

    private fun loadFromDisk() {
        synchronized(lock) {
            if (!persistFile.exists()) return
            try {
                val arr = JSONArray(persistFile.readText(Charsets.UTF_8))
                val loaded = LinkedHashMap<String, StoredCookie>()
                val now = System.currentTimeMillis()
                for (i in 0 until arr.length()) {
                    val obj = arr.optJSONObject(i) ?: continue
                    val domain = obj.optString("domain", "").lowercase()
                    val name = obj.optString("name", "")
                    if (name.isEmpty() || !isAllowedDomain(domain)) continue
                    val expires = obj.optLong("expiresAtMs", Long.MAX_VALUE)
                    if (expires < now) continue
                    val c = StoredCookie(
                        name = name,
                        value = obj.optString("value", ""),
                        domain = domain,
                        path = obj.optString("path", "/"),
                        expiresAtMs = expires,
                        secure = obj.optBoolean("secure", false),
                        httpOnly = obj.optBoolean("httpOnly", false),
                    )
                    loaded[c.key] = c
                }
                cookies.clear()
                cookies.putAll(loaded)
            } catch (_: Exception) {
                // Corrupt cookie file should not block startup
            }
        }
    }

    companion object {
        private val sharedInstances = HashMap<String, CookieStore>()

        fun shared(baseDir: File): CookieStore {
            val key = try {
                baseDir.canonicalPath
            } catch (_: Exception) {
                baseDir.absolutePath
            }
            synchronized(sharedInstances) {
                return sharedInstances.getOrPut(key) { CookieStore(baseDir) }
            }
        }

        /**
         * Compare a CookieManager snapshot for a subpath against the root "/" snapshot.
         * Returns only cookies absent from root or whose value differs under the subpath.
         */
        fun filterScopedCookieDelta(rootCookieHeader: String?, scopedCookieHeader: String?): String? {
            if (scopedCookieHeader.isNullOrBlank()) return null
            val rootMap = parseCookieHeaderPairs(rootCookieHeader).toMap()
            val delta = parseCookieHeaderPairs(scopedCookieHeader).filter { (name, value) ->
                !rootMap.containsKey(name) || rootMap[name] != value
            }
            if (delta.isEmpty()) return null
            return delta.joinToString("; ") { (name, value) -> "$name=$value" }
        }

        private fun parseCookieHeaderPairs(rawCookieHeader: String?): List<Pair<String, String>> {
            if (rawCookieHeader.isNullOrBlank()) return emptyList()
            return rawCookieHeader.split(';')
                .mapNotNull { part ->
                    val idx = part.indexOf('=')
                    if (idx <= 0) return@mapNotNull null
                    val name = part.substring(0, idx).trim()
                    val value = part.substring(idx + 1).trim()
                    if (name.isEmpty()) return@mapNotNull null
                    name to value
                }
        }

        fun writeAtomically(target: File, data: ByteArray): Boolean {
            return try {
                val parent = target.parentFile ?: return false
                parent.mkdirs()
                val tmp = File(parent, ".${target.name}.tmp.${UUID.randomUUID()}")
                tmp.writeBytes(data)
                if (target.exists()) {
                    if (!tmp.renameTo(target)) {
                        target.delete()
                        if (!tmp.renameTo(target)) {
                            tmp.copyTo(target, overwrite = true)
                            tmp.delete()
                        }
                    }
                } else {
                    if (!tmp.renameTo(target)) {
                        tmp.copyTo(target, overwrite = true)
                        tmp.delete()
                    }
                }
                true
            } catch (_: Exception) {
                false
            }
        }
    }
}
