# ONE JARVIS — 第7工程 クラウドネイティブビルド基盤・監査記録

監査日：2026-12-06  
Repository：miyamotosakuya0427-png/line-ai-bot  
対象：PR #88 / PR #78  
PR #88 branch：feature/one-jarvis-private-app-pwa-20261126  
第6工程記録HEAD：9473f3db932efa41db0d7ae2697452659df5354d

## 1. 結論

**第7工程：部分完了。** 既存GitHub Actions workflow `.github/workflows/jarvis-tests.yml` にAndroid Debug APKビルドとiOS Simulator unsigned buildの2ジョブを統合した。Mac・Android実機なしでも、GitHub-hosted Linux/macOS runner上でネイティブプロジェクト生成とコンパイル可否を自動確認する構成にした。

最初のAndroid prebuildでは、Expoのdynamic app configにAndroid package identifierがなく停止した。そこで、CI専用の予約済みexample識別子を環境変数で渡し、app.config.jsがAndroid packageとiOS bundleIdentifierを受け取るように修正した。CI用IDは配布不可のplaceholderであり、正式な会社アプリIDではない。

## 2. 最新GitHub監査

### PR #88
- State：Open
- Draft：true
- Merged：false
- Mergeable：true（最新raw APIのmergeable_stateはunstable）
- 最新修正前HEAD：9473f3db932efa41db0d7ae2697452659df5354d
- Base branch：integration/one-jarvis-command-center-ui
- PR APIのbase SHA：1f279f1fe295c76d41c7c964309ee32ecc964cda
- ベースブランチの現在HEAD：44fc6f26225d214a7b3b42a5e71b5262bf350c19

PR base SHAとベースブランチ現在HEADには差がある。比較時点で親PR #78側が進行していた。スタックPR構成を保持し、Rebase・base変更は行わない。親PR統合前に再監査する。

### PR #78
- State：Open
- Draft：true
- Merged：false
- HEAD：44fc6f26225d214a7b3b42a5e71b5262bf350c19
- Base branch：integration/one-jarvis-stage5-dispatcher-state-machine
- Base SHA：8ae79283f1b12025e395e2b5ff28efb8ce16e68f

### ファイル重複
- PR #88：29 files（現時点）
- PR #78：52 files
- 同一変更パス：0 files

## 3. 第6工程HEADのCI実績

PR #88 HEAD 9473f3db932efa41db0d7ae2697452659df5354dに対して確認した。

- JARVIS tests：Run 47601432042 / Job 145930307454 / success
- ONE JARVIS tests：Run 47601432094 / Job 145930307852 / success
- private-native-contract：Run 47601432094 / Job 145930307541 / success

これは第6工程HEADのテスト結果であり、第7工程の新しいビルドジョブ成功とは区別する。

## 4. アプリ構成の現状

package.json：
- Expo ~58.0.26
- React Native 0.88.0
- Expo Audio ~58.0.12
- React 19.3.0
- sherpa-onnx / Vosk / ONNX Runtime / 専用KWS依存なし

現HEADのtreeには以下が存在しない：
- jarvis/private-app-native/android/
- jarvis/private-app-native/ios/
- eas.json
- package-lock.json
- Kotlin / Swift実装ファイル

app.config.jsはiOSのUIBackgroundModes audio、AndroidのRECORD_AUDIO / FOREGROUND_SERVICE / FOREGROUND_SERVICE_MICROPHONE / POST_NOTIFICATIONS、Expo Audioのbackground recordingを宣言している。これは設定宣言であり、Android Foreground Service、Swift AVAudioEngine、Kotlin AudioRecord、ローカルKWS、OS常時待機の実装や保証ではない。

App.jsは明示的な同意と開始操作を要求し、PCM callbackをJavaScriptへ登録しない。現状は音声取得APIの試作であり、ウェイクワード検出器ではない。

## 5. 統合したビルド基盤

変更ファイル：
- .github/workflows/jarvis-tests.yml
- jarvis/private-app-native/app.config.js
- jarvis/private-app-native/app-config.test.js

### Android
- GitHub-hosted ubuntu-latest
- Node.js 24
- CI専用環境変数ONE_JARVIS_ANDROID_PACKAGE=com.example.onejarvis.ci
- Expo prebuildでAndroidプロジェクトを生成
- Gradle assembleDebug

### iOS
- GitHub-hosted macos-26-intel
- Node.js 24
- Xcode / CocoaPodsバージョン表示
- CI専用環境変数ONE_JARVIS_IOS_BUNDLE_IDENTIFIER=com.example.onejarvis.ci
- Expo prebuildでiOSプロジェクトを生成
- pod install
- iOS Simulator向けDebug build
- CODE_SIGNING_ALLOWED=NO

### 識別子の安全性
- com.example.onejarvis.ci / com.example.onejarvis.devは開発・CI用placeholder
- これらを会社の本番アプリIDとして使わない
- 正式なAndroid applicationIdとiOS bundleIdentifierは、所有者承認後に決定する
- 正式IDの決定前にストア配布・署名済み実機配布をしない

### 安全性
- workflow permissionsはcontents: readのみ
- Apple署名、Provisioning Profile、App Store Connect、EAS資格情報を使用しない
- APIキー・証明書・秘密値なし
- デプロイ・ストア送信・実機配布なし
- Android APKはdebug buildであり、社員配布用のrelease署名済み成果物ではない
- iOS成果物はSimulator向けunsigned buildであり、iPhone実機へインストールできる署名済みIPAではない

## 6. クラウドビルド方式の比較

### 採用：GitHub Actions標準Runner
リポジトリはPublic。GitHub公式ドキュメント上、Public repositoryの標準GitHub-hosted runnersは無料・無制限。今回のmacOS 26 IntelとUbuntu標準Runnerは有料のLarge Runnerではない。

### 代替：Expo Build / EAS Build
Expo公式のFreeプランは月15 Android builds、15 iOS builds、低優先キュー、macOS concurrency最大1。上限到達後は無料プランでは追加ビルドが停止し、勝手に従量課金されない。EASアカウント・署名・資格情報は未確認のため接続・実行していない。

### Apple署名・実機配布
Appleの無料Personal TeamではXcodeから本人の実機にインストールして試せるが、App ID / device / provisioningは7日で期限切れとなり、定期的な再署名・再インストールが必要。MacなしでクラウドからiPhoneへ継続配布する場合、TestFlightやAd Hoc配布などの選択肢にはApple Developer Programの加入が必要になる。現在の加入状態は不明。契約・課金・証明書発行は実施していない。

## 7. CI実行状況と未達

第7工程修正前の統合workflow：
- Run 47602320011：JARVIS tests / private-native-contract success
- Android native debug build：prebuild failure（android.package未指定）
- iOS Simulator native build：実行中だったため、この時点では結果未確定
- Run 47602320105：JARVIS tests success

Androidのprebuild失敗はビルド環境不足ではなく、アプリ識別子が未定義だったことが原因。修正後HEADのCIで再検証する。

引き続き未達：
- 日本語「ジャービス」KWSモデル取得・ライセンス確認・SHA-256
- Kotlin AudioRecord / Foreground Service
- Swift AVAudioEngine / AVAudioSession lifecycle
- Android実機・エミュレーター試験
- iPhone実機でのネイティブアプリ試験
- iPhone署名済みインストール
- 社員認証・実際のIdP・APIセッション接続
- package-lockがないため依存解決は完全固定ではない。リリース前にロックファイルを生成・コミットする。

## 8. 費用・アカウント・端末

- GitHub repository visibility：Public
- GitHub Actions標準Runner：Public repositoryの無料枠条件を適用
- Expo/EAS account：不明、接続なし
- Apple Developer Program：加入状態不明
- Mac：なし
- iPhone：ユーザー所有端末あり。ただしこの工程では端末を操作していない
- Android端末：なし

購入・契約・有料サービス利用は行っていない。

## 9. 本番影響・セキュリティ

- LINE本番：変更なし
- Google Sheets：変更なし
- Neon本番：変更なし
- Render設定・デプロイ：変更なし
- APIキー・証明書・秘密情報：取得・表示なし
- 音声録音・音声アップロード：なし
- PR #78：変更なし
- PR merge / rebase / force-push / branch delete：なし

## 10. 第7工程判定

**部分完了。** MacなしでiOS Simulator buildを試すmacOS CIと、Android debug buildを試すLinux CIを既存のGitHub Actions workflowに統合した。Android prebuildの失敗原因を特定し、CI専用の仮識別子を環境変数で渡す修正とテストを追加した。修正後HEADのビルド結果はCI完了後に判定する。

次工程では修正後CIのログを確認し、失敗した場合は原因を切り分けて修正する。正式アプリID・署名・有料契約が必要な場合は承認待ちとする。
