package ae.oldport.wheelhouse

import android.accessibilityservice.AccessibilityService
import android.accessibilityservice.GestureDescription
import android.graphics.Path
import android.os.Build
import android.os.Bundle
import android.view.accessibility.AccessibilityEvent
import android.view.accessibility.AccessibilityNodeInfo

/**
 * Performs input that arrives from the person's own devices during a
 * session: taps, long presses, swipes, navigation keys and text.
 * It never reads screen content for any other purpose.
 */
class RemoteInputService : AccessibilityService() {
    companion object {
        @Volatile var instance: RemoteInputService? = null
    }

    override fun onServiceConnected() {
        instance = this
    }

    override fun onUnbind(intent: android.content.Intent?): Boolean {
        instance = null
        return super.onUnbind(intent)
    }

    override fun onDestroy() {
        instance = null
        super.onDestroy()
    }

    override fun onAccessibilityEvent(event: AccessibilityEvent?) {}
    override fun onInterrupt() {}

    private fun num(m: Map<String, Any?>, k: String): Float = ((m[k] as? Number)?.toFloat() ?: 0f).coerceIn(0f, 1f)

    fun handle(ev: Map<String, Any?>) {
        val (w, h) = MainActivity.realScreenSize(this)
        when (ev["t"]) {
            "tap" -> stroke(num(ev, "x") * w, num(ev, "y") * h, null, null, 60)
            "long" -> stroke(num(ev, "x") * w, num(ev, "y") * h, null, null, 750)
            "swipe" -> {
                val ms = ((ev["ms"] as? Number)?.toLong() ?: 300L).coerceIn(40L, 3000L)
                stroke(num(ev, "x1") * w, num(ev, "y1") * h, num(ev, "x2") * w, num(ev, "y2") * h, ms)
            }
            "nav" -> performGlobalAction(
                when (ev["a"]) {
                    "back" -> GLOBAL_ACTION_BACK
                    "home" -> GLOBAL_ACTION_HOME
                    "recents" -> GLOBAL_ACTION_RECENTS
                    "notifications" -> GLOBAL_ACTION_NOTIFICATIONS
                    else -> return
                }
            )
            "text" -> insertText((ev["s"] as? String ?: "").take(4000))
            "key" -> when (ev["code"]) {
                "Backspace" -> backspace()
                "Enter" -> enter()
            }
        }
    }

    private fun stroke(x1: Float, y1: Float, x2: Float?, y2: Float?, ms: Long) {
        val path = Path().apply {
            moveTo(x1, y1)
            if (x2 != null && y2 != null) lineTo(x2, y2) else lineTo(x1 + 0.5f, y1 + 0.5f)
        }
        val gesture = GestureDescription.Builder()
            .addStroke(GestureDescription.StrokeDescription(path, 0, ms))
            .build()
        dispatchGesture(gesture, null, null)
    }

    private fun focused(): AccessibilityNodeInfo? =
        rootInActiveWindow?.findFocus(AccessibilityNodeInfo.FOCUS_INPUT)

    private fun setText(node: AccessibilityNodeInfo, text: CharSequence, cursor: Int) {
        val args = Bundle().apply {
            putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, text)
        }
        node.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, args)
        val sel = Bundle().apply {
            putInt(AccessibilityNodeInfo.ACTION_ARGUMENT_SELECTION_START_INT, cursor)
            putInt(AccessibilityNodeInfo.ACTION_ARGUMENT_SELECTION_END_INT, cursor)
        }
        node.performAction(AccessibilityNodeInfo.ACTION_SET_SELECTION, sel)
    }

    // Text in the node, ignoring hint text shown when the field is empty.
    private fun current(node: AccessibilityNodeInfo): String =
        if (Build.VERSION.SDK_INT >= 26 && node.isShowingHintText) "" else node.text?.toString() ?: ""

    private fun insertText(s: String) {
        val node = focused() ?: return
        val text = current(node)
        val start = node.textSelectionStart.takeIf { it >= 0 } ?: text.length
        val end = node.textSelectionEnd.takeIf { it >= 0 } ?: start
        val a = minOf(start, end).coerceIn(0, text.length)
        val b = maxOf(start, end).coerceIn(0, text.length)
        setText(node, text.substring(0, a) + s + text.substring(b), a + s.length)
    }

    private fun backspace() {
        val node = focused() ?: return
        val text = current(node)
        val start = node.textSelectionStart.takeIf { it >= 0 } ?: text.length
        val end = node.textSelectionEnd.takeIf { it >= 0 } ?: start
        if (start != end) {
            val a = minOf(start, end); val b = maxOf(start, end)
            setText(node, text.substring(0, a) + text.substring(b), a)
        } else if (start > 0) {
            setText(node, text.substring(0, start - 1) + text.substring(start), start - 1)
        }
    }

    private fun enter() {
        val node = focused() ?: return
        if (Build.VERSION.SDK_INT >= 30) {
            node.performAction(AccessibilityNodeInfo.AccessibilityAction.ACTION_IME_ENTER.id)
        } else {
            insertText("\n")
        }
    }
}
