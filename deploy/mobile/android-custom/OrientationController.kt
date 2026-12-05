package jsoneri.redviewer.mobile

import android.app.Activity
import android.content.pm.ActivityInfo
import android.util.Log

object OrientationController {
  private const val TAG = "OrientationController"

  /**
   * Applies one of the three reader orientation modes and returns the orientation the window
   * actually ended up with.
   *
   * The read-back is the point of this function. From Android 16 (API 36) on, an app targeting
   * 36 has its orientation requests ignored on displays whose smallest width is at least
   * 600dp: `setRequestedOrientation` does nothing without throwing, and
   * `getRequestedOrientation` keeps reporting the previous value. Reading the value back here
   * — inside the same call, not from the WebView — is the only way to tell "locked" from
   * "silently ignored", so the result is handed back through Rust for the front end to compare
   * against the requested mode.
   */
  @JvmStatic
  fun apply(activity: Activity, mode: Int): Int {
    val requested = normalize(mode)
    try {
      activity.requestedOrientation = requested
    } catch (e: Exception) {
      Log.e(TAG, "Failed to request orientation $requested", e)
    }
    return activity.requestedOrientation
  }

  /**
   * Maps the wire value sent by Rust onto a known `ActivityInfo.SCREEN_ORIENTATION_*` constant.
   * Anything else falls back to `SCREEN_ORIENTATION_UNSPECIFIED` (-1), which is the `follow`
   * behaviour, so a stale or unknown setting can never trap the user in a locked window.
   */
  private fun normalize(mode: Int): Int = when (mode) {
    ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED,
    ActivityInfo.SCREEN_ORIENTATION_SENSOR_PORTRAIT,
    ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE -> mode
    else -> {
      Log.w(TAG, "Unknown orientation mode $mode, falling back to follow")
      ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED
    }
  }
}