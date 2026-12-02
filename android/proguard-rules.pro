# SuperBox R8 rules (SDK-only build, no Gradle)
-keep class com.superbox.mobile.MainActivity { *; }
# Manifest-only classes: R8's -repackageclasses would otherwise rename them
# and Android would throw ClassNotFoundException before onCreate().
-keep class com.superbox.mobile.SuperBoxApp { *; }
-keep class com.superbox.mobile.UpdateFileProvider { *; }
-keep class com.superbox.mobile.CrashLog { *; }
-keepclassmembers class * {
    @android.webkit.JavascriptInterface <methods>;
}
-keepattributes JavascriptInterface,*Annotation*,Signature,InnerClasses,EnclosingMethod
-keep class org.json.** { *; }
-keep class androidx.webkit.** { *; }
-keep class org.chromium.support_lib_boundary.** { *; }
-keep class org.libtorrent4j.** { *; }
-keep class org.libtorrent4j.swig.** { *; }
-keep class com.arthenica.ffmpegkit.** { *; }
-keep class com.arthenica.smartexception.** { *; }
-dontwarn **
-repackageclasses 'x'
-allowaccessmodification
