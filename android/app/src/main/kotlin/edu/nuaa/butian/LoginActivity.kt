package edu.nuaa.butian

import android.annotation.SuppressLint
import android.content.Intent
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.os.Bundle
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.webkit.CookieManager
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.LinearLayout
import android.widget.ProgressBar
import android.widget.TextView
import android.widget.Toast
import androidx.activity.enableEdgeToEdge
import androidx.appcompat.app.AppCompatActivity
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.lifecycle.lifecycleScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import okhttp3.OkHttpClient
import okhttp3.Request
import org.json.JSONObject
import java.io.File
import java.util.concurrent.TimeUnit

/**
 * Isolated WebView Activity for NUAA Unified Identity Authentication (CAS / i南航扫码).
 * Mirrors macos/Sources/LoginSheet.swift. Never injects local API bearer token.
 */
class LoginActivity : AppCompatActivity() {
    private lateinit var webView: WebView
    private lateinit var statusLabel: TextView
    private lateinit var spinner: ProgressBar
    private lateinit var cookieStore: CookieStore

    private var pollJob: Job? = null
    private var checking = false
    private var didFinishLogin = false

    private val verifyClient = OkHttpClient.Builder()
        .followRedirects(false)
        .connectTimeout(12, TimeUnit.SECONDS)
        .readTimeout(15, TimeUnit.SECONDS)
        .build()

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()

        cookieStore = CookieStore.shared(File(filesDir, "FeitianClassroom"))

        val isDark = (resources.configuration.uiMode and android.content.res.Configuration.UI_MODE_NIGHT_MASK) ==
            android.content.res.Configuration.UI_MODE_NIGHT_YES
        val insetsController = androidx.core.view.WindowInsetsControllerCompat(window, window.decorView)
        insetsController.isAppearanceLightStatusBars = !isDark
        insetsController.isAppearanceLightNavigationBars = !isDark
        val pageBg = Color.parseColor(if (isDark) "#0D0E12" else "#FBF8FE")
        val toolbarBg = Color.parseColor(if (isDark) "#181920" else "#F4F2FB")
        val primaryText = Color.parseColor(if (isDark) "#E5E4F0" else "#31323B")
        val mutedText = Color.parseColor(if (isDark) "#AAAAB5" else "#5D5E68")
        val actionBg = Color.parseColor(if (isDark) "#373A4D" else "#DEE1F9")
        val actionText = Color.parseColor(if (isDark) "#DDE2FF" else "#343F6D")

        val root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setBackgroundColor(pageBg)
            layoutParams = ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT,
            )
        }

        val topBar = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setBackgroundColor(toolbarBg)
            val padH = dp(14)
            val padV = dp(10)
            setPadding(padH, padV, padH, padV)
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT,
            )
        }

        val titleLabel = TextView(this).apply {
            text = "登录补天云课堂"
            textSize = 15f
            typeface = Typeface.DEFAULT_BOLD
            setTextColor(primaryText)
        }

        statusLabel = TextView(this).apply {
            text = "账号信息仅提交给南航官方认证页"
            textSize = 11f
            setTextColor(mutedText)
            maxLines = 2
            ellipsize = android.text.TextUtils.TruncateAt.END
        }

        val topCopy = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            addView(titleLabel)
            addView(statusLabel)
            layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f).apply {
                marginEnd = dp(10)
            }
        }

        spinner = ProgressBar(this, null, android.R.attr.progressBarStyleSmall).apply {
            visibility = View.GONE
            layoutParams = LinearLayout.LayoutParams(dp(20), dp(20)).apply {
                marginEnd = dp(8)
            }
        }

        val closeBtn = Button(this).apply {
            text = "关闭"
            textSize = 12f
            setAllCaps(false)
            setTextColor(actionText)
            background = GradientDrawable().apply {
                setColor(actionBg)
                cornerRadius = dp(999).toFloat()
            }
            setPadding(dp(12), dp(6), dp(12), dp(6))
            minHeight = dp(34)
            minWidth = dp(56)
            setOnClickListener {
                setResult(RESULT_CANCELED)
                finish()
            }
        }

        topBar.addView(topCopy)
        topBar.addView(spinner)
        topBar.addView(closeBtn)

        webView = WebView(this).apply {
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                0,
                1f,
            )
            settings.apply {
                javaScriptEnabled = true
                domStorageEnabled = true
                allowFileAccess = false
                allowContentAccess = false
                mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
                useWideViewPort = true
                loadWithOverviewMode = true
                setSupportZoom(true)
                builtInZoomControls = true
                displayZoomControls = false
            }
            webChromeClient = WebChromeClient()
            webViewClient = object : WebViewClient() {
                override fun shouldOverrideUrlLoading(view: WebView?, request: WebResourceRequest?): Boolean {
                    val uri = request?.url ?: return false
                    val scheme = uri.scheme?.lowercase().orEmpty()
                    if (scheme == "https" && isAllowedLoginHost(uri.host)) {
                        return false
                    }
                    if (scheme.isEmpty() || scheme in BLOCKED_SCHEMES) {
                        return true
                    }
                    if (scheme == "http" && isAllowedLoginHost(uri.host)) {
                        // NUAA oauth2/authorize redirects via http://ft.nuaa.edu.cn/cloud-rbac/authorize...
                        // Upgrade only the leading scheme so encoded query parameters (service/redirect_uri)
                        // remain byte-identical for CAS validation.
                        val raw = uri.toString()
                        val upgraded = "https://" + raw.substring(7)
                        view?.loadUrl(upgraded)
                        return true
                    }
                    // Safely hand off i南航 / external app schemes
                    return try {
                        startActivity(Intent(Intent.ACTION_VIEW, uri))
                        true
                    } catch (_: Exception) {
                        true
                    }
                }

                override fun onPageFinished(view: WebView?, url: String?) {
                    super.onPageFinished(view, url)
                    if (!didFinishLogin && isFtHost(url)) {
                        syncCookiesAndVerify(showProgress = true)
                    }
                }

                override fun onReceivedError(
                    view: WebView?,
                    request: WebResourceRequest?,
                    error: android.webkit.WebResourceError?,
                ) {
                    super.onReceivedError(view, request, error)
                    if (request?.isForMainFrame == true && !didFinishLogin) {
                        spinner.visibility = View.GONE
                        val desc = error?.description?.toString()?.takeIf { it.isNotBlank() } ?: "网络异常"
                        statusLabel.text = "认证页面加载失败（$desc），请检查校园网或重试"
                    }
                }
            }
        }

        val cm = CookieManager.getInstance()
        cm.setAcceptCookie(true)
        cm.setAcceptThirdPartyCookies(webView, true)

        root.addView(topBar)
        root.addView(webView)
        setContentView(root)

        ViewCompat.setOnApplyWindowInsetsListener(root) { v, insets ->
            val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.ime())
            v.setPadding(bars.left, bars.top, bars.right, bars.bottom)
            insets
        }

        webView.loadUrl(LOGIN_URL)
        startPolling()
    }

    override fun onDestroy() {
        pollJob?.cancel()
        pollJob = null
        verifyClient.dispatcher.cancelAll()
        try {
            webView.destroy()
        } catch (_: Exception) {
        }
        super.onDestroy()
    }

    private fun startPolling() {
        pollJob?.cancel()
        pollJob = lifecycleScope.launch {
            while (isActive && !didFinishLogin) {
                delay(1500L)
                if (isFtHost(webView.url)) {
                    syncCookiesAndVerify(showProgress = false)
                }
            }
        }
    }

    private fun isAllowedLoginHost(host: String?): Boolean {
        val normalized = host?.lowercase()?.removePrefix(".") ?: return false
        return normalized == "nuaa.edu.cn" || normalized.endsWith(".nuaa.edu.cn")
    }

    private fun isFtHost(url: String?): Boolean {
        if (url.isNullOrBlank()) return false
        return try {
            android.net.Uri.parse(url).host?.lowercase() == "ft.nuaa.edu.cn"
        } catch (_: Exception) {
            false
        }
    }

    private fun syncCookiesAndVerify(showProgress: Boolean = true) {
        if (checking || didFinishLogin) return
        checking = true
        if (showProgress) {
            spinner.visibility = View.VISIBLE
            statusLabel.text = "正在完成登录并自动跳转…"
        }

        val cm = CookieManager.getInstance()
        cm.flush()
        // Keep root "/" cookies at Path="/" so they remain available across
        // host paths, and only store subpath-specific or shadowed cookies at
        // the narrower scoped path.
        val ftRoot = cm.getCookie("https://ft.nuaa.edu.cn/")
        cookieStore.updateFromCookieHeader("ft.nuaa.edu.cn", ftRoot, "/")
        val ftScoped = cm.getCookie("https://ft.nuaa.edu.cn/jy-application-resourcemanage/")
        CookieStore.filterScopedCookieDelta(ftRoot, ftScoped)?.let { delta ->
            cookieStore.updateFromCookieHeader("ft.nuaa.edu.cn", delta, "/jy-application-resourcemanage/")
        }

        val authRoot = cm.getCookie("https://authserver.nuaa.edu.cn/")
        cookieStore.updateFromCookieHeader("authserver.nuaa.edu.cn", authRoot, "/")
        val authScoped = cm.getCookie("https://authserver.nuaa.edu.cn/authserver/")
        CookieStore.filterScopedCookieDelta(authRoot, authScoped)?.let { delta ->
            cookieStore.updateFromCookieHeader("authserver.nuaa.edu.cn", delta, "/authserver/")
        }

        val vodRoot = cm.getCookie("https://vodserver.nuaa.edu.cn/")
        cookieStore.updateFromCookieHeader("vodserver.nuaa.edu.cn", vodRoot, "/")

        lifecycleScope.launch {
            val ok = withContext(Dispatchers.IO) { verifySession() }
            checking = false
            spinner.visibility = View.GONE
            if (ok && !didFinishLogin) {
                didFinishLogin = true
                pollJob?.cancel()
                setResult(RESULT_OK)
                finish()
            } else if (showProgress && !didFinishLogin) {
                statusLabel.text = "请使用南航统一身份认证登录，账号密码仅提交给学校官方认证页。"
            }
        }
    }

    private fun verifySession(): Boolean {
        val cookieHeader = cookieStore.headerFor(VERIFY_URL) ?: return false
        val req = Request.Builder()
            .url(VERIFY_URL)
            .header("Referer", LOGIN_URL)
            .header("Cookie", cookieHeader)
            .build()
        return try {
            verifyClient.newCall(req).execute().use { resp ->
                if (resp.code != 200) return false
                val body = resp.body?.string() ?: return false
                val json = JSONObject(body)
                val data = json.optJSONObject("data") ?: return false
                data.has("id") && !data.isNull("id")
            }
        } catch (_: Exception) {
            false
        }
    }

    private fun dp(value: Int): Int =
        (value * resources.displayMetrics.density).toInt()

    companion object {
        private const val LOGIN_URL = "https://ft.nuaa.edu.cn/jy-application-resourcemanage-ui/"
        private const val VERIFY_URL = "https://ft.nuaa.edu.cn/jy-application-resourcemanage/v1/currentuser"
        private val BLOCKED_SCHEMES = setOf("file", "content", "javascript", "data", "blob", "about", "intent", "android-app")
    }
}
