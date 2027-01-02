package edu.nuaa.butian

import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import java.net.HttpURLConnection
import java.net.URL

class LocalServerTest {
    @get:Rule
    val tmp = TemporaryFolder()

    private lateinit var server: LocalServer
    private lateinit var rootDir: File
    private var port: Int = 0

    @Before
    fun setUp() {
        rootDir = tmp.newFolder("srv")
        val assets = mapOf(
            "index.html" to "<!doctype html><html><head><title>Test</title></head><body><div id=\"app\"></div></body></html>".toByteArray(),
            "app.js" to "console.log('ok');".toByteArray(),
        )
        server = LocalServer(
            assetProvider = AssetProvider { path -> assets[path] },
            cookieStore = CookieStore(rootDir),
            storageManager = StorageManager(rootDir),
            providedToken = "test-secret-token-123",
        )
        port = server.start()
    }

    @After
    fun tearDown() {
        server.stop()
    }

    @Test
    fun indexHtmlDoesNotExposeLocalAuthToken() {
        val conn = URL("http://127.0.0.1:$port/").openConnection() as HttpURLConnection
        assertEquals(200, conn.responseCode)
        val body = conn.inputStream.bufferedReader().readText()
        assertTrue(body.contains("<div id=\"app\"></div>"))
        assertTrue(!body.contains("test-secret-token-123"))
    }

    @Test
    fun localApiRejectsUnauthorizedWith403() {
        val conn = URL("http://127.0.0.1:$port/local/account").openConnection() as HttpURLConnection
        assertEquals(403, conn.responseCode)
    }

    @Test
    fun authorizedAccountAndPrefsRoundTrip() {
        // Bind account
        val postConn = URL("http://127.0.0.1:$port/local/account").openConnection() as HttpURLConnection
        postConn.requestMethod = "POST"
        postConn.doOutput = true
        postConn.setRequestProperty("X-Feitian-Token", "test-secret-token-123")
        postConn.setRequestProperty("Content-Type", "application/json")
        postConn.outputStream.use {
            it.write(JSONObject().put("userId", "s123").put("userName", "测试").toString().toByteArray())
        }
        assertEquals(200, postConn.responseCode)
        val acctJson = JSONObject(postConn.inputStream.bufferedReader().readText())
        assertEquals("s123", acctJson.getString("activeUserId"))
        val sessionId = acctJson.getString("sessionId")

        // Write prefs
        val putConn = URL("http://127.0.0.1:$port/local/prefs").openConnection() as HttpURLConnection
        putConn.requestMethod = "PUT"
        putConn.doOutput = true
        putConn.setRequestProperty("X-Feitian-Token", "test-secret-token-123")
        putConn.setRequestProperty("X-Feitian-Account", "s123")
        putConn.setRequestProperty("X-Feitian-Session", sessionId)
        putConn.setRequestProperty("Content-Type", "application/json")
        putConn.outputStream.use {
            it.write(JSONObject().put("theme", "dark").toString().toByteArray())
        }
        assertEquals(200, putConn.responseCode)

        // Read prefs back
        val getConn = URL("http://127.0.0.1:$port/local/prefs?sharedOnly=1").openConnection() as HttpURLConnection
        getConn.setRequestProperty("X-Feitian-Token", "test-secret-token-123")
        assertEquals(200, getConn.responseCode)
        val prefsJson = JSONObject(getConn.inputStream.bufferedReader().readText())
        assertEquals("dark", prefsJson.getString("theme"))
    }

    @Test
    fun parseByteRangeSupportsRfc7233Forms() {
        assertEquals(
            LocalServer.ByteRangeResult.Partial(0, 9),
            LocalServer.parseByteRange("bytes=0-9", 100),
        )
        assertEquals(
            LocalServer.ByteRangeResult.Partial(50, 99),
            LocalServer.parseByteRange("bytes=50-", 100),
        )
        assertEquals(
            LocalServer.ByteRangeResult.Partial(90, 99),
            LocalServer.parseByteRange("bytes=-10", 100),
        )
        assertEquals(
            LocalServer.ByteRangeResult.Partial(0, 99),
            LocalServer.parseByteRange("bytes=-500", 100),
        )
        assertEquals(
            LocalServer.ByteRangeResult.Unsatisfiable,
            LocalServer.parseByteRange("bytes=100-120", 100),
        )
        assertEquals(
            LocalServer.ByteRangeResult.Unsatisfiable,
            LocalServer.parseByteRange("bytes=-0", 100),
        )
        assertEquals(
            LocalServer.ByteRangeResult.Full,
            LocalServer.parseByteRange("bytes=bad", 100),
        )
    }

    @Test
    fun localVideoServesSuffixRangeAnd416ForOutOfBounds() {
        val bind = URL("http://127.0.0.1:$port/local/account").openConnection() as HttpURLConnection
        bind.requestMethod = "POST"
        bind.doOutput = true
        bind.setRequestProperty("X-Feitian-Token", "test-secret-token-123")
        bind.setRequestProperty("Content-Type", "application/json")
        bind.outputStream.use {
            it.write(JSONObject().put("userId", "u1").put("userName", "Alice").toString().toByteArray())
        }
        val sessionId = JSONObject(bind.inputStream.bufferedReader().readText()).getString("sessionId")

        val videoDir = File(rootDir, "users/u1/offline/videos").apply { mkdirs() }
        File(videoDir, "sample.mp4").writeBytes("0123456789ABCDEF".toByteArray(Charsets.US_ASCII))

        val suffixConn = URL("http://127.0.0.1:$port/local/offline-video/sample.mp4?token=test-secret-token-123&account=u1&session=$sessionId")
            .openConnection() as HttpURLConnection
        suffixConn.setRequestProperty("Range", "bytes=-4")
        assertEquals(206, suffixConn.responseCode)
        assertEquals("bytes 12-15/16", suffixConn.getHeaderField("Content-Range"))
        assertEquals("CDEF", suffixConn.inputStream.bufferedReader().readText())

        val oobConn = URL("http://127.0.0.1:$port/local/offline-video/sample.mp4?token=test-secret-token-123&account=u1&session=$sessionId")
            .openConnection() as HttpURLConnection
        oobConn.setRequestProperty("Range", "bytes=16-20")
        assertEquals(416, oobConn.responseCode)
        assertEquals("bytes */16", oobConn.getHeaderField("Content-Range"))
    }

    @Test
    fun originHeaderMustMatchLoopbackServer() {
        fun sendWithOrigin(origin: String): String {
            java.net.Socket("127.0.0.1", port).use { sock ->
                val req = buildString {
                    append("GET /local/account HTTP/1.1\r\n")
                    append("Host: 127.0.0.1:$port\r\n")
                    append("X-Feitian-Token: test-secret-token-123\r\n")
                    append("Origin: $origin\r\n")
                    append("Connection: close\r\n\r\n")
                }
                sock.getOutputStream().write(req.toByteArray(Charsets.ISO_8859_1))
                sock.getOutputStream().flush()
                return sock.getInputStream().bufferedReader(Charsets.UTF_8).readLine().orEmpty()
            }
        }

        assertTrue(sendWithOrigin("https://evil.example").startsWith("HTTP/1.1 403"))
        assertTrue(sendWithOrigin("http://127.0.0.1:$port").startsWith("HTTP/1.1 200"))
    }

    @Test
    fun apiProxyRejectsPathTraversal() {
        fun rawGet(path: String): String {
            java.net.Socket("127.0.0.1", port).use { sock ->
                val req = buildString {
                    append("GET $path HTTP/1.1\r\n")
                    append("Host: 127.0.0.1:$port\r\n")
                    append("X-Feitian-Token: test-secret-token-123\r\n")
                    append("Connection: close\r\n\r\n")
                }
                sock.getOutputStream().write(req.toByteArray(Charsets.ISO_8859_1))
                sock.getOutputStream().flush()
                return sock.getInputStream().bufferedReader(Charsets.UTF_8).readLine().orEmpty()
            }
        }

        assertTrue(rawGet("/api/../cas/login").startsWith("HTTP/1.1 400"))
        assertTrue(rawGet("/api/%2e%2e/cas/login").startsWith("HTTP/1.1 400"))
    }

    @Test
    fun mediaPreloadEndpointsReturnValidJson() {
        val url = "https://vodserver.nuaa.edu.cn/a.mp4"
        val postConn = URL("http://127.0.0.1:$port/local/media/preload").openConnection() as HttpURLConnection
        postConn.requestMethod = "POST"
        postConn.doOutput = true
        postConn.setRequestProperty("X-Feitian-Token", "test-secret-token-123")
        postConn.setRequestProperty("Content-Type", "application/json")
        postConn.outputStream.use {
            it.write(
                JSONObject()
                    .put("urls", org.json.JSONArray().put(url).put("https://evil.example/b.mp4"))
                    .put("enabled", true)
                    .toString()
                    .toByteArray(),
            )
        }
        assertEquals(200, postConn.responseCode)
        val postJson = JSONObject(postConn.inputStream.bufferedReader().readText())
        assertEquals(true, postJson.getBoolean("ok"))
        assertEquals(1, postJson.getInt("count"))
        assertEquals(true, postJson.getBoolean("enabled"))

        val encodedUrl = java.net.URLEncoder.encode(url, "UTF-8")
        val statusConn = URL("http://127.0.0.1:$port/local/media/preload-status?url=$encodedUrl")
            .openConnection() as HttpURLConnection
        statusConn.setRequestProperty("X-Feitian-Token", "test-secret-token-123")
        assertEquals(200, statusConn.responseCode)
        val statusJson = JSONObject(statusConn.inputStream.bufferedReader().readText())
        assertEquals(true, statusJson.getBoolean("active"))
        assertEquals(0L, statusJson.getLong("totalBytes"))
        assertEquals(0L, statusJson.getLong("contiguousEndBytes"))
        assertEquals(0L, statusJson.getLong("cachedBytes"))
        assertEquals(0, statusJson.getInt("cachedChunks"))

        val badConn = URL("http://127.0.0.1:$port/local/media/preload-status?url=${java.net.URLEncoder.encode("https://evil.example/b.mp4", "UTF-8")}")
            .openConnection() as HttpURLConnection
        badConn.setRequestProperty("X-Feitian-Token", "test-secret-token-123")
        assertEquals(400, badConn.responseCode)
    }

    @Test
    fun mediaPreloadServesOpenEndedRangeFromCachedChunk() {
        val url = "https://vodserver.nuaa.edu.cn/cached.mp4"
        val chunkData = "0123456789ABCDEF".toByteArray(Charsets.US_ASCII)
        val totalSize = 10L * 1024L * 1024L

        server.preloadCache.configure(listOf(url), true)
        server.preloadCache.putChunkForTest(url, 0L, chunkData, totalSize, "video/mp4")

        val encodedUrl = java.net.URLEncoder.encode(url, "UTF-8")
        val conn = URL("http://127.0.0.1:$port/media.mp4?url=$encodedUrl&token=test-secret-token-123").openConnection() as HttpURLConnection
        conn.setRequestProperty("Range", "bytes=0-")
        assertEquals(206, conn.responseCode)
        assertEquals("bytes 0-15/$totalSize", conn.getHeaderField("Content-Range"))
        assertEquals("16", conn.getHeaderField("Content-Length"))
        assertEquals("video/mp4", conn.getHeaderField("Content-Type"))
        assertEquals("0123456789ABCDEF", conn.inputStream.bufferedReader().readText())

        val statusConn = URL("http://127.0.0.1:$port/local/media/preload-status?url=$encodedUrl")
            .openConnection() as HttpURLConnection
        statusConn.setRequestProperty("X-Feitian-Token", "test-secret-token-123")
        assertEquals(200, statusConn.responseCode)
        val statusJson = JSONObject(statusConn.inputStream.bufferedReader().readText())
        assertEquals(totalSize, statusJson.getLong("totalBytes"))
        assertEquals(16L, statusJson.getLong("cachedBytes"))
        assertEquals(true, statusJson.getBoolean("active"))
    }

    @Test
    fun switchingAccountClearsPreloadCache() {
        val url = "https://vodserver.nuaa.edu.cn/acct.mp4"
        server.preloadCache.configure(listOf(url), true)
        server.preloadCache.putChunkForTest(url, 0L, "ABCDEFGH".toByteArray(Charsets.US_ASCII), 1024L, "video/mp4")

        val bind = URL("http://127.0.0.1:$port/local/account").openConnection() as HttpURLConnection
        bind.requestMethod = "POST"
        bind.doOutput = true
        bind.setRequestProperty("X-Feitian-Token", "test-secret-token-123")
        bind.setRequestProperty("Content-Type", "application/json")
        bind.outputStream.use {
            it.write(JSONObject().put("userId", "u2").put("userName", "Bob").toString().toByteArray())
        }
        assertEquals(200, bind.responseCode)

        val encodedUrl = java.net.URLEncoder.encode(url, "UTF-8")
        val statusConn = URL("http://127.0.0.1:$port/local/media/preload-status?url=$encodedUrl")
            .openConnection() as HttpURLConnection
        statusConn.setRequestProperty("X-Feitian-Token", "test-secret-token-123")
        assertEquals(200, statusConn.responseCode)
        val statusJson = JSONObject(statusConn.inputStream.bufferedReader().readText())
        assertEquals(false, statusJson.getBoolean("active"))
        assertEquals(0L, statusJson.getLong("cachedBytes"))
    }
}
