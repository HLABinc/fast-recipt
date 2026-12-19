# fast-receipt

経費申請 Google フォームを、レシート画像・Slack の文脈・最小限の質問で埋めるための手順書(`skill/`)。モデルは毎回 Slack キャンバス(フォームの今の質問・entry ID・選択肢・分岐先。GAS が自動更新)を読んで prefill URL を組み立て、ブラウザでレシートを添付する。

- `gas/procedure.html`: AI 向けの手順の正本(Markdown)。GAS がフォームの構成と合わせて Slack キャンバスに書き出す
- `skill/SKILL.md`: キャンバスを読みに行くだけの短い Skill(Claude 用)
- `gas/`: 予算タブ ⇔ フォームの双方向同期(予算タブの編集は数秒、フォームの編集は 5 分前後)と、フォームの構成を Slack キャンバスに書き出す処理(`refreshCanvas`)。本番の更新手順は `docs/migration.md`

## 使い方

- **Claude Desktop**: `skill/` を zip にして Settings → Capabilities → Skills からアップロードする。
- **ChatGPT / Gemini / その他**: Project・Gem などの指示に「経費申請を頼まれたら Slack キャンバス https://app.slack.com/docs/T01DS6D3QL9/F0CMGSYGYEN を読んで、その手順に従う」と貼る。

ブラウザ操作(Claude in Chrome / ChatGPT agent など)があれば添付まで任せられる。なければ URL を開いて自分で添付する。

## 予算やフォームを変えたとき

予算項目の追加・名前の変更・削除は、予算タブと Google フォームの予算 5 問(ハウス名 / ハウス予算項目 / 委員会名選択 / クラブ名選択 / マイプロジェクト選択)のどちらからでもできる。入力の作法は不要。

- 予算タブから: 編集すると数秒でフォームと Slack キャンバスに反映される(`onBudgetChange`)。
- フォームから: 選択肢を編集すると 5 分前後で予算タブと Slack キャンバスに反映される(`periodicSync`)。
- 予算タブに式なしで手入力した行にも集計式(`SUMIFS`)が自動で入る。フォームで追加した選択肢は `｜項目名` なしや半角 `|` でも自動で整う。項目名を変えても `予算額` は保たれ、当期の過去の回答は `プロセスチェックシート` DH・DI の別名対応で集計され続ける。
- 質問の変更(予算の選択肢以外): フォームを直接編集するだけでよい。Slack キャンバスは 5 分以内に更新される。Skill の差し替えは不要。
- 手順の変更: `gas/procedure.html` を直して `clasp push`。次の同期(予算タブの編集か 5 分ごと)でキャンバスに反映される。キャンバスは番号付きリストの中に箇条書きを入れられないので、番号は `- **1.**` の形で書く。

Node 24 以上が必要(依存パッケージなし)。テストは `npm test`。
