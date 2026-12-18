package com.zmide.terma

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import top.yukonga.miuix.kmp.basic.Text
import top.yukonga.miuix.kmp.basic.TextButton
import top.yukonga.miuix.kmp.theme.MiuixTheme

/** Native consent precedes SSH authentication and exclusive display authorization. */
@Composable
internal fun XdmcpLaunchScreen(launch: NodeXdmcpLaunch.Launch, onWorkspace: () -> Unit) {
    val state by launch.state.collectAsStateWithLifecycle()
    val display by launch.display.collectAsStateWithLifecycle()
    fun close() = NodeXdmcpLaunch.dismiss(launch)
    if (state.phase in setOf(NodeXdmcpLaunch.Phase.READY, NodeXdmcpLaunch.Phase.RUNNING) && display != null) {
        X11Screen(requireNotNull(display), onWorkspace, ::close, title = "XDMCP",
            initiallyFullscreen = launch.target.windowMode == "fullscreen",
            stopLabel = stringResource(R.string.xdmcp_stop), helpMessage = stringResource(R.string.xdmcp_help),
            readyMessage = stringResource(if (state.phase == NodeXdmcpLaunch.Phase.RUNNING)
                R.string.xdmcp_connected else R.string.xdmcp_connecting))
        return
    }
    BackHandler(onBack = ::close)
    Column(Modifier.fillMaxSize().background(MiuixTheme.colorScheme.background)
        .safeDrawingPadding().imePadding()) {
        Row(Modifier.fillMaxWidth().heightIn(min = 48.dp).padding(horizontal = 8.dp),
            verticalAlignment = Alignment.CenterVertically) {
            Text(stringResource(R.string.xdmcp_open), fontSize = 18.sp, modifier = Modifier.weight(1f))
            TextButton(stringResource(R.string.rdp_cancel), onClick = ::close, cornerRadius = 8.dp)
        }
        Box(Modifier.fillMaxWidth().height(1.dp).background(MiuixTheme.colorScheme.outline))
        Column(Modifier.weight(1f).verticalScroll(rememberScrollState()).padding(16.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp)) {
            Text(launch.target.name)
            Text(stringResource(R.string.xdmcp_target, launch.target.host, launch.target.port), fontSize = 14.sp)
            Text(stringResource(R.string.xdmcp_ssh_target, launch.target.sshName, launch.target.username,
                launch.target.sshHost, launch.target.sshPort), fontSize = 14.sp)
            Text(stringResource(R.string.xdmcp_display_size, launch.target.geometry.width, launch.target.geometry.height), fontSize = 14.sp)
            when (state.phase) {
                NodeXdmcpLaunch.Phase.CONFIRM -> {
                    Text(stringResource(R.string.xdmcp_confirm_details), fontSize = 14.sp)
                    Text(stringResource(R.string.xdmcp_query_limitations), fontSize = 14.sp)
                    TextButton(stringResource(R.string.rdp_connect), onClick = { launch.confirm() },
                        modifier = Modifier.fillMaxWidth(), cornerRadius = 8.dp)
                }
                NodeXdmcpLaunch.Phase.AUTHENTICATING -> {
                    Text(stringResource(R.string.xdmcp_authenticating))
                    TextButton(stringResource(R.string.workspace), onClick = onWorkspace, cornerRadius = 8.dp)
                }
                NodeXdmcpLaunch.Phase.STARTING -> Text(stringResource(R.string.xdmcp_preparing))
                NodeXdmcpLaunch.Phase.CLOSED -> Text(stringResource(when (state.result) {
                    NodeXdmcpLaunch.Result.STOPPED -> R.string.xdmcp_stopped
                    NodeXdmcpLaunch.Result.ENDED -> R.string.xdmcp_ended
                    NodeXdmcpLaunch.Result.FAILED -> R.string.xdmcp_failed
                    NodeXdmcpLaunch.Result.TIMEOUT -> R.string.xdmcp_timeout
                    NodeXdmcpLaunch.Result.BACKGROUND -> R.string.xdmcp_background
                }))
                else -> Unit
            }
        }
    }
}
