package com.zmide.terma

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.repeatOnLifecycle
import kotlinx.coroutines.delay
import top.yukonga.miuix.kmp.basic.Text
import top.yukonga.miuix.kmp.basic.TextButton
import top.yukonga.miuix.kmp.theme.MiuixTheme
import java.util.Locale

@Composable
internal fun UsbDevicesScreen(onClose: () -> Unit, providedAccess: NativeUsbAccess? = null) {
    val context = LocalContext.current
    val lifecycleOwner = LocalLifecycleOwner.current
    val access = remember(context, providedAccess) { providedAccess ?: NativeUsbAccess.create(context) }
    val state by access.state.collectAsStateWithLifecycle()
    DisposableEffect(access, lifecycleOwner) {
        val observer = LifecycleEventObserver { _, event ->
            if (event == Lifecycle.Event.ON_RESUME) access.refresh()
        }
        lifecycleOwner.lifecycle.addObserver(observer)
        onDispose { lifecycleOwner.lifecycle.removeObserver(observer); access.close() }
    }
    LaunchedEffect(access, lifecycleOwner, state.pendingId) {
        if (state.pendingId != null) lifecycleOwner.lifecycle.repeatOnLifecycle(Lifecycle.State.RESUMED) {
            while (true) { delay(1000); access.refresh() }
        }
    }
    BackHandler(onBack = onClose)
    Column(Modifier.fillMaxSize().background(MiuixTheme.colorScheme.background).padding(horizontal = 16.dp)) {
        Row(Modifier.fillMaxWidth().heightIn(min = 48.dp), verticalAlignment = Alignment.CenterVertically) {
            TextButton(stringResource(R.string.folder_up), onClick = onClose, cornerRadius = 8.dp)
            Text(stringResource(R.string.usb_devices_title), fontSize = 18.sp,
                modifier = Modifier.weight(1f).padding(horizontal = 8.dp))
            TextButton(stringResource(R.string.folder_refresh), onClick = access::refresh, cornerRadius = 8.dp)
        }
        Box(Modifier.fillMaxWidth().height(1.dp).background(MiuixTheme.colorScheme.outline))
        LazyColumn(Modifier.weight(1f)) {
            item {
                Text(stringResource(R.string.usb_devices_hint), fontSize = 13.sp,
                    modifier = Modifier.padding(vertical = 12.dp))
                Text(stringResource(R.string.usb_serial_pending), fontSize = 13.sp,
                    modifier = Modifier.padding(bottom = 12.dp))
                if (!state.supported) Text(stringResource(R.string.usb_host_unavailable))
                else if (state.failed) Text(stringResource(R.string.usb_devices_failed))
                else if (state.devices.isEmpty()) Text(stringResource(R.string.usb_devices_empty))
                val event = when (state.event) {
                    NativeUsbAccess.Event.ALLOWED -> R.string.usb_permission_allowed
                    NativeUsbAccess.Event.DENIED -> R.string.usb_permission_denied
                    NativeUsbAccess.Event.DETACHED -> R.string.usb_device_detached
                    NativeUsbAccess.Event.TIMED_OUT -> R.string.usb_permission_timeout
                    NativeUsbAccess.Event.FAILED -> null // The list failure is already shown above.
                    NativeUsbAccess.Event.NONE -> null
                }
                if (event != null) Text(stringResource(event), modifier = Modifier.padding(vertical = 8.dp))
            }
            items(state.devices, key = { it.id }) { device ->
                Column(Modifier.fillMaxWidth().padding(vertical = 12.dp)) {
                    Text(device.label.ifEmpty { stringResource(R.string.usb_device_unnamed) }, fontSize = 16.sp)
                    Text(String.format(Locale.ROOT, "%04X:%04X", device.vendorId, device.productId), fontSize = 13.sp)
                    Text(device.serial?.let {
                        stringResource(R.string.usb_serial_recognized, it.driver, it.ports)
                    } ?: stringResource(R.string.usb_serial_unrecognized), fontSize = 13.sp)
                    Text(stringResource(if (device.permitted) R.string.usb_permission_allowed
                        else R.string.usb_permission_required), fontSize = 13.sp)
                    if (!device.permitted) TextButton(
                        stringResource(if (device.id == state.pendingId) R.string.usb_permission_wait
                            else R.string.usb_permission_authorize),
                        enabled = !state.failed && state.pendingId == null,
                        modifier = Modifier.fillMaxWidth(), cornerRadius = 8.dp,
                        onClick = { access.authorize(device.id) })
                }
                Box(Modifier.fillMaxWidth().height(1.dp).background(MiuixTheme.colorScheme.outline))
            }
        }
    }
}
