# RemoteLLM

Windows ノート PC 上の Pi を、PC とスマートフォンのブラウザから操作する開発用 GUI です。開発ファイル、会話、Pi はノート PC にあり、GPU サーバーはローカル LLM の推論を担当します。

## Windows で起動

Node.js 24.13.0、Git、WSL Ubuntu にインストール済みの Pi 1.6.0 が必要です。設定例は検証に使った Pi と GPU モデルを参照します。

セットアップ済みの PC では、リポジトリのルートにある `RemoteLLM.exe` をダブルクリックします。実行管理がバックグラウンドで起動し、Edge または Chrome が専用のアプリウィンドウとして操作画面を開きます。開いているブラウザのタブには混ざらず、専用プロファイル `%LOCALAPPDATA%\RemoteLLM\browser` を使うためブラウザを閉じても残ります。PC のローカルブラウザは起動時に登録され、通知を使う初回だけそのウィンドウで通知を許可します。Edge と Chrome のどちらも無い PC は既定のブラウザを開きます。

### Git から取得した場合の初回セットアップ

```powershell
npm ci
if (-not (Test-Path -LiteralPath config.local.json)) {
  Copy-Item -LiteralPath config.windows.example.json -Destination config.local.json
}
node src/cli.mjs doctor
npm run build:launcher
```

生成した `RemoteLLM.exe` を開きます。「プロジェクトを管理」で既存フォルダの絶対パスを登録し、セッションを作成します。Pi は現在の Windows ユーザーと WSL ユーザーの開発環境で稼働します。

| 目的 | 参照先 |
|---|---|
| 設計、既存 Pi 連携、候補比較 | [設計書](docs/DESIGN.md) |
| 常駐、スマホ、Tailscale、通知、GPU 中継、更新と復旧 | [導入・運用手順](docs/OPERATIONS.md) |
| 要求別の実装状況、試験手順、結果と制約 | [受け入れ試験](docs/ACCEPTANCE.md) |
| 製品要求 | [要求仕様書](docs/PiRemote_GUI_REQUIREMENTS.md) |

`npm test` で自動試験、`npm run build` で JavaScript の構文検証を実行できます。実際の Pi・GPU と Edge による試験手順は受け入れ試験を参照してください。
