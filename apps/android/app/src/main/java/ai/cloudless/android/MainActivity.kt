package ai.cloudless.android

import android.graphics.Color
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.SystemBarStyle
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.viewModels
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import ai.cloudless.android.ui.ChatScreen
import ai.cloudless.android.ui.CloudlessTheme
import ai.cloudless.android.ui.usesDarkAppearance

class MainActivity : ComponentActivity() {
    private val viewModel: CloudlessViewModel by viewModels()

    override fun onStop() {
        viewModel.stopSpeech()
        super.onStop()
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        setContent {
            val uiState by viewModel.state.collectAsState()
            val dark = usesDarkAppearance(uiState.settings.appearance, isSystemInDarkTheme())
            // The clock and icons in the system bars follow the app's own appearance. Left to the
            // phone, they are white on Daylight when the phone is dark, and dark on Twilight when it is light.
            DisposableEffect(dark) {
                val style = if (dark) SystemBarStyle.dark(Color.TRANSPARENT) else SystemBarStyle.light(Color.TRANSPARENT, Color.TRANSPARENT)
                enableEdgeToEdge(statusBarStyle = style, navigationBarStyle = style)
                onDispose {}
            }
            CloudlessTheme(preference = uiState.settings.appearance) {
                ChatScreen(state = uiState, vm = viewModel)
            }
        }
    }
}
