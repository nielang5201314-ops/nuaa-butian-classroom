package edu.nuaa.butian

import android.annotation.SuppressLint
import android.Manifest
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.content.pm.ActivityInfo
import android.media.AudioManager
import android.content.res.Configuration
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.provider.OpenableColumns
import android.provider.Settings
import android.view.View
import android.view.ViewGroup
import android.view.WindowManager
import android.webkit.CookieManager
import android.webkit.JavascriptInterface
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.webkit.ValueCallback
import android.widget.FrameLayout
import android.widget.Toast
import androidx.activity.OnBackPressedCallback
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.FileProvider
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import org.json.JSONObject
import java.io.File
import kotlin.math.roundToInt

/**
 * Main native shell Activity hosting the shared 补天云课堂 web SPA over loopback LocalServer.
 * Supports phones, tablets, split-screen multi-window, rotation without WebView reload,
 * fullscreen video immersion, and Android back gesture delegation.
 */
class MainActivity : AppCompatActivity() {
    private lateinit var rootContainer: FrameLayout
    private lateinit var webView: WebView
    private lateinit var cookieStore: CookieStore
    private lateinit var storageManager: StorageManager
    private lateinit var localServer: LocalServer

    private var isFullscreen = false
    private var currentThemeMode = "system"
    private var pendingFileChooser: ValueCallback<Array<Uri>>? = null
    private val updateManager = UpdateManager()
    @Volatile private var updateCheckInFlight = false
    @Volatile private var updateDownloadInFlight = false
    @Volatile private var latestUpdateInfo: AndroidUpdateInfo? = null
    @Volatile private var pendingInstallApk: File? = null
    @Volatile private var safeTopPx = 0

    private val installPermissionLauncher = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) {
        val apk = pendingInstallApk
        pendingInstallApk = null
        if (apk != null && apk.isFile && (Build.VERSION.SDK_INT < 26 || packageManager.canRequestPackageInstalls())) {
            launchApkInstaller(apk)
        } else if (apk != null) {
            Toast.makeText(this, "请允许「安装未知应用」后重试安装", Toast.LENGTH_LONG).show()
        }
    }
    @Volatile private var safeRightPx = 0
    @Volatile private var safeBottomPx = 0
    @Volatile private var safeLeftPx = 0

    private val fileChooserLauncher = registerForActivityResult(ActivityResultContracts.OpenDocument()) { uri ->
        val callback = pendingFileChooser
        pendingFileChooser = null
        // WebView expects null when the user cancels the picker. An empty
        // array can leave some Chromium versions waiting for a replacement
        // selection instead of resolving the original input event.
        callback?.onReceiveValue(uri?.let { arrayOf(it) })
    }

    private val subtitlePickerLauncher = registerForActivityResult(ActivityResultContracts.OpenDocument()) { uri ->
        if (uri == null) {
            runJs("window.__feitianSubtitleFileSelected && window.__feitianSubtitleFileSelected('', '');")
            return@registerForActivityResult
        }
        val reportedSize = queryFileSize(uri)
        if (reportedSize != null && reportedSize > MAX_SUBTITLE_BYTES.toLong()) {
            Toast.makeText(this, "字幕文件超过 5 MB 上限", Toast.LENGTH_SHORT).show()
            runJs("window.__feitianSubtitleFileSelected && window.__feitianSubtitleFileSelected('', '');")
            return@registerForActivityResult
        }
        val name = queryDisplayName(uri) ?: "字幕文件.txt"
        Thread {
            try {
                val text = contentResolver.openInputStream(uri)?.use { input ->
                    val out = java.io.ByteArrayOutputStream()
                    val buf = ByteArray(16 * 1024)
                    while (true) {
                        val n = input.read(buf)
                        if (n <= 0) break
                        if (out.size() + n > MAX_SUBTITLE_BYTES) {
                            throw IllegalStateException("字幕文件超过 5 MB 上限")
                        }
                        out.write(buf, 0, n)
                    }
                    out.toString(Charsets.UTF_8.name())
                } ?: throw IllegalStateException("无法读取字幕文件")
                val script = "window.__feitianSubtitleFileSelected && window.__feitianSubtitleFileSelected(${JSONObject.quote(text)}, ${JSONObject.quote(name)});"
                runJs(script)
            } catch (error: Exception) {
                runOnUiThread {
                    Toast.makeText(this, error.message ?: "无法读取字幕文件", Toast.LENGTH_SHORT).show()
                    runJs("window.__feitianSubtitleFileSelected && window.__feitianSubtitleFileSelected('', '');")
                }
            }
        }.start()
    }

    private val loginLauncher = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
        if (result.resultCode == RESULT_OK) {
            // LoginActivity owns a separate WebView and CookieStore instance.
            // Refresh this activity's in-memory jar before the SPA retries
            // currentuser, otherwise the proxy would keep using the old jar.
            cookieStore.reloadFromDisk()
            runJs("window.__feitianAuthUpdated && window.__feitianAuthUpdated();")
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        // Keep the Android bottom navigation anchored to the app window while
        // the IME overlays the lower edge. Resizing the whole WebView lifts the
        // navigation bar and makes the page jump when a search field is focused.
        window.setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_ADJUST_NOTHING)

        val dataRoot = File(filesDir, "FeitianClassroom")
        val exportDir = File(cacheDir, "exports")
        cookieStore = CookieStore.shared(dataRoot)
        storageManager = StorageManager(
            baseDir = dataRoot,
            exportCacheDir = exportDir,
            cookieStore = cookieStore,
            appContext = applicationContext,
            onShareTextFile = { file, mimeType, title ->
                runOnUiThread { shareExportedFile(file, mimeType, title) }
            },
        )

        val provider = AssetProvider { relativePath ->
            try {
                assets.open("web/$relativePath").use { it.readBytes() }
            } catch (_: Exception) {
                null
            }
        }
        localServer = LocalServer(provider, cookieStore, storageManager)
        val port = try {
            localServer.start()
        } catch (e: Exception) {
            Toast.makeText(this, "启动本地服务失败：${e.message}", Toast.LENGTH_LONG).show()
            finish()
            return
        }

        if (BuildConfig.DEBUG) {
            WebView.setWebContentsDebuggingEnabled(true)
        }

        rootContainer = FrameLayout(this).apply {
            layoutParams = ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT,
            )
        }

        webView = WebView(this).apply {
            layoutParams = FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT,
            )
            settings.apply {
                javaScriptEnabled = true
                domStorageEnabled = true
                mediaPlaybackRequiresUserGesture = false
                allowFileAccess = false
                // File input (subtitle import) returns a content:// URI from
                // the system picker. WebView needs content-provider access to
                // read that user-selected document.
                allowContentAccess = true
                mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
                useWideViewPort = true
                loadWithOverviewMode = true
                textZoom = 100
            }
            addJavascriptInterface(AndroidNativeBridge(), "AndroidNative")
            webChromeClient = object : WebChromeClient() {
                override fun onShowFileChooser(
                    view: WebView?,
                    filePathCallback: ValueCallback<Array<Uri>>?,
                    fileChooserParams: FileChooserParams?,
                ): Boolean {
                    // Resolve a previous request before replacing it. WebView can
                    // issue a second chooser request after a cancelled selection.
                    pendingFileChooser?.onReceiveValue(null)
                    pendingFileChooser = filePathCallback
                    if (filePathCallback == null) return false

                    val acceptTypes = fileChooserParams?.acceptTypes
                        ?.flatMap { it.split(',') }
                        ?.map(String::trim)
                        ?.filter { it.contains('/') }
                        ?.distinct()
                        ?.toTypedArray()
                        ?.takeIf { it.isNotEmpty() }
                        ?: arrayOf("*/*")
                    fileChooserLauncher.launch(acceptTypes)
                    return true
                }
            }
            webViewClient = object : WebViewClient() {
                override fun shouldOverrideUrlLoading(view: WebView?, request: WebResourceRequest?): Boolean {
                    val uri = request?.url ?: return false
                    if (uri.scheme?.lowercase() == "http" && uri.host == "127.0.0.1" && uri.port == port) {
                        return false
                    }
                    if (uri.scheme?.lowercase() == "https") {
                        openExternal(uri.toString())
                    }
                    return true
                }

                override fun onPageFinished(view: WebView?, url: String?) {
                    super.onPageFinished(view, url)
                    pushSafeAreaToWeb()
                }
            }
        }

        rootContainer.addView(webView)
        setContentView(rootContainer)

        ViewCompat.setOnApplyWindowInsetsListener(rootContainer) { v, insets ->
            // Render edge-to-edge so Liquid Glass bars sit over full-bleed content
            // while CSS receives exact safe-area insets in logical px.
            v.setPadding(0, 0, 0, 0)
            if (isFullscreen) {
                safeTopPx = 0
                safeRightPx = 0
                safeBottomPx = 0
                safeLeftPx = 0
            } else {
                val safe = insets.getInsets(
                    WindowInsetsCompat.Type.systemBars()
                        or WindowInsetsCompat.Type.displayCutout(),
                )
                val density = resources.displayMetrics.density.coerceAtLeast(1f)
                safeTopPx = (safe.top / density).roundToInt().coerceAtLeast(0)
                safeRightPx = (safe.right / density).roundToInt().coerceAtLeast(0)
                safeBottomPx = (safe.bottom / density).roundToInt().coerceAtLeast(0)
                safeLeftPx = (safe.left / density).roundToInt().coerceAtLeast(0)
            }
            pushSafeAreaToWeb()
            insets
        }

        // Apply saved theme immediately to avoid white flash
        val savedPrefs = storageManager.readPrefs(sharedOnly = true, expectedUserId = null, expectedSessionId = null)
        currentThemeMode = savedPrefs.body.optString("theme", "system")
        applyAppearance(currentThemeMode)

        // Delegate Android Back gesture to web app before minimizing task
        onBackPressedDispatcher.addCallback(
            this,
            object : OnBackPressedCallback(true) {
                override fun handleOnBackPressed() {
                    webView.evaluateJavascript("window.__feitianHandleBack ? window.__feitianHandleBack() : false;") { value ->
                        if (value == null || value == "false" || value == "null") {
                            if (isFullscreen) {
                                setFullscreen(false)
                            } else {
                                moveTaskToBack(true)
                            }
                        }
                    }
                }
            },
        )

        webView.loadUrl("http://127.0.0.1:$port/")

        if (savedPrefs.body.optBoolean("autoCheckUpdate", true)) {
            checkForUpdatesFromWebUI(silent = true)
        }
    }

    override fun onConfigurationChanged(newConfig: Configuration) {
        super.onConfigurationChanged(newConfig)
        if (currentThemeMode == "system") {
            applyAppearance("system")
        }
    }

    override fun onDestroy() {
        pendingFileChooser?.onReceiveValue(null)
        pendingFileChooser = null
        updateManager.cancelAll()
        if (::storageManager.isInitialized) {
            storageManager.shutdown()
        }
        if (::localServer.isInitialized) {
            try {
                localServer.stop()
            } catch (_: Exception) {
            }
        }
        try {
            if (::webView.isInitialized) {
                webView.destroy()
            }
        } catch (_: Exception) {
        }
        super.onDestroy()
    }

    private fun applyAppearance(mode: String) {
        currentThemeMode = mode
        val isDark = when (mode) {
            "dark" -> true
            "light" -> false
            else -> {
                val nightMask = resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK
                nightMask == Configuration.UI_MODE_NIGHT_YES
            }
        }
        val bg = Color.parseColor(if (isDark) "#0D0E12" else "#FBF8FE")
        rootContainer.setBackgroundColor(bg)
        window.decorView.setBackgroundColor(bg)
        if (::webView.isInitialized) {
            webView.setBackgroundColor(bg)
        }
        val controller = WindowInsetsControllerCompat(window, window.decorView)
        controller.isAppearanceLightStatusBars = !isDark
        controller.isAppearanceLightNavigationBars = !isDark
    }

    private fun setFullscreen(enable: Boolean) {
        isFullscreen = enable
        val controller = WindowInsetsControllerCompat(window, window.decorView)
        val isPhone = resources.configuration.smallestScreenWidthDp < 600
        if (enable) {
            controller.systemBarsBehavior =
                WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
            controller.hide(WindowInsetsCompat.Type.systemBars())
            if (isPhone) {
                requestedOrientation = ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE
            }
        } else {
            controller.show(WindowInsetsCompat.Type.systemBars())
            requestedOrientation = if (isPhone) {
                ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED
            } else {
                ActivityInfo.SCREEN_ORIENTATION_FULL_USER
            }
        }
        if (enable) {
            safeTopPx = 0
            safeRightPx = 0
            safeBottomPx = 0
            safeLeftPx = 0
            pushSafeAreaToWeb()
        }
        ViewCompat.requestApplyInsets(rootContainer)
        runJs("window.__feitianNativeEvent && window.__feitianNativeEvent({type:'fullscreenChange',payload:$enable});")
    }

    private fun pushSafeAreaToWeb() {
        runJs("window.__feitianApplySafeArea && window.__feitianApplySafeArea($safeTopPx,$safeRightPx,$safeBottomPx,$safeLeftPx);")
    }

    private fun launchSubtitlePicker() {
        subtitlePickerLauncher.launch(arrayOf("text/plain", "text/vtt", "application/x-subrip", "application/octet-stream"))
    }

    private fun queryDisplayName(uri: Uri): String? {
        return contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { cursor ->
            if (cursor.moveToFirst()) cursor.getString(0) else null
        }
    }

    private fun queryFileSize(uri: Uri): Long? {
        return try {
            contentResolver.query(uri, arrayOf(OpenableColumns.SIZE), null, null, null)?.use { cursor ->
                if (cursor.moveToFirst() && !cursor.isNull(0)) cursor.getLong(0) else null
            }
        } catch (_: Exception) {
            null
        }
    }

    private fun setSystemVolume(volume: Float, muted: Boolean) {
        val audioManager = getSystemService(Context.AUDIO_SERVICE) as? AudioManager ?: return
        val maxVolume = audioManager.getStreamMaxVolume(AudioManager.STREAM_MUSIC)
        if (maxVolume <= 0) return
        val clamped = volume.coerceIn(0f, 1f)
        val target = (clamped * maxVolume).roundToInt().coerceIn(0, maxVolume)
        try {
            if (muted || target == 0) {
                audioManager.adjustStreamVolume(AudioManager.STREAM_MUSIC, AudioManager.ADJUST_MUTE, 0)
            } else {
                audioManager.adjustStreamVolume(AudioManager.STREAM_MUSIC, AudioManager.ADJUST_UNMUTE, 0)
                audioManager.setStreamVolume(AudioManager.STREAM_MUSIC, target, 0)
            }
        } catch (_: SecurityException) {
            // Some device policies can reject app-controlled stream volume.
        }
    }

    private fun openExternal(url: String) {
        if (!url.startsWith("https://")) return
        try {
            startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url)))
        } catch (_: Exception) {
            Toast.makeText(this, "无法打开外部链接", Toast.LENGTH_SHORT).show()
        }
    }

    private fun shareExportedFile(file: File, mimeType: String, title: String) {
        try {
            val uri = FileProvider.getUriForFile(this, "${packageName}.fileprovider", file)
            val intent = Intent(Intent.ACTION_SEND).apply {
                type = mimeType
                putExtra(Intent.EXTRA_STREAM, uri)
                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            }
            startActivity(Intent.createChooser(intent, title))
        } catch (_: Exception) {
            Toast.makeText(this, "无法打开系统分享面板", Toast.LENGTH_SHORT).show()
        }
    }

    private fun runJs(script: String) {
        if (!::webView.isInitialized || isFinishing || isDestroyed) return
        runOnUiThread {
            if (isFinishing || isDestroyed) return@runOnUiThread
            try {
                webView.evaluateJavascript(script, null)
            } catch (_: IllegalStateException) {
                // A picker or login callback can race Activity teardown.
            }
        }
    }

    private inner class AndroidNativeBridge {
        @JavascriptInterface
        fun getLocalAuthToken(): String = localServer.authToken

        @JavascriptInterface
        fun getSafeAreaInsetsJson(): String = JSONObject()
            .put("top", safeTopPx)
            .put("right", safeRightPx)
            .put("bottom", safeBottomPx)
            .put("left", safeLeftPx)
            .toString()

        @JavascriptInterface
        fun postMessage(payloadJson: String) {
            val obj = try {
                JSONObject(payloadJson)
            } catch (_: Exception) {
                return
            }
            val type = obj.optString("type", "")
            runOnUiThread {
                when (type) {
                    "openLogin" -> {
                        loginLauncher.launch(Intent(this@MainActivity, LoginActivity::class.java))
                    }
                    "logout" -> {
                        cookieStore.clearAll()
                        val cm = CookieManager.getInstance()
                        cm.removeAllCookies(null)
                        cm.flush()
                    }
                    "setAppearance" -> {
                        val mode = obj.optString("mode", "system")
                        applyAppearance(mode)
                    }
                    "copyText" -> {
                        val text = obj.optString("text", "")
                        val cb = getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
                        cb.setPrimaryClip(ClipData.newPlainText("butian", text))
                    }
                    "toggleFullscreen" -> {
                        setFullscreen(!isFullscreen)
                    }
                    "setSystemVolume" -> {
                        setSystemVolume(
                            obj.optDouble("volume", 0.0).toFloat(),
                            obj.optBoolean("muted", false),
                        )
                    }
                    "pickSubtitle" -> {
                        launchSubtitlePicker()
                    }
                    "offlineDownloadStarted" -> {
                        requestNotificationPermissionIfNeeded()
                    }
                    "openExternal" -> {
                        openExternal(obj.optString("url", ""))
                    }
                    "checkUpdate" -> {
                        checkForUpdatesFromWebUI(silent = false)
                    }
                    "downloadUpdate" -> {
                        startUpdateDownloadFromWebUI()
                    }
                }
            }
        }
    }

    private fun sendUpdateState(payload: JSONObject) {
        val wrapper = JSONObject().put("type", "updateState").put("payload", payload)
        runJs("window.__feitianNativeEvent && window.__feitianNativeEvent(${wrapper});")
    }

    private fun checkForUpdatesFromWebUI(silent: Boolean) {
        val currentVersion = BuildConfig.VERSION_NAME
        if (updateCheckInFlight) {
            if (!silent) {
                sendUpdateState(JSONObject().put("status", "checking").put("currentVersion", currentVersion))
            }
            return
        }
        updateCheckInFlight = true
        if (!silent) {
            sendUpdateState(JSONObject().put("status", "checking").put("currentVersion", currentVersion))
        }
        Thread {
            try {
                when (val result = updateManager.check(currentVersion)) {
                    is UpdateCheckResult.Available -> {
                        latestUpdateInfo = result.info
                        sendUpdateState(
                            JSONObject()
                                .put("status", "available")
                                .put("currentVersion", currentVersion)
                                .put("latestVersion", result.info.version)
                                .put("releaseNotes", result.info.releaseNotes),
                        )
                    }
                    UpdateCheckResult.UpToDate -> {
                        latestUpdateInfo = null
                        if (!silent) {
                            sendUpdateState(
                                JSONObject()
                                    .put("status", "up_to_date")
                                    .put("currentVersion", currentVersion),
                            )
                        }
                    }
                    is UpdateCheckResult.Error -> {
                        if (!silent) {
                            sendUpdateState(
                                JSONObject()
                                    .put("status", "error")
                                    .put("currentVersion", currentVersion)
                                    .put("message", result.message),
                            )
                        }
                    }
                }
            } finally {
                updateCheckInFlight = false
            }
        }.start()
    }

    private fun startUpdateDownloadFromWebUI() {
        val currentVersion = BuildConfig.VERSION_NAME
        val info = latestUpdateInfo
        if (info == null) {
            sendUpdateState(
                JSONObject()
                    .put("status", "error")
                    .put("currentVersion", currentVersion)
                    .put("message", "请先检查更新"),
            )
            return
        }
        if (updateDownloadInFlight) return
        updateDownloadInFlight = true
        sendUpdateState(
            JSONObject()
                .put("status", "downloading")
                .put("currentVersion", currentVersion)
                .put("latestVersion", info.version),
        )
        val updatesDir = File(cacheDir, "updates")
        Thread {
            try {
                val apkFile = updateManager.downloadApk(info, updatesDir, currentVersion)
                runOnUiThread {
                    sendUpdateState(
                        JSONObject()
                            .put("status", "downloaded")
                            .put("currentVersion", currentVersion)
                            .put("latestVersion", info.version),
                    )
                    installApk(apkFile)
                }
            } catch (e: Exception) {
                runOnUiThread {
                    sendUpdateState(
                        JSONObject()
                            .put("status", "error")
                            .put("currentVersion", currentVersion)
                            .put("latestVersion", info.version)
                            .put("message", e.message ?: "下载更新包失败"),
                    )
                }
            } finally {
                updateDownloadInFlight = false
            }
        }.start()
    }

    private fun installApk(apkFile: File) {
        if (Build.VERSION.SDK_INT >= 26 && !packageManager.canRequestPackageInstalls()) {
            pendingInstallApk = apkFile
            Toast.makeText(this, "请先授权「安装未知应用」以完成更新", Toast.LENGTH_LONG).show()
            try {
                val settingsIntent = Intent(
                    Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                    Uri.parse("package:$packageName"),
                )
                installPermissionLauncher.launch(settingsIntent)
            } catch (_: Exception) {
                pendingInstallApk = null
                Toast.makeText(this, "无法打开安装权限设置页，请手动授权后重试", Toast.LENGTH_LONG).show()
            }
            return
        }
        launchApkInstaller(apkFile)
    }

    private fun launchApkInstaller(apkFile: File) {
        try {
            val uri = FileProvider.getUriForFile(this, "${packageName}.fileprovider", apkFile)
            val intent = Intent(Intent.ACTION_VIEW).apply {
                setDataAndType(uri, "application/vnd.android.package-archive")
                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            startActivity(intent)
        } catch (_: Exception) {
            Toast.makeText(this, "无法启动系统安装程序", Toast.LENGTH_LONG).show()
        }
    }

    private fun requestNotificationPermissionIfNeeded() {
        if (android.os.Build.VERSION.SDK_INT < 33) return
        if (checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != android.content.pm.PackageManager.PERMISSION_GRANTED) {
            requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), NOTIFICATION_PERMISSION_REQUEST)
        }
    }

    companion object {
        private const val NOTIFICATION_PERMISSION_REQUEST = 1302
        private const val MAX_SUBTITLE_BYTES = 5 * 1024 * 1024
    }
}
