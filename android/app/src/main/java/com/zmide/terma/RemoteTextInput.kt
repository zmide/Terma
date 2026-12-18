package com.zmide.terma

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import top.yukonga.miuix.kmp.basic.TextButton
import top.yukonga.miuix.kmp.basic.TextField

/** Explicit, bounded composition shared by native remote displays; callers own draft lifetime. */
@Composable
internal fun RemoteTextInput(text: String, onChange: (String) -> Unit, onSend: () -> Unit) {
    Row(Modifier.fillMaxWidth().padding(8.dp), verticalAlignment = Alignment.CenterVertically) {
        TextField(value = text, onValueChange = { if (it.length <= 256) onChange(it) },
            label = stringResource(R.string.rdp_text), modifier = Modifier.weight(1f), singleLine = true,
            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password))
        TextButton(stringResource(R.string.rdp_send), enabled = text.isNotEmpty(), cornerRadius = 8.dp,
            onClick = onSend)
    }
}

/** Validate the entire draft before any remote side effect. Supplementary scalars remain intact. */
internal fun remoteTextCodePoints(value: String): IntArray? {
    if (value.isEmpty() || value.length > 256 || value.contains('\u0000')) return null
    var index = 0
    while (index < value.length) {
        val char = value[index++]
        if (Character.isHighSurrogate(char)) {
            if (index == value.length || !Character.isLowSurrogate(value[index++])) return null
        } else if (Character.isLowSurrogate(char)) return null
    }
    return value.codePoints().toArray()
}
