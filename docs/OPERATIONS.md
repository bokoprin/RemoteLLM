# 導入・運用

## Windows ノート PC

セットアップ済みの PC では、リポジトリ直下の `RemoteLLM.exe` をダブルクリックします。既存の実行管理が動いていれば再利用し、Edge または Chrome を `--app` と専用プロファイル `%LOCALAPPDATA%\RemoteLLM\browser` で起動し、操作画面を独立したウィンドウとして開きます。普段のブラウザのログイン状態や拡張は使わず、プロセスも別なのでブラウザを閉じても操作画面は残ります。Edge と Chrome のどちらも無い PC は既定のブラウザを開きます。PC の登録は起動時に行われますが、通知を使う初回はそのウィンドウで通知を許可します。普段のブラウザで開いていた端末登録は残るので `node src/cli.mjs devices` で確認し、不要なら `node src/cli.mjs device-revoke "<端末ID>" --confirmed` で解除します。実行管理を開き直すと専用ウィンドウがもう1つ開くため、古いウィンドウは閉じます。ショートカットを作る場合は、実行ファイルをリポジトリ内に置いたまま、ショートカットだけをデスクトップなどに置きます。

Git から取得した場合は `npm ci` と `npm run build:launcher` で実行ファイルをビルドします。ランチャーは Windows の .NET Framework と同じフォルダのアプリ一式を使用します。起動時のエラーの詳細はデータディレクトリの `launcher.log` で確認できます。

### CLI で起動する場合

1. Node.js 24.13.0 と Git for Windows を用意し、通常の Windows ユーザーでリポジトリを開く。Pi は同じノート PC の WSL Ubuntu で動かす。
2. `npm ci`、`npm run build`、`npm test` を実行する。既存の `config.local.json` がなければ `config.windows.example.json` をコピーする。実行ファイル、CLI JavaScript、プロバイダー、モデル ID、ベース URL を実環境に合わせる。
3. `node src/cli.mjs doctor` で対応 Pi の版を確認し、`npm start` で起動する。Windows の [ローカル画面](http://127.0.0.1:43120/) で登録コードを入力する。
4. 別の PowerShell から `node src/cli.mjs status` で常駐状態を確認する。停止は `node src/cli.mjs stop` を使い、再度 `status` で終了を確認する。実行中なら Pi に中断を要求し、実行管理は最大25秒、WSL 側の終了を待つ。残存処理を確認できなかったセッションは中断扱いとなる。

登録と権限はローカル端末で設定する。

```powershell
node src/cli.mjs device-issue "Windows PC" admin
node src/cli.mjs project-add "C:\開発\既存 プロジェクト" "既存プロジェクト"
node src/cli.mjs projects
node src/cli.mjs device-issue "スマートフォン" control "<プロジェクトID>"
node src/cli.mjs devices
node src/cli.mjs device-revoke "<端末ID>" --confirmed
```

`admin` はループバック画面でのプロジェクト登録・解除も許可する。`control` は指定したプロジェクトの閲覧と実行操作、`read` は閲覧のみ。複数のプロジェクト ID を渡せる。`'*'` は将来登録したプロジェクトにも適用される。解除すると、その端末の操作と待機中の履歴取得が失効する。ブラウザの登録は30日で期限切れとなる。

開発権限のある端末で自然文を指示すると、Pi は現在の OS ユーザーと同等の開発権限でツールを使う。プロジェクト権限は RemoteLLM の API の境界である。Pi の全ツールに共通の必須承認は設定していない。プロジェクト内の設定・拡張・ツール出力、OS の同一ユーザーで動く既存 CLI を信頼できる環境で使う。アプリ経由の競合は同一作業ツリー単位で直列化する。外から直接実行するエディタ、CLI や他のツールも操作時に調整する。

GUI を閉じてもバックグラウンドの Node プロセスは継続する。Windows ログオン後に自動起動したい場合は、通常ユーザーで以下を登録する。既存の同名タスクがあれば確認する。

```powershell
$remoteLlmRoot = (Resolve-Path .).Path
$remoteLlmNode = (Get-Command node.exe).Source
$remoteLlmArgs = '"{0}" --config "{1}" serve' -f (Join-Path $remoteLlmRoot 'src\cli.mjs'), (Join-Path $remoteLlmRoot 'config.local.json')
$remoteLlmAction = New-ScheduledTaskAction -Execute $remoteLlmNode -Argument $remoteLlmArgs -WorkingDirectory $remoteLlmRoot
$remoteLlmUser = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
$remoteLlmTrigger = New-ScheduledTaskTrigger -AtLogOn -User $remoteLlmUser
$remoteLlmPrincipal = New-ScheduledTaskPrincipal -UserId $remoteLlmUser -LogonType Interactive -RunLevel Limited
$remoteLlmSettings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero)
Register-ScheduledTask -TaskName 'RemoteLLM' -Action $remoteLlmAction -Trigger $remoteLlmTrigger -Principal $remoteLlmPrincipal -Settings $remoteLlmSettings
```

`Start-ScheduledTask -TaskName 'RemoteLLM'` で手動開始できる。停止には CLI の `stop` を使う。自動起動を外すにはタスクを無効にする。この構成の開発側は Windows ログオン、WSL と GPU SSH 転送の稼働を前提とする。

## 宅内 LAN からの接続（Tailscale なし）

同じ宅内 LAN に接続しているスマートフォンや他の端末から Tailscale を使わずに直接接続する場合は、`config.local.json` に `"lanAccess": true` を設定します。

1. `config.local.json` に `"lanAccess": true` を追加して RemoteLLM を再起動します。待受アドレスが `0.0.0.0:43120` になり、RFC 1918 プライベート IPv4（`10.x.x.x` / `172.16-31.x.x` / `192.168.x.x`）および `<ホスト名>.local` からの接続が許可されます。
2. Windows ファイアウォールで TCP ポート `43120`（プライベートネットワーク）の受信を許可します。
3. スマートフォンのブラウザで `http://<PCのIPアドレス>:43120` または `http://<PCのホスト名>.local:43120` を開き、ローカルの端末発行または CLI（`remotellm device-issue "スマートフォン" control '*'`）で発行した登録コードを入力します（セキュリティ上、LAN 経由では `admin` 端末の登録はできません）。
4. 宅内 LAN 接続は HTTP のため、Web Push 通知には対応していません（Web Push を使う場合は引き続き Tailscale の HTTPS 経路を利用します）。

## スマートフォンと Tailscale

1. Windows、スマホ、GPU サーバー、WoL 中継機を同じ tailnet に参加させる。Tailnet の HTTPS と MagicDNS を設定する。Windows のネットワークを切り替えてもアプリを使うには、ノート PC を起動し、Windows ログオンと WSL の実行を維持する。
2. 管理者側でスマホから Windows と中継の HTTPS 443、Windows と中継から GPU の SSH 22 を許可する。スマホから GPU の SSH と推論 API を許可しない。既存の広範な許可がある場合、ルールが追加式であることを踏まえて既存ルールを点検する。ポート転送や Funnel は使わない。
3. Windows の `config.local.json` に `"publicOrigin": "https://laptop-name.example.ts.net"` を設定する。電源中継にも同様に自身の `publicOrigin` を設定する。開発側に `wakeOrigin`、中継側に `devOrigin` を設定すると、各画面のリンクから移動できる。中継URLは、PC停止中にも開けるようスマホに保存する。
4. Windows で `tailscale serve --bg http://127.0.0.1:43120`、中継で `tailscale serve --bg http://127.0.0.1:43121` を実行する。`tailscale serve status` で発行 URL と転送先を確認する。ローカルで動作とループバック待受を確認した後に有効にする。
5. スマホのブラウザで開発の HTTPS URL を開き、Windows で発行したスマホ用コードを入力する。中継の HTTPS URL は中継側で発行した別のコードを使う。iPhone では Safari の共有メニューからホーム画面に追加する。Android では使用ブラウザのインストール操作を選べる。ホーム画面アプリと通常のブラウザで登録状態が異なる場合は、使う方で登録する。
6. 開発画面の「端末設定」で通知を有効にし、OS 側でも許可する。完了・失敗・入力要求を通知から開けるか確認する。iOS/iPadOS のホーム画面 Web App での Web Push は 16.4 以降が対象。通知はブラウザの Push サービスへ送る固定ラベルとセッション UUID のみで構成される。設定の `pushSubject` に運用者の連絡先 URL または `mailto:` を指定できる。 [Apple Web Push](https://developer.apple.com/documentation/usernotifications/sending-web-push-notifications-in-web-apps-and-browsers) [Tailscale Serve](https://tailscale.com/docs/reference/tailscale-cli/serve)

スマホでプロジェクトフォルダを選ぶには、Windows の `config.local.json` の `remoteProjectRoot` に、Git 作業ツリーの外にある既存フォルダの絶対パスを設定する。全プロジェクトの操作権限を持つ端末で「Projects」のフォルダ追加アイコンを押すと、設定先から階層をたどり、各フォルダの登録状況を確認できる。「このフォルダを登録」で既存フォルダを登録でき、「新規フォルダ」で表示中のフォルダに作成して登録できる。Git のプロジェクトは作業ツリーのルートフォルダで登録する。

個人 tailnet 向けの接続許可の例。既存ネットワークの管理経路とサービスは個別に点検する。

```json
{
  "tagOwners": {
    "tag:remotellm-laptop": ["autogroup:admin"],
    "tag:remotellm-relay": ["autogroup:admin"],
    "tag:remotellm-gpu": ["autogroup:admin"]
  },
  "grants": [
    {
      "src": ["phone-owner@example.net", "tag:remotellm-laptop"],
      "dst": ["tag:remotellm-laptop", "tag:remotellm-relay"],
      "ip": ["tcp:443"]
    },
    {
      "src": ["tag:remotellm-laptop", "tag:remotellm-relay"],
      "dst": ["tag:remotellm-gpu"],
      "ip": ["tcp:22"]
    }
  ]
}
```

WSL の既存 `qwen-gpu-tunnel.service` は LAN 経路から GPU のループバック推論 API へ転送する。外部から利用する場合は、先に WSL から GPU の tailnet アドレスへの通常 SSH を確認し、公開鍵で非対話接続できる状態で接続先を差し替える。SSH のホスト鍵は既存の信頼できる鍵と照合する。ローカル転送先 `127.0.0.1:18080` が維持されれば Pi の `models.json` を変更する必要はない。Windows が tailnet に入っても WSL 側の経路・名前解決を個別に確認する。

## 自宅側の GPU 起動中継

自宅LANに有線で到達でき、GPU・ノートPC停止時にも通電とネット接続が続く機器を選ぶ。Node.js を実行できる Linux 機器を前提とする。管理者権限は OS の初期設定に使い、常駐は専用の一般ユーザーで稼働させる。

開発画面から GPU を正常停止する場合は、Windows 側の `config.local.json` の `gpu.shutdownSshTarget` に `user@hostname` を指定できる。Windows の OpenSSH がホスト鍵を確認済みで、対象ユーザーが `sudo -n /sbin/poweroff` を実行できることが前提。ON 操作は従来の WoL 経路を使用する。OFF 操作では SSH の受付と、その後に SSH へ到達できるかを表示する。物理的な電源状態の確認は管理機器などで行う。

1. `npm ci --omit=dev` で導入し、`config.wake.example.json` を中継用の設定にコピーする。実機の有線 MAC、対象 LAN のブロードキャスト、GPU の tailnet SSH アドレス、モデル、API キーファイルを指定する。キーは中継専用ユーザーだけが読めるファイルに置く。GPU を検証した実環境では `enp4s0`、MAC `D8:43:AE:12:D1:4E`、LAN `192.168.10.0/24`。
2. 中継自身から GPU へ、SSH のローカルポート転送を別サービスで維持する。たとえば中継の専用ユーザーで `ssh -NT -o BatchMode=yes -o ExitOnForwardFailure=yes -o ServerAliveInterval=15 -o ServerAliveCountMax=3 -L 127.0.0.1:18080:127.0.0.1:18080 user@gpu-name.example.ts.net` を使用する。GPU 停止後の復帰に備え、`Restart=always` と `RestartSec=5` を設定する。GPU 側の SSH 鍵の権限とループバック推論ポート転送先を制限する。
3. 中継を `node src/cli.mjs --config /etc/remotellm/wake.json serve` で起動し、中継側で `node src/cli.mjs --config /etc/remotellm/wake.json device-issue "スマートフォン" wake` を実行する。必要なら PC 向けコードも発行する。Tailscale の HTTPS を有効にして、各端末で中継の画面を登録する。端末解除も中継側の CLI で実施する。
4. GPU が稼働した状態で中継の画面を開き、状態が推論可能になることを確認する。起動要求前に API のヘルス、モデル一覧と最小推論を確認し、到達できない場合に固定MACへWoLを送る。通常の SSH 到達と推論可否は別の状態として表示する。
5. 現地で復旧できる機会に S5 の試験を行う。GPUを正常シャットダウンし、UEFI の PCIe Wake / WoL、NIC の `Supports Wake-on` と `Wake-on: g`、待機電源、Ubuntu を優先する起動順、`tailscaled`、`strata-llm.service` とユーザー linger を確認する。有線LAN内での S5 起動、tailnet からの起動、ノート PC 停止・スマホ回線からの起動の順に試す。失敗した場合は中継到達、ブロードキャスト、リンクLEDと待機電源、Ubuntu起動、tailnet SSH、モデル一覧と最小推論の順に切り分ける。S5 非対応なら、対象機器の BMC/IPMI またはルーターの対応電源管理機能を検討する。 [Tailscale の WoL 構成例](https://tailscale.com/blog/wake-on-lan-tailscale-upsnap)

中継の systemd サービス例。パス、ユーザー、データ場所は設置先に合わせる。`dataDir` を設定する場合、専用ユーザーの所有と読み書き権限を確認する。

```ini
[Unit]
Description=RemoteLLM GPU Wake Relay
Wants=network-online.target
After=network-online.target tailscaled.service

[Service]
Type=simple
User=remotellm
WorkingDirectory=/opt/remotellm
Environment=REMOTELLM_CONFIG=/etc/remotellm/wake.json
ExecStart=/usr/bin/node /opt/remotellm/src/cli.mjs serve
ExecStop=/usr/bin/node /opt/remotellm/src/cli.mjs stop
Restart=on-failure
UMask=0077
TimeoutStopSec=35

[Install]
WantedBy=multi-user.target
```

## 更新、保存、障害復旧

- Windows の既定データは `%LOCALAPPDATA%\RemoteLLM\dev`。中継の既定はサービスユーザーのホーム下 `RemoteLLM/wake`。SQLite は会話・ツールイベント・端末・監査を保持し、`pi/` は Pi の保存コンテキストを保持する。SQLite の監査に指示本文や API キーは入れない。会話ログとソース差分は機密として扱う。
- Pi の observer は、`pi/observer/<セッションID>.ndjson` に実行とツールの開始・終了を追記する。Windows では既定でエクスプローラーから `%LOCALAPPDATA%\RemoteLLM\dev\pi\observer` を開ける。各行には実行 ID と時刻があり、ツールの開始・終了は呼び出し ID で対応する。所要時間、Pi が報告した終了コード、シェル出力の既知のエラーを確認できる。
- 観察ログに残す対象は、ツール引数のパス、シェルコマンドから認識できた操作名、ADB インストールに現れる APK のパス候補。引数全体とテキスト出力は、同じ Pi 起動内で照合できる指紋として記録する。`executionMs` は Pi が報告したツール実行時間、`elapsedMs` は開始イベントから終了イベントまでの時間。取得できない値は `null` になる。
- バックアップは `stop` と `status` で停止を確認してから、データディレクトリ全体とローカル設定をアクセス制限のある場所へコピーする。同じユーザーで復元し、認証・セッション・Pi を再確認する。履歴を全消去する場合は停止後にデータの保存先を空の専用ディレクトリへ切り替える。旧ディレクトリを削除する場合は、バックアップと絶対パスを確認し、開発フォルダと区別する。セッション個別の物理削除は未対応。
- 更新前にコミット ID と依存ロック、データのバックアップを記録する。新しい版で `npm ci`、`npm test`、`doctor`、試験セッションの順に確認する。戻す場合は前のコード・ロックと対応するデータを同時に復元する。Pi の版は起動時に固定値と照合する。Pi の更新は別途試験したうえで対応版を変更する。
- Pi が終了すると作業結果と所要時間が確定する。入力欄の上に子プロセスの終了待ちが表示されている間は、作業フォルダのロックが維持される。残存処理の確認が必要になった場合は、Pi、WSL の子孫、WSL から別起動した Windows プロセスを確認する。`node src/cli.mjs recover "<セッションID>" --confirmed` で作業フォルダのロックを解除できる。WSL のリースが残っている場合は解除を拒否する。次の指示はセッションを開いて明示的に送る。
- 「ホストに接続できません」では Windows の常駐状態、スリープ、ブラウザの URL、tailnet の順に確認する。Pi の起動失敗は `doctor`、WSL からの GPU トンネル、プロバイダー・モデル・ベース URL の一致を確認する。入力形式や拡張を切り分けるときは試験用設定で調査する。

## ソフトウェアと機能対応

| 構成 | 版・ライセンス | 利用範囲 |
|---|---|---|
| Node.js | 検証時24.13.0、MIT および同梱ライセンス | HTTP、SQLite、プロセス管理 |
| Pi Coding Agent | 1.6.0、MIT | 既存の設定・ツール・スキル・拡張、RPC、セッション保存 |
| marked | 18.3.0、MIT | Markdown のトークン化。UI は許可した DOM のみ組み立てる |
| web-push | 3.6.7、MPL-2.0 | VAPID、通知暗号化と送信 |
| playwright-core | 1.65.1、Apache-2.0、開発依存 | Windows の既存 Edge を使う試験 |

依存するパッケージと版は `package-lock.json`、各ライセンス本文は `npm ci` 後の各パッケージで確認できる。Windows・WSL・Git・Python 3・Tailscale は環境側の依存。

| Pi | GUI の対応 |
|---|---|
| 通常の指示、steer、follow_up、abort | 対応。指示が適用されるタイミングを表示 |
| テキスト逐次応答、ツール名・引数・ログ・終了コード | 対応。Pi が報告した値を表示し、長い出力は表示上限あり |
| confirm / select / input / editor | RPC 中継。Pi がタイムアウトを指定した場合は拡張が結果を扱う。管理側の停止・再起動は肯定応答を送らない |
| notify / setStatus / setWidget / setTitle | 拡張通知はログへ。専用ウィジェット・TUI 編集は未対応 |
| シェルと開発ツール | WSL ユーザーの環境を再利用。Windows 実行ファイルを別起動した場合の残存確認は手動 |
| モデル切替、思考レベル変更、添付、CLI の既存セッション取込、任意スラッシュコマンド | 設定済みローカルモデルへ固定し、これらの GUI 操作は未対応 |
