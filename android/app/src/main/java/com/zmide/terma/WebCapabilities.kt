package com.zmide.terma

import android.annotation.SuppressLint
import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Message
import android.view.View
import android.view.ViewGroup
import android.webkit.*
import android.widget.FrameLayout
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.result.contract.ActivityResultContracts

/** System access is limited to a user-selected document and the authenticated local origin. */
class WebCapabilities(private val activity: ComponentActivity) {
    private val updates = AppUpdates(activity)
    fun resume() = updates.resume()
    companion object {
        // The shared workspace uses modern JS/CSS. Keep older system images on
        // native recovery instead of showing a partly initialized workspace.
        const val MIN_PROVIDER_MAJOR = 113
        internal fun supportsProvider(version: String?): Boolean =
            (version?.substringBefore('.')?.toIntOrNull() ?: 0) >= MIN_PROVIDER_MAJOR
    }

    private var fileCallback: ValueCallback<Array<Uri>>? = null
    private var download: NativeDownloads.Source? = null
    private var blobDownload: BlobDownload? = null
    private var settingsPort: WebMessagePort? = null
    private var fullScreen: View? = null
    private var fullScreenCallback: WebChromeClient.CustomViewCallback? = null
    private var fullScreenBars: ImmersiveWindow? = null
    val isFullScreen get() = fullScreen != null
    private val chooseFiles = activity.registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
        val chosen = if (result.resultCode == android.app.Activity.RESULT_OK) {
            val data = result.data
            (data?.clipData?.let { clip -> (0 until clip.itemCount).map { clip.getItemAt(it).uri } }
                ?: listOfNotNull(data?.data)).filter { it.scheme == "content" }.toTypedArray()
        } else null
        fileCallback?.onReceiveValue(chosen?.takeIf { it.isNotEmpty() })
        fileCallback = null
    }
    private val saveFile = activity.registerForActivityResult(ActivityResultContracts.CreateDocument("*/*")) { target ->
        val current = download
        download = null
        if (target != null && current != null) NativeDownloads.save(activity, target, current)
        else current?.discard()
    }

    @SuppressLint("SetJavaScriptEnabled")
    fun createWebView(context: Context, session: RuntimeSession, onAppSettings: () -> Unit): WebView = WebView(context).apply {
        // WRAP_CONTENT makes WebView resolve percentage page heights against zero.
        layoutParams = ViewGroup.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT)
        settings.javaScriptEnabled = true
        settings.domStorageEnabled = true
        settings.allowFileAccess = false
        settings.allowContentAccess = false
        settings.mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
        settings.setSupportMultipleWindows(false)
        CookieManager.getInstance().setAcceptThirdPartyCookies(this, false)
        if (BuildConfig.DEBUG) WebView.setWebContentsDebuggingEnabled(true)
        webViewClient = object : WebViewClient() {
            override fun onPageStarted(view: WebView, url: String?, favicon: android.graphics.Bitmap?) {
                settingsPort?.close()
                settingsPort = null
                blobDownload?.close()
                blobDownload = null
            }
            override fun onPageFinished(view: WebView, url: String?) {
                if (session.owns(Uri.parse(url.orEmpty()))) {
                    BlobDownload.installNameCapture(view)
                    installSettingsAction(view, session, onAppSettings)
                }
            }
            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                if (session.owns(request.url) && request.url.path == "/android/app-settings") {
                    return true
                }
                if (session.owns(request.url)) return false
                if (request.isForMainFrame) openExternalBrowser(request.url, request.hasGesture())
                return true
            }
        }
        webChromeClient = object : WebChromeClient() {
            override fun onCreateWindow(view: WebView, isDialog: Boolean, isUserGesture: Boolean, resultMsg: Message): Boolean {
                val hit = view.hitTestResult
                if (hit.type == WebView.HitTestResult.SRC_ANCHOR_TYPE || hit.type == WebView.HitTestResult.SRC_IMAGE_ANCHOR_TYPE) {
                    val target = hit.extra?.takeIf { it.isNotBlank() }?.let { Uri.parse(it) }
                    if (target != null && !session.owns(target)) openExternalBrowser(target, isUserGesture)
                }
                return false
            }

            override fun onShowFileChooser(view: WebView, callback: ValueCallback<Array<Uri>>, params: FileChooserParams): Boolean {
                fileCallback?.onReceiveValue(null)
                fileCallback = callback
                val types = params.acceptTypes.flatMap { it.split(",") }.map { it.trim() }
                    .filter { it.matches(Regex("[a-zA-Z0-9.+-]+/[a-zA-Z0-9.*+-]+")) }.distinct()
                val picker = Intent(Intent.ACTION_OPEN_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE)
                    .setType(if (types.size == 1) types[0] else "*/*")
                    .putExtra(Intent.EXTRA_ALLOW_MULTIPLE, params.mode == FileChooserParams.MODE_OPEN_MULTIPLE)
                if (types.size > 1) picker.putExtra(Intent.EXTRA_MIME_TYPES, types.toTypedArray())
                chooseFiles.launch(picker)
                return true
            }

            override fun onShowCustomView(view: View, callback: CustomViewCallback) {
                closeFullScreen()
                fullScreen = view
                fullScreenCallback = callback
                (activity.window.decorView as ViewGroup).addView(view, FrameLayout.LayoutParams(-1, -1))
                fullScreenBars = ImmersiveWindow(activity.window)
            }

            override fun onHideCustomView() = closeFullScreen()
        }
        setDownloadListener { url, _, disposition, mime, _ ->
            val type = mime?.takeIf { it.matches(Regex("[a-zA-Z0-9.+-]+/[a-zA-Z0-9.+-]+")) } ?: "application/octet-stream"
            val name = safeName(URLUtil.guessFileName(url, disposition, type))
            if (download != null || blobDownload != null) {
                Toast.makeText(activity, R.string.download_busy, Toast.LENGTH_SHORT).show()
            } else if (session.owns(Uri.parse(url))) {
                download = NativeDownloads.Source(url, RuntimeSession(session.origin,
                    CookieManager.getInstance().getCookie(url).orEmpty()), mime = type)
                evaluateJavascript("window.__termaTakeDownloadName?.(${org.json.JSONObject.quote(url)})") { result ->
                    val suggestion = org.json.JSONArray("[$result]").optString(0).takeIf { it.isNotBlank() && it != "null" }
                    if (download != null && !activity.isDestroyed && !activity.isFinishing) {
                        saveFile.launch(safeName(suggestion ?: name))
                    }
                }
            } else if (url.startsWith("blob:${session.origin}/")) {
                blobDownload = BlobDownload(this, session).also { transfer ->
                    transfer.receive(url, onReady = { file, suggestedName ->
                        blobDownload = null
                        download = NativeDownloads.Source(file = file, mime = type)
                        saveFile.launch(safeName(suggestedName ?: name))
                    }, onError = {
                        blobDownload = null
                        Toast.makeText(activity, R.string.download_failed, Toast.LENGTH_LONG).show()
                    })
                }
            } else {
                Toast.makeText(activity, R.string.download_rejected, Toast.LENGTH_LONG).show()
            }
        }
        loadUrl("${session.origin}/")
    }

    private fun openExternalBrowser(uri: Uri, userGesture: Boolean): Boolean {
        if (!userGesture) return false
        val scheme = uri.scheme?.lowercase()
        if (scheme != "http" && scheme != "https") return false
        if (uri.host.isNullOrBlank()) return false
        val intent = Intent(Intent.ACTION_VIEW, uri).addCategory(Intent.CATEGORY_BROWSABLE)
        if (intent.resolveActivity(activity.packageManager) == null) return false
        return try {
            activity.startActivity(intent)
            true
        } catch (_: ActivityNotFoundException) {
            false
        } catch (_: SecurityException) {
            false
        }
    }

    /** Fixed settings/update actions; no caller-provided URL, credentials, file path or command. */
    private fun installSettingsAction(view: WebView, session: RuntimeSession, open: () -> Unit) {
        settingsPort?.close()
        val channel = view.createWebMessageChannel()
        settingsPort = channel[0]
        val nonce = java.util.UUID.randomUUID().toString()
        channel[0].setWebMessageCallback(object : WebMessagePort.WebMessageCallback() {
            override fun onMessage(port: WebMessagePort, message: WebMessage) {
                if (settingsPort !== port || !session.owns(Uri.parse(view.url.orEmpty()))) return
                if (message.data == "open-settings") open()
                else if (message.data == "install-update") updates.install(session)
            }
        })
        view.evaluateJavascript("""
            (() => {
                const receive = event => {
                    if (event.data !== ${org.json.JSONObject.quote(nonce)} || event.ports.length !== 1) return;
                    window.removeEventListener('message', receive);
                    const port = event.ports[0];
                    window.addEventListener('terma:android-install-update', () => {
                        if (navigator.userActivation.isActive) port.postMessage('install-update');
                    });
                    document.addEventListener('click', event => {
                        const link = event.target instanceof Element ? event.target.closest('a.android-app-settings-link') : null;
                        if (!link || link.getAttribute('href') !== '/android/app-settings') return;
                        event.preventDefault();
                        if (event.isTrusted && navigator.userActivation.isActive) port.postMessage('open-settings');
                    });
                };
                window.addEventListener('message', receive);
            })()
        """.trimIndent()) {
            if (session.owns(Uri.parse(view.url.orEmpty())))
                view.postWebMessage(WebMessage(nonce, arrayOf(channel[1])), Uri.parse(session.origin))
            else channel[0].close()
        }
    }

    fun closeFullScreen() {
        fullScreen?.let { (it.parent as? ViewGroup)?.removeView(it) }
        fullScreen = null
        fullScreenCallback?.onCustomViewHidden()
        fullScreenCallback = null
        fullScreenBars?.close()
        fullScreenBars = null
    }

    fun saveLicenses() {
        if (download != null || blobDownload != null) return
        download = NativeDownloads.Source(mime = "text/plain", assets = listOf(
            "runtime/LICENSE", "runtime/THIRD_PARTY_NOTICES.md", "licenses/Miuix-LICENSE.txt",
            "licenses/Node-LICENSE.txt", "licenses/NDK-NOTICE.txt", "licenses/USB-serial-LICENSE.txt",
            "licenses/FreeRDP-LICENSE.txt", "licenses/FreeRDP-NOTICES.txt", "licenses/OpenSSL-LICENSE.txt"
        ) + x11LicenseFiles("x11-licenses"))
        saveFile.launch("Terma-licenses.txt")
    }

    private fun x11LicenseFiles(directory: String): List<String> =
        activity.assets.list(directory).orEmpty().sorted().flatMap { name ->
            val path = "$directory/$name"
            val children = activity.assets.list(path).orEmpty()
            if (children.isNotEmpty()) x11LicenseFiles(path)
            else if (!name.endsWith(".zip") && !name.endsWith(".json")) listOf(path) else emptyList()
        }

    fun saveX11Source() {
        if (download != null || blobDownload != null) return
        download = NativeDownloads.Source(mime = "application/zip",
            assets = listOf("x11-licenses/corresponding-source.zip"))
        saveFile.launch("Terma-X11-source.zip")
    }

    fun destroy() {
        settingsPort?.close()
        settingsPort = null
        fileCallback?.onReceiveValue(null)
        fileCallback = null
        closeFullScreen()
        blobDownload?.close()
        blobDownload = null
        download?.discard()
        download = null
    }

    private fun safeName(name: String): String = name.substringAfterLast('/').substringAfterLast('\\')
        .replace(Regex("[\\u0000-\\u001f]"), "_").take(180).ifBlank { "Terma-download" }
}
