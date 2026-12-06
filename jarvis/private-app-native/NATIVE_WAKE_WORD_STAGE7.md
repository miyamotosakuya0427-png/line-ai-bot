# ONE JARVIS — 第7工程 クラウドネイティブビルド基盤・監査記録

監査日：2026-12-06  
Repository：miyamotosakuya0427-png/line-ai-bot  
対象：PR #88 / PR #78  
PR #88 branch：feature/one-jarvis-private-app-pwa-20261126  
第6工程記録HEAD：9473f3db932efa41db0d7ae2697452659df5354d

## 1. 結論

**第7工程：部分完了。** 既存のGitHub Actions workflow `.github/workflows/jarvis-tests.yml` にAndroid Debug APKビルドとiOS Simulator unsigned buildの2ジョブを統合した。Mac・Android実機なしでも、GitHub-hosted Linux/macOS runner上でネイティブプロジェクト生成とコンパイル可否を自動確認する構成にした。

当初は新規workflowファイルをPRブランチに追加したが、PRブランチだけに存在するworkflowの初回起動に依存しないよう、既にCI実績のある既存workflowへ統合し、新規workflowファイルは同じ修正コミットで削除する。CIの実行結果は統合後HEADのRun IDを確認して判定する。

この変更はKWSエンジンやネイティブ音声処理の完成を意味しない。iPhoneへの署名済みインストール、Android実機テスト、ロック画面動作は未達。

## 2. 最新GitHub監査

### PR #88
- State：Open
- Draft：true
- Merged：false
- HEAD（第7工程修正前）：9473f3db932efa41db0d7ae2697452659df5354d
- Base branch：integration/one-jarvis-command-center-ui
- PR APIのbase SHA：1f279f1fe295c76d41c7c964309ee32ecc964cda
- ベースブランチの現在HEAD：4a8d0dbb08ee30401bafa0981cf001d34709e33d

PR base SHAとベースブランチ現在HEADには差がある。比較結果はbase current HEADに対してahead 40 / behind 21、merge-baseはf6120e0da0d959eadc009e4b069079be25443a14。これは親PR #78に積み上げたブランチが親側の後続コミットをまだ取り込んでいないことを示す。今回はRebase・base変更をせず、親PR統合前に再監査する。

### PR #78
- State：Open
- Draft：true
- Merged：false
- HEAD：4a8d0dbb08ee30401bafa0981cf001d34709e33d
- Base branch：integration/one-jarvis-stage5-dispatcher-state-machine
- Base SHA：8ae79283f1b12025e395e2b5ff28efb8ce16e68f

### ファイル重複
- PR #88：30 files（第7工程追加後）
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

変更ファイル：.github/workflows/jarvis-tests.yml

### Android
- GitHub-hosted ubuntu-latest
- Node.js 24
- npm依存関係インストール
- Expo prebuildでAndroidプロジェクトを生成
- Gradle assembleDebug

### iOS
- GitHub-hosted macos-26-intel
- Node.js 24
- Xcode / CocoaPodsバージョン表示
- npm依存関係インストール
- Expo prebuildでiOSプロジェクトを生成
- pod install
- iOS Simulator向けDebug build
- CODE_SIGNING_ALLOWED=NO

### 安全性
- workflow permissionsはcontents: readのみ
- GitHub Actionsの読み取り専用Checkout
- Apple署名、Provisioning Profile、App Store Connect、EAS資格情報を使用しない
- APIキー・証明書・秘密値なし
- デプロイ・ストア送信・実機配布なし
- Android APKはdebug buildであり、社員配布用のrelease署名済み成果物ではない
- iOS成果物はSimulator向けunsigned buildであり、iPhone実機へインストールできる署名済みIPAではない
- 新規の重複workflowファイルは追加せず、既存workflowへ統合する

## 6. クラウドビルド方式の比較

### 採用：GitHub Actions標準Runner
リポジトリはPublic。GitHub公式ドキュメント上、Public repositoryの標準GitHub-hosted runnersは無料・無制限。今回のmacOS 26 IntelとUbuntu標準Runnerは有料のLarge Runnerではない。

### 代替：Expo Build / EAS Build
Expo公式のFreeプランは月15 Android builds、15 iOS builds、低優先キュー、macOS concurrency最大1。上限到達後は無料プランでは追加ビルドが停止し、勝手に従量課金されない。EASアカウント・署名・資格情報は未確認のため接続・実行していない。

### Apple署名・実機配布
Appleの無料Personal TeamではXcodeから本人の実機にインストールして試せるが、App ID / device / provisioningは7日で期限切れとなり、定期的な再署名・再インストールが必要。MacなしでクラウドからiPhoneへ継続配布する場合、TestFlightやAd Hoc配布などの選択肢にはApple Developer Programの加入が必要になる。現在の加入状態は不明。契約・課金・証明書発行は実施していない。

## 7. 実装・検証の未達

- 日本語「ジャービス」KWSモデル取得・ライセンス確認・SHA-256：未達
- Kotlin AudioRecord / Foreground Service：未実装
- Swift AVAudioEngine / AVAudioSession lifecycle：未実装
- Android実機・エミュレーター試験：未実施
- iPhone実機でのネイティブアプリ試験：未実施
- iOS Simulator build：統合後workflow実行待ち
- Android Gradle build：統合後workflow実行待ち
- 社員認証・実際のIdP・APIセッション接続：未達
- package-lockがないため依存解決は完全固定ではない。リリース前にロックファイルを生成・コミットし、再現性を上げる必要がある。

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

**部分完了。** MacなしでiOS Simulator buildを試すmacOS CIと、Android debug buildを試すLinux CIを既存のGitHub Actions workflowに統合した。実際のビルド成功は統合後HEADのCI結果が出るまで未確認であり、iPhone実機配布・Android実機試験・日本語KWSは引き続き未達。

次工程では統合後CIのログを確認し、失敗した場合は原因を切り分けて修正する。署名や有料契約が必要な場合は承認待ちとする。
