package com.zmide.terma

import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.runtime.Composable

/** Isolated Compose host used only by the native policy UI verification suite. */
class SftpScheduleTestActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val body = checkNotNull(content) { "Test content was not provided" }
        setContent { body() }
    }

    companion object {
        var content: (@Composable () -> Unit)? = null
    }
}
