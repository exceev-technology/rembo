package com.exceev.rembo

import android.media.MediaPlayer
import io.flutter.embedding.android.FlutterActivity
import io.flutter.embedding.engine.FlutterEngine
import io.flutter.plugin.common.MethodChannel
import java.io.File

class MainActivity : FlutterActivity() {
    private var chatPlayer: MediaPlayer? = null
    private var chatAudio: File? = null

    override fun configureFlutterEngine(flutterEngine: FlutterEngine) {
        super.configureFlutterEngine(flutterEngine)
        MethodChannel(flutterEngine.dartExecutor.binaryMessenger, "rembo/chat_audio")
            .setMethodCallHandler { call, result ->
                when (call.method) {
                    "play" -> {
                        val bytes = call.arguments as? ByteArray
                        if (bytes == null || bytes.size !in 44..(2 * 1024 * 1024)) {
                            result.error("audio", "Invalid WAV", null)
                        } else {
                            try {
                                releaseChatAudio()
                                val file = File.createTempFile("rembo-chat-", ".wav", cacheDir)
                                chatAudio = file
                                file.writeBytes(bytes)
                                val player = MediaPlayer()
                                chatPlayer = player
                                player.setDataSource(file.absolutePath)
                                player.setOnCompletionListener {
                                    if (chatPlayer === it) releaseChatAudio()
                                }
                                player.setOnErrorListener { failed, _, _ ->
                                    if (chatPlayer === failed) releaseChatAudio()
                                    true
                                }
                                player.prepare()
                                player.start()
                                result.success(null)
                            } catch (_: Exception) {
                                releaseChatAudio()
                                result.error("audio", "Playback failed", null)
                            }
                        }
                    }
                    "stop" -> {
                        releaseChatAudio()
                        result.success(null)
                    }
                    else -> result.notImplemented()
                }
            }
    }

    override fun onDestroy() {
        releaseChatAudio()
        super.onDestroy()
    }

    private fun releaseChatAudio() {
        chatPlayer?.release()
        chatPlayer = null
        chatAudio?.delete()
        chatAudio = null
    }
}
