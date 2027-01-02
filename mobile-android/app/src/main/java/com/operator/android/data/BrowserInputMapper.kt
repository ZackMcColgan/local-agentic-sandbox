package com.operator.android.data

import org.json.JSONObject
import kotlin.math.roundToInt

/** Mobile gesture mode on the live browser viewport during owner takeover. */
enum class BrowserTouchMode {
  TAP,
  SCROLL
}

/** Remote Chromium viewport coordinates (e.g., within 1280x800). */
data class ViewportPoint(val x: Int, val y: Int)

/** Special keys exposed on the mobile takeover toolbar with Windows/CDP virtual key codes. */
enum class BrowserSpecialKey(
  val label: String,
  val key: String,
  val code: String,
  val virtualKeyCode: Int
) {
  ENTER("Enter", "Enter", "Enter", 13),
  BACKSPACE("Back", "Backspace", "Backspace", 8),
  TAB("Tab", "Tab", "Tab", 9),
  ESCAPE("Esc", "Escape", "Escape", 27),
  ARROW_UP("↑", "ArrowUp", "ArrowUp", 38),
  ARROW_DOWN("↓", "ArrowDown", "ArrowDown", 40)
}

/** Typed CDP input event matching POST /api/host/browser/live/input. */
sealed class BrowserInputEvent {
  abstract fun toJson(): JSONObject

  data class Mouse(
    val type: String,
    val x: Int,
    val y: Int,
    val button: String = "left",
    val clickCount: Int = 1,
    val modifiers: Int = 0
  ) : BrowserInputEvent() {
    override fun toJson(): JSONObject = JSONObject()
      .put("kind", "mouse")
      .put("type", type)
      .put("x", x)
      .put("y", y)
      .put("button", button)
      .put("clickCount", clickCount)
      .put("modifiers", modifiers)
  }

  data class Wheel(
    val x: Int,
    val y: Int,
    val deltaX: Int,
    val deltaY: Int,
    val modifiers: Int = 0
  ) : BrowserInputEvent() {
    override fun toJson(): JSONObject = JSONObject()
      .put("kind", "wheel")
      .put("x", x)
      .put("y", y)
      .put("deltaX", deltaX)
      .put("deltaY", deltaY)
      .put("modifiers", modifiers)
  }

  /** Text entry dispatched to CDP Input.insertText — never logged or persisted. */
  data class Text(val text: String) : BrowserInputEvent() {
    override fun toJson(): JSONObject = JSONObject()
      .put("kind", "text")
      .put("text", text)
  }

  data class Key(
    val type: String,
    val key: String,
    val code: String? = null,
    val virtualKeyCode: Int? = null,
    val modifiers: Int = 0
  ) : BrowserInputEvent() {
    override fun toJson(): JSONObject = JSONObject()
      .put("kind", "key")
      .put("type", type)
      .put("key", key)
      .put("modifiers", modifiers)
      .apply {
        if (!code.isNullOrBlank()) put("code", code)
        if (virtualKeyCode != null) {
          put("windowsVirtualKeyCode", virtualKeyCode)
          put("nativeVirtualKeyCode", virtualKeyCode)
        }
      }
  }
}

/** Result of POST /api/host/browser/live/input. */
sealed class BrowserInputResult {
  data class Ok(val privacyBlurred: Boolean = false) : BrowserInputResult()
  data class Failure(val message: String) : BrowserInputResult()
}

/**
 * Translates a touch point inside a Compose container of size [boxWidth]x[boxHeight]
 * rendering an aspect-fit frame of [viewportWidth]x[viewportHeight] into exact Chromium
 * viewport coordinates, accounting for any horizontal or vertical letterboxing.
 */
fun mapTouchToViewport(
  touchX: Float,
  touchY: Float,
  boxWidth: Float,
  boxHeight: Float,
  viewportWidth: Int,
  viewportHeight: Int
): ViewportPoint {
  if (boxWidth <= 0f || boxHeight <= 0f || viewportWidth <= 0 || viewportHeight <= 0) {
    return ViewportPoint(0, 0)
  }
  val boxAspect = boxWidth / boxHeight
  val vpAspect = viewportWidth.toFloat() / viewportHeight.toFloat()

  val renderedWidth: Float
  val renderedHeight: Float
  val offsetX: Float
  val offsetY: Float
  if (boxAspect > vpAspect) {
    // Pillarbox (bars left/right)
    renderedHeight = boxHeight
    renderedWidth = boxHeight * vpAspect
    offsetX = (boxWidth - renderedWidth) / 2f
    offsetY = 0f
  } else {
    // Letterbox (bars top/bottom)
    renderedWidth = boxWidth
    renderedHeight = boxWidth / vpAspect
    offsetX = 0f
    offsetY = (boxHeight - renderedHeight) / 2f
  }

  val relX = ((touchX - offsetX) / renderedWidth).coerceIn(0f, 1f)
  val relY = ((touchY - offsetY) / renderedHeight).coerceIn(0f, 1f)
  return ViewportPoint(
    x = (relX * viewportWidth).roundToInt().coerceIn(0, viewportWidth),
    y = (relY * viewportHeight).roundToInt().coerceIn(0, viewportHeight)
  )
}
