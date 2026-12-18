package com.zmide.terma

import android.net.Uri
import android.util.Base64
import android.util.Log
import android.webkit.WebMessage
import android.webkit.WebMessagePort
import android.webkit.WebView
import kotlinx.coroutines.*
import org.json.JSONObject
import java.io.BufferedOutputStream
import java.io.File
import java.util.UUID

/** One-use, bounded export channel delivered only to the exact local top-level origin. */
class BlobDownload(private val view: WebView, private val session: RuntimeSession) {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private var port: WebMessagePort? = null
    private var temporary: File? = null
    private var output: BufferedOutputStream? = null
    private var expected = -1L
    private var received = 0L
    private var finished = false

    fun receive(url: String, onReady: (File, String?) -> Unit, onError: () -> Unit) {
        require(url.startsWith("blob:${session.origin}/"))
        val nonce = UUID.randomUUID().toString()
        val channel = view.createWebMessageChannel()
        var suggestedName: String? = null
        port = channel[0]
        val deadline = scope.launch { delay(30000); fail(onError) }
        channel[0].setWebMessageCallback(object : WebMessagePort.WebMessageCallback() {
            override fun onMessage(messagePort: WebMessagePort, message: WebMessage) {
                if (finished) return
                try {
                    val text = checkNotNull(message.data)
                    check(text.length <= 100000)
                    val data = JSONObject(text)
                    when (data.getString("kind")) {
                        "start" -> {
                            check(expected == -1L)
                            expected = data.getLong("size")
                            check(expected in 0..MAX_BYTES)
                            suggestedName = data.optString("name").takeIf { it.isNotBlank() }?.take(180)
                            temporary = File.createTempFile("terma-export-", ".tmp", view.context.cacheDir)
                            output = temporary!!.outputStream().buffered()
                            messagePort.postMessage(WebMessage("next"))
                        }
                        "chunk" -> {
                            check(expected >= 0 && data.getLong("offset") == received)
                            val bytes = Base64.decode(data.getString("data"), Base64.NO_WRAP)
                            check(bytes.isNotEmpty() && bytes.size <= 49152 && received + bytes.size <= expected)
                            output!!.write(bytes)
                            received += bytes.size
                            messagePort.postMessage(WebMessage("next"))
                        }
                        "done" -> {
                            check(expected >= 0 && received == expected)
                            output!!.close()
                            output = null
                            val ready = checkNotNull(temporary)
                            temporary = null
                            finished = true
                            deadline.cancel()
                            messagePort.close()
                            port = null
                            onReady(ready, suggestedName)
                        }
                        else -> error("Export failed")
                    }
                } catch (error: Exception) {
                    Log.w("TermaDownloads", "Export channel failed", error)
                    fail(onError)
                }
            }
        })
        // Start fetching immediately, before the page revokes its short-lived blob URL.
        val script = """
            (() => {
              const blob = fetch(${JSONObject.quote(url)}).then(r => {if (!r.ok) throw Error(); return r.blob()});
              blob.catch(() => {});
              const receive = async event => {
                if (event.data !== ${JSONObject.quote(nonce)} || event.ports.length !== 1) return;
                window.removeEventListener('message', receive);
                const port = event.ports[0];
                try {
                  const file = await blob;
                  if (file.size > $MAX_BYTES) throw Error();
                  let offset = 0;
                  port.onmessage = async message => {
                    if (message.data !== 'next') return;
                    try {
                      if (offset === file.size) {port.postMessage(JSON.stringify({kind:'done'})); port.close(); return;}
                      const bytes = new Uint8Array(await file.slice(offset, offset + 49152).arrayBuffer());
                      let text = ''; for (const byte of bytes) text += String.fromCharCode(byte);
                      port.postMessage(JSON.stringify({kind:'chunk',offset,data:btoa(text)}));
                      offset += bytes.length;
                    } catch {port.postMessage(JSON.stringify({kind:'error'})); port.close();}
                  };
                  const name = window.__termaTakeDownloadName?.(${JSONObject.quote(url)});
                  port.postMessage(JSON.stringify({kind:'start',size:file.size,name}));
                } catch {port.postMessage(JSON.stringify({kind:'error'})); port.close();}
              };
              window.addEventListener('message', receive);
              setTimeout(() => window.removeEventListener('message', receive), 30000);
            })();
        """.trimIndent()
        view.evaluateJavascript(script) {
            if (!finished && session.owns(Uri.parse(view.url.orEmpty()))) {
                view.postWebMessage(WebMessage(nonce, arrayOf(channel[1])), Uri.parse(session.origin))
            } else {
                channel[1].close()
                fail(onError)
            }
        }
    }

    private fun fail(onError: () -> Unit) {
        if (finished) return
        close()
        onError()
    }

    fun close() {
        finished = true
        scope.cancel()
        port?.close()
        port = null
        output?.close()
        output = null
        temporary?.let { if (it.exists() && !it.delete()) Log.w("TermaDownloads", "Could not remove staged export") }
        temporary = null
    }

    companion object {
        private const val MAX_BYTES = 16L * 1024 * 1024

        /** Preserve HTML download names even when the page removes the anchor immediately. */
        fun installNameCapture(view: WebView) {
            view.evaluateJavascript("""
                (() => {
                  if (window.__termaTakeDownloadName) return;
                  const names = new Map();
                  Object.defineProperty(window, '__termaTakeDownloadName', {value:url => {
                    const name = names.get(url); names.delete(url); return name;
                  }});
                  document.addEventListener('click', event => {
                    const link = event.target?.closest?.('a[download]');
                    if (!link || !(link.href.startsWith('blob:' + location.origin + '/') || link.href.startsWith(location.origin + '/'))) return;
                    names.set(link.href, link.download.slice(0,180));
                    if (names.size > 16) names.delete(names.keys().next().value);
                  }, true);
                })();
            """.trimIndent(), null)
        }
    }
}
