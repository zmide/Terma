package com.zmide.terma

import android.Manifest
import android.content.Intent
import android.os.Build
import android.os.Bundle
import android.net.ConnectivityManager
import android.net.Network
import android.net.Uri
import android.os.SystemClock
import android.webkit.CookieManager
import android.webkit.WebView
import androidx.activity.ComponentActivity
import androidx.activity.compose.BackHandler
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import top.yukonga.miuix.kmp.basic.Scaffold
import top.yukonga.miuix.kmp.basic.Text
import top.yukonga.miuix.kmp.basic.TextButton
import top.yukonga.miuix.kmp.theme.MiuixTheme
import top.yukonga.miuix.kmp.theme.darkColorScheme
import top.yukonga.miuix.kmp.theme.lightColorScheme
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withTimeoutOrNull
import kotlin.coroutines.resume

class MainActivity : ComponentActivity() {
    private var browser by mutableStateOf<WebView?>(null)
    private var shareOpen by mutableStateOf(false)
    private var sharedFiles by mutableStateOf<NativeSharedFiles?>(null)
    private var resumed by mutableStateOf(false)
    private lateinit var webCapabilities: WebCapabilities
    private lateinit var x11Workspace: X11Workspace
    private var networkCallback: ConnectivityManager.NetworkCallback? = null
    private var lastNetworkSignalAt = -NETWORK_SIGNAL_DEBOUNCE_MS
    private val notificationPermission = registerForActivityResult(ActivityResultContracts.RequestPermission()) {}

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        webCapabilities = WebCapabilities(this)
        x11Workspace = X11Workspace(this)
        receiveShare(intent)
        startForegroundService(Intent(this, RuntimeService::class.java))
        if (Build.VERSION.SDK_INT >= 33) notificationPermission.launch(Manifest.permission.POST_NOTIFICATIONS)
        setContent {
            val dark = isSystemInDarkTheme()
            MiuixTheme(colors = if (dark) darkColorScheme() else lightColorScheme()) {
                val runtime by RuntimeService.state.collectAsStateWithLifecycle()
                val rdp by NodeRdpLaunch.current.collectAsStateWithLifecycle()
                val xdmcp by NodeXdmcpLaunch.current.collectAsStateWithLifecycle()
                val xdmcpPhase = xdmcp?.state?.collectAsStateWithLifecycle()?.value?.phase
                val x11 by x11Workspace.session.collectAsStateWithLifecycle()
                var showX11 by remember { mutableStateOf(false) }
                var showXdmcp by remember(xdmcp) { mutableStateOf(true) }
                LaunchedEffect(rdp) { if (rdp != null) webCapabilities.closeFullScreen() }
                LaunchedEffect(xdmcp, xdmcpPhase) {
                    if (xdmcp != null && xdmcpPhase != NodeXdmcpLaunch.Phase.AUTHENTICATING) {
                        webCapabilities.closeFullScreen(); showXdmcp = true
                    }
                }
                var settings by remember { mutableStateOf(false) }
                var files by remember { mutableStateOf(false) }
                var baselines by remember { mutableStateOf(false) }
                var schedules by remember { mutableStateOf(false) }
                var usbDevices by remember { mutableStateOf(false) }
                var nativeExitGuard by remember { mutableStateOf<NativeExitGuard?>(null) }
                val registerNativeExit = remember { { guard: NativeExitGuard? -> nativeExitGuard = guard } }
                var workspaceFiles by remember { mutableStateOf<String?>(null) }
                var authenticated by remember { mutableStateOf<RuntimeSession?>(null) }
                var startupFailure by remember { mutableStateOf<WorkspaceStartupFailure?>(null) }
                var workspaceAttempt by remember { mutableIntStateOf(0) }
                val ready = (runtime as? RuntimeState.Ready)?.session
                LaunchedEffect(resumed, authenticated, runtime, settings, files, baselines, schedules, usbDevices, shareOpen, rdp, showX11, xdmcp) {
                    NodeRdpLaunch.workspace(this@MainActivity, resumed && authenticated != null && runtime is RuntimeState.Ready
                        && !settings && !files && !baselines && !schedules && !usbDevices && !shareOpen && rdp == null && !showX11 && xdmcp == null)
                }
                SideEffect {
                    NodeXdmcpLaunch.workspace(this@MainActivity, applicationContext, resumed && authenticated != null &&
                        runtime is RuntimeState.Ready && !settings && !files && !baselines && !schedules &&
                        !usbDevices && !shareOpen && rdp == null && !showX11 && (xdmcp != null || x11 == null))
                    x11Workspace.access(if (resumed && authenticated != null && runtime is RuntimeState.Ready &&
                        !settings && !files && !baselines && !schedules && !usbDevices && !shareOpen && rdp == null && xdmcp == null)
                        authenticated else null)
                }
                LaunchedEffect(ready, workspaceAttempt) {
                    authenticated = null
                    startupFailure = null
                    if (ready != null) {
                        startupFailure = prepareWebWorkspace(
                            providerVersion = { WebView.getCurrentWebViewPackage()?.versionName },
                            installCookie = {
                                val cookies = CookieManager.getInstance()
                                cookies.setAcceptCookie(true)
                                val accepted = installWorkspaceCookie(submit = { callback ->
                                    cookies.setCookie(ready.origin, ready.cookie, callback)
                                })
                                if (accepted) cookies.flush()
                                accepted
                            },
                            createBrowser = {
                                if (browser == null) browser = webCapabilities.createWebView(this@MainActivity, ready) {
                                    settings = true
                                }
                            },
                            awaitForeground = {
                                snapshotFlow {
                                    resumed && !settings && !files && !baselines && !schedules &&
                                        !usbDevices && !shareOpen && rdp == null && !showX11
                                }.first { it }
                            }
                        )
                        if (startupFailure == null) authenticated = ready
                    }
                }
                LaunchedEffect(workspaceFiles, files, settings, baselines, schedules, usbDevices, shareOpen, browser) {
                    val path = workspaceFiles
                    val view = browser
                    if (path != null && !files && !settings && !baselines && !schedules && !usbDevices && !shareOpen && view != null) {
                        val opened = withTimeoutOrNull(20000) {
                            while (true) {
                                val handled = suspendCancellableCoroutine<Boolean> { continuation ->
                                    view.evaluateJavascript("(()=>{if(document.documentElement.dataset.termaAndroidWorkspaceReady!=='true')return false;" +
                                        "window.dispatchEvent(new CustomEvent('terma:android-open-files'," +
                                        "{detail:" + org.json.JSONObject.quote(path) + "}));return true})()") { result ->
                                        if (continuation.isActive) continuation.resume(result == "true")
                                    }
                                }
                                if (handled) break
                                delay(250)
                            }
                            true
                        }
                        if (opened != true) android.widget.Toast.makeText(this@MainActivity,
                            R.string.share_receive_open_failed, android.widget.Toast.LENGTH_LONG).show()
                        workspaceFiles = null
                    }
                }
                BackHandler {
                    when {
                        webCapabilities.isFullScreen -> webCapabilities.closeFullScreen()
                        shareOpen -> closeShare()
                        usbDevices -> usbDevices = false
                        baselines -> baselines = false
                        schedules -> schedules = false
                        files -> files = false
                        settings -> settings = false
                        browser?.canGoBack() == true -> browser?.goBack()
                        else -> moveTaskToBack(true)
                    }
                }
                CompositionLocalProvider(LocalNativeExitGuard provides registerNativeExit) {
                if (rdp != null) {
                    key(rdp) { RdpLaunchScreen(requireNotNull(rdp)) }
                } else if (xdmcp != null && showXdmcp && xdmcpPhase != NodeXdmcpLaunch.Phase.AUTHENTICATING) {
                    key(xdmcp) { XdmcpLaunchScreen(requireNotNull(xdmcp), onWorkspace = { showXdmcp = false }) }
                } else if (showX11 && x11 != null) {
                    key(x11) { X11Screen(requireNotNull(x11), onWorkspace = { showX11 = false },
                        onStop = { showX11 = false; x11Workspace.stop() }) }
                } else {
                Scaffold(contentWindowInsets = WindowInsets(0)) { padding ->
                    Column(Modifier.fillMaxSize().padding(padding).safeDrawingPadding().imePadding()) {
                        if (xdmcpPhase == NodeXdmcpLaunch.Phase.AUTHENTICATING) {
                            Row(Modifier.fillMaxWidth().padding(horizontal = 8.dp), verticalAlignment = Alignment.CenterVertically) {
                                Text(stringResource(R.string.xdmcp_authenticating), fontSize = 12.sp, modifier = Modifier.weight(1f))
                                TextButton(stringResource(R.string.rdp_cancel),
                                    onClick = { xdmcp?.let(NodeXdmcpLaunch::dismiss) }, cornerRadius = 8.dp)
                            }
                        }
                        Box(Modifier.weight(1f)) {
                            if (authenticated != null && runtime !is RuntimeState.Failed) {
                                if (!settings && !files && !baselines && !schedules && !usbDevices && !shareOpen) {
                                    AndroidView(
                                        modifier = Modifier.fillMaxSize(),
                                        // Detach the interop container while a native page owns input.
                                        // Reuse the WebView so returning preserves the workspace and sessions.
                                        factory = { requireNotNull(browser) }
                                    )
                                }
                            } else {
                                Startup(runtime, startupFailure, onRetry = {
                                    // Provider recovery does not require restarting Node or an
                                    // inexact alarm, which Android may defer while in the background.
                                    when (startupFailure) {
                                        WorkspaceStartupFailure.PROVIDER -> recreate()
                                        WorkspaceStartupFailure.INITIALIZATION -> workspaceAttempt++
                                        null -> restart()
                                    }
                                })
                            }
                            if (settings) {
                                AppSettings(
                                    modifier = Modifier.fillMaxSize().background(MiuixTheme.colorScheme.background),
                                    runtime = runtime,
                                    onLicenses = { webCapabilities.saveLicenses() },
                                    onX11Source = { webCapabilities.saveX11Source() },
                                    onFiles = { files = true; settings = false },
                                    onBaselines = { baselines = true; settings = false },
                                    onSchedules = { schedules = true; settings = false },
                                    onWorkspaceSettings = {
                                        settings = false
                                        browser?.evaluateJavascript(
                                            "window.dispatchEvent(new CustomEvent('terma:android-workspace-setting',{detail:'general'}))", null)
                                    },
                                    onLanguage = {
                                        settings = false
                                        browser?.evaluateJavascript("window.dispatchEvent(new CustomEvent('terma:android-workspace-setting',{detail:'language'}))", null)
                                    },
                                    onTheme = {
                                        settings = false
                                        browser?.evaluateJavascript("window.dispatchEvent(new CustomEvent('terma:android-workspace-setting',{detail:'theme'}))", null)
                                    },
                                    onReload = { browser?.reload(); settings = false },
                                    onUpdates = {
                                        settings = false
                                        browser?.evaluateJavascript("window.dispatchEvent(new CustomEvent('terma:android-workspace-setting',{detail:'about'}))", null)
                                    },
                                    onExit = {
                                        finishAndRemoveTask()
                                        startService(Intent(this@MainActivity, RuntimeService::class.java)
                                            .setAction(RuntimeService.ACTION_STOP))
                                    }
                                )
                            }
                            // Ready already holds a native-authenticated session. Native
                            // file/share actions do not depend on WebView cookie installation.
                            if (files) FolderBrowser(ready, onClose = { files = false }, onWorkspace = {
                                workspaceFiles = it
                                files = false
                            })
                            if (baselines) SftpBaselineScreen(onClose = { baselines = false; settings = true })
                            if (schedules) SftpSchedulesScreen(
                                onClose = { schedules = false; settings = true }, session = ready)
                            if (usbDevices) UsbDevicesScreen(onClose = { usbDevices = false; settings = true })
                            if (shareOpen) {
                                SharedFilesScreen(sharedFiles, ready, onClose = { closeShare() }, onWorkspace = {
                                    workspaceFiles = it
                                    files = false
                                    settings = false
                                    baselines = false
                                    schedules = false
                                    usbDevices = false
                                    closeShare()
                                })
                            }
                        }
                    }
                }
                }
                }
            }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        if (intent.action in listOf(Intent.ACTION_SEND, Intent.ACTION_SEND_MULTIPLE) &&
            WorkspaceFileImports.state.value.active) {
            android.widget.Toast.makeText(this, R.string.share_receive_busy, android.widget.Toast.LENGTH_LONG).show()
            return
        }
        setIntent(intent)
        receiveShare(intent)
    }

    override fun onStart() {
        super.onStart()
        if (networkCallback != null) return
        val connectivity = getSystemService(ConnectivityManager::class.java)
        val callback = object : ConnectivityManager.NetworkCallback() {
            override fun onAvailable(network: Network) {
                runOnUiThread {
                    val view = browser ?: return@runOnUiThread
                    if (networkCallback !== this || isFinishing || isDestroyed) return@runOnUiThread
                    val session = (RuntimeService.state.value as? RuntimeState.Ready)?.session ?: return@runOnUiThread
                    if (!session.owns(Uri.parse(view.url ?: ""))) return@runOnUiThread
                    val now = SystemClock.elapsedRealtime()
                    if (now - lastNetworkSignalAt < NETWORK_SIGNAL_DEBOUNCE_MS) return@runOnUiThread
                    lastNetworkSignalAt = now
                    view.evaluateJavascript(
                        "window.dispatchEvent(new Event('terma:android-network-available'))", null)
                }
            }
        }
        connectivity.registerDefaultNetworkCallback(callback)
        networkCallback = callback
    }

    override fun onStop() {
        resumed = false
        NodeRdpLaunch.foreground(this, false)
        NodeXdmcpLaunch.foreground(this, false)
        x11Workspace.access(null)
        networkCallback?.let { callback ->
            getSystemService(ConnectivityManager::class.java).unregisterNetworkCallback(callback)
            networkCallback = null
        }
        super.onStop()
    }

    private fun receiveShare(intent: Intent) {
        if (intent.action !in listOf(Intent.ACTION_SEND, Intent.ACTION_SEND_MULTIPLE)) return
        sharedFiles = try { NativeSharedFiles.fromIntent(this, intent) }
        catch (_: IllegalArgumentException) { null }
        catch (_: android.os.BadParcelableException) { null }
        catch (_: ClassCastException) { null }
        shareOpen = true
    }

    private fun closeShare() {
        shareOpen = false
        sharedFiles = null
        if (intent.action in listOf(Intent.ACTION_SEND, Intent.ACTION_SEND_MULTIPLE))
            setIntent(Intent(this, MainActivity::class.java))
    }

    private fun restart() {
        val launch = Intent(this, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TASK)
        val pending = android.app.PendingIntent.getActivity(this, 2, launch,
            android.app.PendingIntent.FLAG_CANCEL_CURRENT or android.app.PendingIntent.FLAG_IMMUTABLE)
        getSystemService(android.app.AlarmManager::class.java)
            .set(android.app.AlarmManager.ELAPSED_REALTIME, android.os.SystemClock.elapsedRealtime() + 1000, pending)
        finishAndRemoveTask()
        startService(Intent(this, RuntimeService::class.java).setAction(RuntimeService.ACTION_STOP))
    }

    override fun onResume() {
        super.onResume()
        webCapabilities.resume()
        NodeRdpLaunch.foreground(this, true)
        NodeXdmcpLaunch.foreground(this, true)
        resumed = true
        startService(Intent(this, RuntimeService::class.java).setAction(RuntimeService.ACTION_REFRESH))
    }

    override fun onDestroy() {
        NodeRdpLaunch.detach(this)
        NodeXdmcpLaunch.detach(this)
        x11Workspace.close()
        webCapabilities.destroy()
        browser?.destroy()
        super.onDestroy()
    }

    companion object {
        private const val NETWORK_SIGNAL_DEBOUNCE_MS = 1500L
    }
}

@Composable
internal fun Startup(state: RuntimeState, failure: WorkspaceStartupFailure?, onRetry: () -> Unit) {
    val failed = state is RuntimeState.Failed || failure != null
    Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(28.dp),
        Arrangement.Center, Alignment.CenterHorizontally) {
        Image(painterResource(R.drawable.terma_icon), null, Modifier.size(72.dp))
        Spacer(Modifier.height(20.dp))
        Text(stringResource(if (failed) R.string.start_failed else R.string.start_title), fontSize = 23.sp)
        Spacer(Modifier.height(12.dp))
        Text(stringResource(when {
            failure == WorkspaceStartupFailure.PROVIDER -> R.string.webview_unavailable
            failure == WorkspaceStartupFailure.INITIALIZATION -> R.string.workspace_initialization_failed
            failed -> R.string.start_failed_detail
            else -> R.string.start_detail
        }), fontSize = 14.sp)
        if (failed) {
            Spacer(Modifier.height(20.dp))
            TextButton(stringResource(if (failure == WorkspaceStartupFailure.INITIALIZATION)
                R.string.retry_workspace else R.string.restart_app), onClick = onRetry, cornerRadius = 8.dp)
        }
    }
}
