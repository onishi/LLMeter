# LLMeter Dashboard

既存の llmeter コマンドとは独立した個人用アプリです。Mac と Web が同じローカルサーバーを使います。外部の集計サービスや CodexBar は不要です。

## 起動方法

Node.js 22 以上と利用するサービスの公式クライアントを PATH に入れて、リポジトリ直下でどちらかを実行します。

- Web だけなら `node web/server.mjs` を実行し http://127.0.0.1:49321/ を開く。
- macOS 13 以上では Xcode Command Line Tools を用意し、`bash mac/build.sh` の後に `open .llmeter/LLMeter.app` を実行。メニューバーのメーターから Web 画面を開く。

Mac 版では、アカウントごとに5時間・7日間の利用枠を同じ列に並べます。未取得・期限切れの枠は「— 未取得」、追加の期間は行内に表示します。Mac 版の枠の分類は `bash mac/test.sh` で検証できます。

Mac 版は起動済みのローカル LLMeter サーバーがあれば再利用します。なければ同梱サーバーを起動し、Mac 版終了時には自分が起動したサーバーだけを停止します。Node や codex の場所が変わったら再ビルドしてください。個人用のアドホック署名です。Web 画面をログイン中ずっと使いたい場合は、[macOS の常駐起動（LaunchAgent）](../mac/README.md) を任意で設定できます。

## アカウント追加

Web で「＋ アカウント追加」からサービスと短い別名を選びます。メールアドレスは使わず、サービスごとに異なる名前を付けてください。各サービス最大12件です。再認証時は同じ名前を指定します。

- **Codex** は「ChatGPT でログイン」からブラウザで認証します。別アカウントを追加するときは認証画面でログイン先を確認してください。[公式 App Server](https://developers.openai.com/codex/app-server/) が OAuth のコールバックとトークン管理を担当します。専用の CODEX_HOME を使い、通常の ~/.codex は読みません。API キーは不要です。
- **Claude** は表示されたコマンドをターミナルで実行し、公式 Claude Code で /login します。以降もこのコマンドで起動してください。CLAUDE_CONFIG_DIR と起動時の statusLine を分けています。ログイン先は /status で確認してください。[Anthropic の条件](https://code.claude.com/docs/en/legal-and-compliance) に従い、独自の Claude.ai ログイン画面やトークン取得は実装していません。[status line](https://code.claude.com/docs/en/statusline) に利用枠が届いたときだけ観測値を保存します。応答がない間、手動更新しても新しい値は取得できません。

設定ルートは ~/.config/llmeter/dashboard/ です。各サービス名（codex または claude）と表示名の下に個別の公式クライアント環境があります。認証情報を含むため共有やコミットを避けてください。削除するには専用環境で公式クライアントからログアウトし、アプリ停止後に該当ディレクトリを設定ルートの外へ移動してください。

5分ごとに収集し、画面は30秒ごとに最新結果を読み込みます。手動収集は10秒間隔です。リセットを過ぎた枠は非表示にします。ローカルの読み取りには認証がないため、信頼できる単一ユーザーの端末を想定しています。

## 別サーバーへの同期（任意）

1. サーバーで `openssl rand -hex 32` で生成した値を環境変数 LLMETER_WRITE_KEY に設定し、`node web/server.mjs --receiver` を実行します。LLMETER_FILE に保存先を指定できます。既定は作業ディレクトリの .llmeter-snapshot.json です。
2. 受信側だけを HTTPS リバースプロキシ経由で公開します。上流 Host は 127.0.0.1:49321 に設定します。**GET はプロキシで閲覧者の認証を必須にしてください。** PUT /api/usage は Bearer ヘッダーをそのまま渡します。Mac の収集サーバーを外部公開しないでください。
3. Mac の設定ルートに sync.json を作成し、権限を 600 にします。

```json
{"url":"https://meter.example.org/api/usage","key":"生成した64文字の小文字16進数"}
```

送信はサービス、表示名、時刻、残量、リセット情報のみです。受信側は1台分の最新一覧を置き換えます。履歴や端末間の統合はありません。Mac がスリープすると更新も止まります。
