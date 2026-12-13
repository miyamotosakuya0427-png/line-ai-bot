# ONE JARVIS — Stage 6 Japanese KWS acquisition and native proof feasibility

Audit date: 2026-12-06
Repository: miyamotosakuya0427-png/line-ai-bot
PR: #88 (Open / Draft / unmerged)
Branch: feature/one-jarvis-private-app-pwa-20261126
Audited HEAD before this report: 789c65380fab4f98dff515632678e8002e3c4475
Keyword: ジャービス

## 1. Executive result

**Stage 6 is partial / blocked. No Japanese wake-word model was acquired, no native detector was implemented, and no Android/iOS build or device test was performed.** The repository is kept fail-closed. No mock detector or synthetic recognition success was introduced.

## 2. Current GitHub audit (read-only)

- PR #88 is Open, Draft, unmerged; head 789c65380fab4f98dff515632678e8002e3c4475; base integration/one-jarvis-command-center-ui at 1f279f1fe295c76d41c7c964309ee32ecc964cda; mergeable true.
- PR #78 is Open, Draft, unmerged; head 4a8d0dbb08ee30401bafa0981cf001d34709e33d; base integration/one-jarvis-stage5-dispatcher-state-machine at 8ae79283f1b12025e395e2b5ff28efb8ce16e68f; mergeable true.
- Changed-file lists for #88 and #78 have no path overlap.
- PR #88 exact-head checks: 3 checks completed successfully (test x2 and private-native-contract x1). The status endpoint separately reports pending with no legacy statuses; check-runs are the CI evidence used here.
- PR #88 contains no Android native project, no iOS native project, no Kotlin/Swift source, and no KWS model asset.
- The existing Stage 5 markdown is stale: its header reports an older audited HEAD (653a260...) and an earlier PR #78 snapshot. This report records the newly rechecked state.

No rebase, force-push, PR merge, branch deletion, or modification of another branch was performed.

## 3. SDK and native build environment

The isolated app package jarvis/private-app-native/package.json declares:
- Expo ~58.0.26
- React Native 0.88.0
- Expo Audio ~58.0.12
- React 19.3.0
- No sherpa-onnx, Vosk, ONNX Runtime or dedicated KWS dependency.

The current app config declares microphone disclosure, iOS UIBackgroundModes audio, Android RECORD_AUDIO / FOREGROUND_SERVICE / FOREGROUND_SERVICE_MICROPHONE / POST_NOTIFICATIONS, and Expo Audio background recording. These are configuration declarations only. They do not implement a microphone foreground service, native KWS, iOS audio engine, or guarantee OS-level always-on hotword operation.

Execution environment probe:
- Host OS: Linux.
- Java executable: present.
- Node.js and npm: present.
- CMake: present.
- Gradle executable: absent.
- Android adb: absent.
- Xcode / xcodebuild: absent (not available on Linux).
Therefore no Android Gradle build or iOS Xcode build can be executed in this environment. No attached physical device or emulator is available.

## 4. Model candidate decision

### A. sherpa-onnx — preferred runtime, no Japanese model approved

Official KWS documentation lists pretrained examples for Chinese/English, Chinese Wenetspeech, and English GigaSpeech. It documents customizable keywords and tokenization choices, but that does not make a non-Japanese acoustic model capable of recognizing Japanese ジャービス. No official pretrained Japanese KWS acoustic model for this phrase was identified.

The sherpa-onnx runtime supports Android and iOS and exposes Kotlin/Swift APIs. A native AudioRecord -> sherpa-onnx inference path is technically feasible on Android. iOS can use the Swift package/XCFramework or C API with a native audio capture layer. Runtime licensing and the license/provenance of every model asset must be assessed separately.

Decision: keep as preferred runtime candidate; do not add a dependency or claim detection until a Japanese acoustic model is sourced/trained, its model-level rights and provenance are verified, and the phrase is benchmarked.

### B. Vosk Japanese ASR — Android experiment candidate only

Official Vosk model listing:
- vosk-model-small-ja-0.22: listed as 48 MB, Apache 2.0.
- vosk-model-ja-0.22: listed as 1 GB, Apache 2.0.
- Vosk describes small models generally as around 50 MB and about 300 MB runtime memory; this is generic guidance, not a measured requirement for this application or device.
- Published Japanese CER values are ASR character error rates, not wake-word recall, false acceptance rate, false activations/hour or latency.

Official distribution URL:
https://alphacephei.com/vosk/models/vosk-model-small-ja-0.22.zip

Acquisition attempt:
- Direct download from the official host failed in the current execution environment.
- No model archive was available locally for SHA-256 computation.
- Archive-internal LICENSE / NOTICE files could not be inspected.
- No archive hash is asserted, and no model was added to the repository.

The model catalogue's Apache 2.0 label is useful evidence but does not replace inspection of the exact downloaded archive and its notices. Do not bundle or redistribute until the archive, license files, provenance, commercial-use rights and redistribution terms are verified.

Android:
- Official install docs list Maven Central artifact com.alphacephei:vosk-android version 0.3.32+.
- Official Android sample/build guidance exists. A Kotlin wrapper and native audio pipeline are feasible in principle.
- Vosk is streaming ASR, not a dedicated wake-word engine. Partial hypotheses, repeated transcripts, ordinary speech that resembles the target phrase and noisy or clipped utterances can cause false activations. A phrase grammar/filter may reduce risk but is not a measured KWS substitute.

iOS:
- Official Vosk install documentation states the iOS build is available on request, not as a public drop-in SDK. No inquiry was sent.

### C. Porcupine and other models

Porcupine remains comparison-only. No account, AccessKey, external model generation, vendor inquiry or paid contract was used. No other free offline Japanese ジャービス KWS model with verified commercial-use and redistribution rights plus published false-accept performance was established.

## 5. Native implementation and React Native boundary

Not implemented:
- Kotlin module, AudioRecord capture, local inference, microphone Foreground Service, persistent notification or stop action.
- Swift module, AVAudioEngine tap, AVAudioSession interruption handling or iOS background lifecycle handling.
- sherpa-onnx/Vosk native dependency or real model.
- Any Android/iOS build or physical-device test.

Existing wake-word-engine.js remains an adapter contract. It requires explicit consent, OS permission, native module and verified model manifest; it does not perform inference. Its event boundary should continue to expose only state, detection event, monotonic timestamp and error code. Raw PCM/audio, audio files and transcript text must not cross into JavaScript.

No wake event should trigger JARVIS API, LINE, Sheets or business tasks in this stage.

## 6. OS constraints

Android:
- Microphone foreground service needs the microphone service type and applicable permissions.
- For apps targeting Android 14+, a microphone foreground service generally must be started while the app has a visible activity, unless a documented exemption applies. Permission already granted does not by itself permit starting the microphone service from background.
- Screen-lock behavior, OEM battery policy, reboot and long-duration operation remain device/OS dependent and untested.

iOS:
- UIBackgroundModes audio is not an OS-level always-on wake-word entitlement.
- Microphone use remains subject to explicit permission, user-visible indication, audio-session interruptions, force-quit and App Review requirements.
- No workaround for OS restrictions is permitted.

## 7. Test and performance evidence

No consented voice dataset, labelled evaluation corpus, Android device, iPhone, emulator or simulator was available. Therefore all are NOT MEASURED / NOT RUN:
- TP, FP, FN, TN; Recall; False Acceptance Rate; false activations/hour.
- Mean detection latency.
- CPU, RSS memory, battery drain and thermal state.
- Speaker, speed, distance, noise, near-homophone, silence and network-disconnect scenarios.
- Android permission, foreground service, lock-screen, notification-stop, force-stop, battery optimization, reboot and 30/60/120-minute soak tests.
- iOS permission, foreground/background, lock-screen, call/audio interruption, force-quit and permission-revocation tests.

The existing benchmark utility calculates metrics from supplied labels/timestamps; synthetic unit tests are not acoustic performance measurements.

## 8. Security and production impact

- No real audio was recorded or transmitted.
- No audio persistence, cloud inference or transcript storage was added.
- No secret, token or API key was read or displayed.
- No LINE production change, Google Sheets production write, Neon production DDL/DML/migration, Render setting/deployment, billing change, paid SDK or external vendor contact occurred.
- No PR merge, force-push, rebase, or branch deletion occurred.
- Windows PWA/browser behavior was not changed.

## 9. Stage 6 decision and next gates

**Partial / blocked.** The current fail-closed adapter and model-integrity gate remain the only implementation boundary. The central requirement—actual local recognition of ジャービス while another app is active or the screen is locked—remains unimplemented and unverified.

Required gates:
1. Acquire the official Vosk archive or another candidate in a reachable approved environment; inspect its exact license/NOTICE and calculate SHA-256. No redistribution before legal review.
2. Obtain or train a Japanese KWS acoustic model with explicit commercial-use and redistribution rights, source provenance, tokenizer/phoneme configuration, and measured false-accept performance.
3. Provide an Android SDK/Gradle build environment and an Android test device before implementing and validating the native service.
4. Provide macOS/Xcode and an iPhone for the Swift/XCFramework build and lifecycle tests.
5. Only then implement native inference, passing metadata-only events to React Native.
