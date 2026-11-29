# fast-receipt

経費申請 Google フォームを、レシート画像・Slack の文脈・最小限の質問で埋めるための手順書(`skill/`)。モデルは毎回 Slack キャンバス(フォームの今の質問・entry ID・選択肢・分岐先。GAS が自動更新)を読んで prefill URL を組み立て、ブラウザでレシートを添付する。送信はユーザーの確認後。

- `gas/procedure.html`: AI 向けの手順の正本(Markdown)。GAS がフォームの構成と合わせて Slack キャンバスに書き出す
- `skill/SKILL.md`: キャンバスを読みに行くだけの短い Skill(Claude 用)
- `gas/`: 予算タブ → フォームの選択肢の自動同期(予算タブを編集すると走る)と、フォームの構成を Slack キャンバスに書き出す処理(`refreshCanvas`)。本番の移行手順は `docs/migration.md`

## 使い方

- **Claude Desktop**: `skill/` を zip にして Settings → Capabilities → Skills からアップロードする。
- **ChatGPT / Gemini / その他**: Project・Gem などの指示に「経費申請を頼まれたら Slack キャンバス https://app.slack.com/docs/T01DS6D3QL9/F0CMGSYGYEN を読んで、その手順に従う」と貼る。

ブラウザ操作(Claude in Chrome / ChatGPT agent など)があれば添付まで任せられる。なければ URL を開いて自分で添付する。

## 予算やフォームを変えたとき

- 予算の追加・終了: 予算タブを編集するだけ。フォームとキャンバスに数秒で反映される(`docs/migration.md`)。
- 質問の変更: フォームを直接編集するだけでよい。キャンバスは 1 時間以内に更新される。Skill の差し替えは不要。
- 手順の変更: `gas/procedure.html` を直して `clasp push`。次の更新(予算タブの編集か 1 時間ごと)でキャンバスに反映される。キャンバスは番号付きリストの中に箇条書きを入れられないので、番号は `- **1.**` の形で書く。

Node 24 以上が必要(依存パッケージなし)。テストは `npm test`。
