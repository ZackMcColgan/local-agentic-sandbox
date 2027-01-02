# Keep Compose, Kotlin coroutines, and AndroidSVG reflection entry points intact.
-keepattributes *Annotation*,Signature,InnerClasses,EnclosingMethod

# AndroidSVG uses internal reflection for SVG CSS/XML parsing.
-keep class com.caverock.androidsvg.** { *; }
-dontwarn com.caverock.androidsvg.**

# Preserve data models and UnifiedPush receiver referenced by manifest/intents.
-keep class com.operator.android.UnifiedPushReceiver { *; }
-keep class com.operator.android.NotificationActionReceiver { *; }
-keep class com.operator.android.MainActivity { *; }
-keep class com.operator.android.OperatorApplication { *; }

# Keep org.json intact under aggressive shrinking.
-keep class org.json.** { *; }

# Strip debug/verbose Log calls from release builds so diagnostics never leak sensitive state.
-assumenosideeffects class android.util.Log {
    public static int v(...);
    public static int d(...);
}
