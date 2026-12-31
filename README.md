# line-ai-bot

株式会社Oneの業務AI。別々に動く2つのサービスが入っています。

| 場所 | 内容 | 起動 |
|---|---|---|
| `server.js` | LINE Bot(AIへの質問、日報の登録) | `node server.js` |
| `jarvis/` | ONE JARVIS(日報・売上・承認などの管理) | `jarvis/README.md` を参照 |
| `apps-script/` | Googleスプレッドシートとの接続 | `apps-script/README.md` を参照 |

## LINE Botの環境変数

| 名前 | 必須 | 内容 |
|---|---|---|
| `LINE_CHANNEL_SECRET` / `LINE_CHANNEL_ACCESS_TOKEN` | はい | LINE Messaging API |
| `OPENAI_API_KEY` | はい | OpenAI |
| `LINE_ALLOWED_USER_IDS` | | 使える人のLINEユーザーID(カンマ区切り)。未設定なら誰でも使える |
| `LINE_DAILY_LIMIT` / `LINE_DAILY_TOTAL_LIMIT` | | 1日のAI利用回数。1人50回 / 全体500回 |
| `JARVIS_BASE_URL` / `JARVIS_LINE_BOT_TOKEN` | | 両方設定すると、LINEで日報・経費・売上を登録できる |

## LINEでの日報の登録・訂正・取消

1. 32文字以上のランダムな英数字を作り、LINE BotとJARVISの両方に `JARVIS_LINE_BOT_TOKEN` として設定する。
2. LINE Botに、JARVISのURLを `JARVIS_BASE_URL` として設定する。
3. 従業員は、JARVISの `/line-link` でLINE連携を申請し、管理者の承認を受ける。

LINEログインとMessaging APIのチャネルは、同じプロバイダーに置く必要があります。別のプロバイダーだとユーザーIDが一致せず、登録できません。

登録した日報は、「日報一覧」から訂正・取消できます。管理者は全員分、それ以外の人は自分の分だけです。「日報一覧 12月20日」「日報一覧 先月 山田」のように、日付・月・氏名・現場名で過去の日報を探せます。変更前の内容は「16 日報変更履歴」シートに残ります。訂正・取消には、`apps-script/Code.gs` の最新版をApps Scriptに反映してください。

## LINEでの集計

「今月の集計」「先月の集計」「12月の集計」と送ると、管理者には会社全体の売上・経費・日報、それ以外の人には自分の日報の件数と時間が表示されます。金額は「04 売上」と「05 経費」に登録済みの分だけで、承認待ちの経費は含みません。`apps-script/Code.gs` の最新版が必要です。

## LINEでの経費・売上登録

上の設定に加えて、`apps-script/Code.gs` の最新版をApps Scriptに反映してください。
権限は「13 LINE連携」シートで決まります(状態が「有効」の人だけ)。

| 権限 | 経費 | 売上 |
|---|---|---|
| 管理者 | 直接登録。「経費承認」で申請を承認・却下 | 直接登録 |
| それ以外 | 申請(「15 経費申請」シートに保存)。「経費状況」で確認 | 不可 |

申請は、承認されると「05 経費」に入ります。「15 経費申請」シートは最初の申請時に自動で作られます。

使い方は、Botに「日報」「経費」「売上」と送ると表示されます。AIが整理した内容を本人が確認し、「登録」を押すと保存されます。
