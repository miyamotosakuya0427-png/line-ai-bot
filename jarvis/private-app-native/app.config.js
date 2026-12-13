const microphonePermission =
  "ONE JARVISは、ユーザーが明示的に音声機能を開始した場合に限り、マイクを使用します。現在の試作版には「ジャービス」の検出モデルは搭載されていません。音声データは端末内で処理し、保存・送信しません。音声機能は画面からいつでも停止できます。";

module.exports = ({ config = {} } = {}) => {
  // Resolve identifiers at config-evaluation time so CI and local build profiles
  // can inject different values without relying on module-load ordering.
  // Reserved example identifiers are development/CI placeholders only.
  const androidPackage =
    process.env.ONE_JARVIS_ANDROID_PACKAGE || "com.example.onejarvis.dev";
  const iosBundleIdentifier =
    process.env.ONE_JARVIS_IOS_BUNDLE_IDENTIFIER || "com.example.onejarvis.dev";

  return {
    ...config,
    name: "ONE JARVIS",
    slug: "one-jarvis-private",
    scheme: "onejarvis",
    version: "0.1.0",
    orientation: "default",
    userInterfaceStyle: "dark",
    platforms: ["ios", "android"],
    ios: {
      ...config.ios,
      bundleIdentifier: iosBundleIdentifier,
      supportsTablet: true,
      infoPlist: {
        ...(config.ios && config.ios.infoPlist ? config.ios.infoPlist : {}),
        NSMicrophoneUsageDescription: microphonePermission,
        UIBackgroundModes: ["audio"]
      }
    },
    android: {
      ...config.android,
      package: androidPackage,
      permissions: [
        "android.permission.RECORD_AUDIO",
        "android.permission.FOREGROUND_SERVICE",
        "android.permission.FOREGROUND_SERVICE_MICROPHONE",
        "android.permission.POST_NOTIFICATIONS"
      ]
    },
    plugins: [
      ...(config.plugins || []).filter((plugin) =>
        Array.isArray(plugin) ? plugin[0] !== "expo-audio" : plugin !== "expo-audio"
      ),
      [
        "expo-audio",
        {
          microphonePermission,
          recordAudioAndroid: true,
          enableBackgroundRecording: true,
          enableBackgroundPlayback: false
        }
      ]
    ],
    extra: {
      ...(config.extra || {}),
      oneJarvis: {
        nativeAudioStage: 2,
        wakeWord: "ジャービス",
        localOnlyCapture: true,
        cloudWakeWordDetection: false
      }
    }
  };
};
