package ae.oldport.wheelhouse

import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.provider.Settings
import android.util.DisplayMetrics
import android.view.WindowManager
import android.webkit.MimeTypeMap
import androidx.core.content.ContextCompat
import androidx.core.content.FileProvider
import io.flutter.embedding.android.FlutterActivity
import io.flutter.embedding.engine.FlutterEngine
import io.flutter.plugin.common.MethodChannel
import java.io.File

class MainActivity : FlutterActivity() {
    override fun configureFlutterEngine(flutterEngine: FlutterEngine) {
        super.configureFlutterEngine(flutterEngine)
        MethodChannel(flutterEngine.dartExecutor.binaryMessenger, "wheelhouse/host").setMethodCallHandler { call, result ->
            try {
                when (call.method) {
                    "inputEnabled" -> result.success(RemoteInputService.instance != null)
                    "openInputSettings" -> {
                        startActivity(Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
                        result.success(null)
                    }
                    "startService" -> {
                        ContextCompat.startForegroundService(this, Intent(this, HostService::class.java))
                        result.success(null)
                    }
                    "stopService" -> {
                        stopService(Intent(this, HostService::class.java))
                        result.success(null)
                    }
                    "bringToFront" -> {
                        startActivity(Intent(this, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_REORDER_TO_FRONT or Intent.FLAG_ACTIVITY_NEW_TASK))
                        result.success(null)
                    }
                    "screenSize" -> {
                        val (w, h) = realScreenSize(this)
                        result.success(mapOf("w" to w, "h" to h))
                    }
                    "gesture" -> {
                        val svc = RemoteInputService.instance
                        if (svc == null) result.error("input_off", "Remote taps are turned off on this phone", null)
                        else {
                            @Suppress("UNCHECKED_CAST")
                            svc.handle(call.arguments as Map<String, Any?>)
                            result.success(null)
                        }
                    }
                    "listApps" -> result.success(listApps())
                    "launchApp" -> {
                        val id = call.argument<String>("id") ?: ""
                        val launch = packageManager.getLaunchIntentForPackage(id)
                        if (launch == null) result.error("missing", "That app isn’t installed", null)
                        else {
                            startActivity(launch.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
                            result.success(null)
                        }
                    }
                    "openFile" -> {
                        val file = File(call.argument<String>("path") ?: "")
                        val uri = FileProvider.getUriForFile(this, "$packageName.files", file)
                        val ext = file.extension.lowercase()
                        val mime = MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext) ?: "*/*"
                        val view = Intent(Intent.ACTION_VIEW).setDataAndType(uri, mime)
                            .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
                        startActivity(Intent.createChooser(view, file.name).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
                        result.success(null)
                    }
                    else -> result.notImplemented()
                }
            } catch (e: Exception) {
                result.error("failed", e.message, null)
            }
        }
    }

    private fun listApps(): List<Map<String, String>> {
        val intent = Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER)
        val infos = if (Build.VERSION.SDK_INT >= 33) {
            packageManager.queryIntentActivities(intent, PackageManager.ResolveInfoFlags.of(0))
        } else {
            @Suppress("DEPRECATION") packageManager.queryIntentActivities(intent, 0)
        }
        return infos
            .filter { it.activityInfo.packageName != packageName }
            .map { mapOf("id" to it.activityInfo.packageName, "name" to it.loadLabel(packageManager).toString()) }
            .distinctBy { it["id"] }
            .sortedBy { it["name"]!!.lowercase() }
    }

    companion object {
        fun realScreenSize(ctx: android.content.Context): Pair<Int, Int> {
            val wm = ctx.getSystemService(WINDOW_SERVICE) as WindowManager
            return if (Build.VERSION.SDK_INT >= 30) {
                val b = wm.maximumWindowMetrics.bounds
                Pair(b.width(), b.height())
            } else {
                val m = DisplayMetrics()
                @Suppress("DEPRECATION") wm.defaultDisplay.getRealMetrics(m)
                Pair(m.widthPixels, m.heightPixels)
            }
        }
    }
}
