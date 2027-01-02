# Keep WebView JavaScript bridge methods accessible when minification is enabled.
-keepattributes JavascriptInterface
-keepclassmembers class * {
    @android.webkit.JavascriptInterface <methods>;
}
-keep class edu.nuaa.butian.MainActivity$AndroidNativeBridge {
    public <methods>;
}
