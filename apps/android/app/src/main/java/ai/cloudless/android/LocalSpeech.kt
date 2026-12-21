package ai.cloudless.android

import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.speech.RecognitionListener
import android.speech.RecognizerIntent
import android.speech.SpeechRecognizer
import android.speech.tts.TextToSpeech
import android.speech.tts.UtteranceProgressListener
import java.util.Locale

/** All session changes run on the main thread. Never fall back to the network recognizer. */
internal class LocalSpeech(private val context: Context, private val report: (String) -> Unit) {
    private val main = Handler(Looper.getMainLooper())
    private var recognizer: SpeechRecognizer? = null
    private var reader: TextToSpeech? = null
    private var session = 0
    private var finished: (() -> Unit)? = null

    fun stop() {
        session++
        recognizer?.destroy()
        recognizer = null
        reader?.stop()
        reader?.shutdown()
        reader = null
        finished?.invoke()
        finished = null
    }

    private fun fail(reason: String) {
        stop()
        report(reason)
    }

    fun listen(onText: (String) -> Unit, onStop: () -> Unit) {
        stop()
        finished = onStop
        val token = session
        val unavailable = "On-device dictation requires Android 12 or later and an installed offline speech language."
        try {
            if (Build.VERSION.SDK_INT < 31 || !SpeechRecognizer.isOnDeviceRecognitionAvailable(context)) {
                return fail(unavailable)
            }
            val local = SpeechRecognizer.createOnDeviceSpeechRecognizer(context)
            recognizer = local
            local.setRecognitionListener(object : RecognitionListener {
                override fun onResults(results: Bundle) {
                    if (session != token) return
                    val text = results.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)?.firstOrNull()
                    if (text.isNullOrBlank()) return fail("No speech detected. Try again.")
                    stop()
                    onText(text)
                }
                override fun onError(error: Int) {
                    if (session == token) fail(if (error == SpeechRecognizer.ERROR_NO_MATCH ||
                        error == SpeechRecognizer.ERROR_SPEECH_TIMEOUT) "No speech detected. Try again." else unavailable)
                }
                override fun onReadyForSpeech(params: Bundle?) {}
                override fun onBeginningOfSpeech() {}
                override fun onRmsChanged(rmsdB: Float) {}
                override fun onBufferReceived(buffer: ByteArray?) {}
                override fun onEndOfSpeech() {}
                override fun onPartialResults(partialResults: Bundle?) {}
                override fun onEvent(eventType: Int, params: Bundle?) {}
            })
            local.startListening(Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH).apply {
                putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
                putExtra(RecognizerIntent.EXTRA_PREFER_OFFLINE, true)
            })
        } catch (_: Exception) {
            fail(unavailable)
        }
    }

    fun read(text: String, onStop: () -> Unit) {
        stop()
        finished = onStop
        val token = session
        val unavailable = "Install an offline voice in Android text-to-speech settings to read replies aloud."
        reader = TextToSpeech(context) { status ->
            main.post {
                if (session != token) return@post
                val tts = reader ?: return@post
                if (status != TextToSpeech.SUCCESS) return@post fail(unavailable)
                val locale = Locale.getDefault()
                val voice = tts.voices.orEmpty().filter {
                    !it.isNetworkConnectionRequired && it.locale.language == locale.language &&
                        TextToSpeech.Engine.KEY_FEATURE_NOT_INSTALLED !in it.features.orEmpty()
                }.maxByOrNull { if (it.locale == locale) 1 else 0 } ?: return@post fail(unavailable)
                if (tts.setVoice(voice) == TextToSpeech.ERROR) return@post fail(unavailable)
                val chunks = documentParts(text, TextToSpeech.getMaxSpeechInputLength())
                tts.setOnUtteranceProgressListener(object : UtteranceProgressListener() {
                    override fun onStart(id: String?) {}
                    override fun onDone(id: String?) {
                        if (id == chunks.lastIndex.toString()) main.post { if (session == token) stop() }
                    }
                    override fun onError(id: String?) {
                        main.post { if (session == token) fail(unavailable) }
                    }
                })
                chunks.forEachIndexed { index, part ->
                    if (tts.speak(part, TextToSpeech.QUEUE_ADD, null, index.toString()) == TextToSpeech.ERROR) {
                        return@post fail(unavailable)
                    }
                }
            }
        }
    }
}
