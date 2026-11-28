# RemoteLLM 設計

対象は要求仕様 1.1。作業フォルダには仕様書のみがあり、Git メタデータと実行コードはなかった。製品名の仮称に作業フォルダ名を使う。

## Phase 0 実環境

- Windows の Node.js 24.13.0、Git、Edge を確認した。Pi は Windows の PATH にはなく、同じノート PC の WSL Ubuntu 上に npm 版 `@earendil-works/pi-coding-agent` 1.6.0 がある。設定は WSL ユーザーの `~/.pi/agent` にあり、既定は `qwen-gpu/qwen3.8-flash-next-ud-iq3_xxs`。確認時の既定セッションディレクトリにはファイルがなく、設定ディレクトリの第一階層に単独の拡張は見つからなかった。プロジェクトに固有の拡張はプロジェクトごとに確認する。
- WSL 側の既存 SSH 転送から `127.0.0.1:18080/health` が 200 を返した。自宅 GPU サーバーは Ubuntu 24.04.4 LTS、`strata-llm.service` はユーザーサービスで active かつ enabled、`Linger=yes`。サーバー側の `/v1/models` は認証なしで 401 を返した。資格情報は表示していない。
- 現在の GPU サーバーの有線 NIC は `enp4s0`。`192.168.10.20` と MAC `D8:43:AE:12:D1:4E` を SSH で照合し、PCI デバイスの wakeup 属性は `enabled` だった。UEFI の現在の起動先と起動順先頭は Ubuntu（`0001`）、Windows Boot Manager（`0000`）は次。GRUB 設定は `GRUB_DEFAULT=0`。S5 からの復帰とシャットダウン後の待機電源、WoL 後の実際の起動先は要実測。Windows の Tailscale サービスと GPU サーバーの `tailscaled` は見つからなかった。LAN の既定ゲートウェイは確認できたが、ルーターや別の常時稼働機器の機種・中継可否は未確認。

## 連携・既存ソフトの比較

| 選択肢 | 確認した範囲と判断 |
|---|---|
| Pi 1.6.0 RPC | インストール済みパッケージの `rpc.md`、`rpc-commands.md`、`rpc-extension-ui.md`、`json.md` および bash ツール実装を確認。JSONL の指示・応答、`agent_settled`、入力 UI、構造化終了コードを利用できる。既存の実行環境とプロセス境界を得られるので採用。 |
| Pi SDK / 拡張単体 | SDK はセッションをホストプロセスに埋め込む。既存 WSL 実行環境をそのまま使うにはホスト側も WSL に置く必要がある。単独の拡張は既存セッションから呼ぶ用途に適し、スマホ単独の新規開始には常駐実行管理が別途必要。 |
| [remote-pi-app](https://pi.dev/packages/remote-pi-app) 0.7.7、MIT | QR とリレーによるモバイル操作。セッション共有と Unix ソケットの利用を確認。Windows ノート PC での新規セッション管理および独立した GPU 起動を満たす実測根拠は得られていない。 |
| [@jmfederico/pi-web](https://github.com/jmfederico/pi-web) 1.202611.6、MIT | 最も近く、ブラウザからのプロジェクト・セッション、バックグラウンド実行、Windows 用試験構成がある。`node-pty` を含む別のランタイム運用が必要。WSL の既存 Pi 設定、通知、端末ごとの権限、GPU 起動を要求通りに組み合わせる導入・検証が別途必要。 |
| [@yunazgr/pi-companion](https://github.com/ygrip/pi-companion) 0.4.2、MIT | PWA、ペアリング、差分、steer、Windows のユーザータスクに対応。現行の設計は Pi 側でのセッション共有を軸とし、セッション別端末権限は作者の今後の項目。 |
| [pi-codex-app-server](https://github.com/Lqm1/pi-codex-app-server) 0.1.2、Apache-2.0 | Codex クライアント向けの互換プロトコル。ChatGPT モバイルでの経路には Codex の接続を使うため、今回の標準クライアントには採用しない。 |

既存製品の Windows 操作・ローカル推論・通知の組み合わせは公開ソース・資料で比較し、インストール実験は行わない。Pi の標準 RPC を再利用し、開発ホスト・スマホ UI・電源中継に必要な機能を実装する。 [Pi CLI](https://docs.pi.dev/latest/cli-integration) [Pi SDK](https://docs.pi.dev/latest/sdk)

## 実装方針

- Windows ユーザー権限の Node.js 常駐プロセスが状態の権威になる。登録はローカル管理 GUI/CLI から Windows の実在する絶対ディレクトリに限定し、リンク・ジャンクション経由を拒否する。WSL から同じ Windows ファイルを編集し、既存 Pi の作業文脈を使う。Pi は OS ユーザー権限を持つので、登録や端末権限による API の範囲制御とは別に、プロジェクトと拡張を信頼する必要がある。
- Pi は既存の 1.6.0 を使い、明示したプロバイダー、モデル、ベース URL を RPC の状態で照合する。専用 Pi セッションディレクトリ、アプリの UUID と Pi の実 ID を保持し、既存 CLI の履歴・設定は移行しない。Pi の拡張と作業ツールはそのユーザー権限で動作する。モデルを変えられる拡張やコマンドは管理者が確認の上で利用する。GUI に任意 RPC、専用の任意シェル操作 API は設けない。
- 実行 ID とクライアント要求 ID を SQLite に記録する。セッションの状態、ツールとテキストのイベント、回答済み状態を保存する。要求の内容と送信者を照合した上で再送時に同じ記録を返す。履歴は連番カーソル、長時間 HTTP ポーリング、古いページの追加読込で同期する。GUI と実行管理のライフサイクルは独立する。
- Git 作業ツリーまたはディレクトリが重なる実行は直列化する。空き枠を超えた指示は待機させ、再起動時の再送は行わない。追加指示は RPC の steer / follow_up を区別し、停止時はキューを消して abort する。Pi の中断後にプロセスの残存を確認する。WSL の子サブリーパーで Linux 側の子孫を待機する。WSL から Windows に別起動したプロセスなど追跡できない処理が残る可能性は運用上の制約として扱う。
- ソース差分は Git の HEAD と現在の作業ツリーを比較する。既存変更を含む旨を表示する。未追跡テキストはサイズを制限して表示し、Git 未使用時は Pi の会話およびツールログから実編集を確認する。
- PC とスマホは同じレスポンシブ PWA を使う。入力には確認、選択、短文、編集フォームを用意し、先に確定した回答を採用する。表示はテキストと許可した Markdown 要素に限定する。iOS のホーム画面追加、通知許可等は実環境で検証する。Web Push は明示購読時のみ有効。外部 Push プロバイダーに暗号化して送る情報は固定の通知種別と該当画面を開くための識別子。
- アプリはループバックで待ち受け、外部接続は HTTPS の Tailscale Serve を使う。Serve の HTTP 転送で維持される Host と HTTPS ヘッダーを照合し、Funnel を示すヘッダーを拒否する。端末別セッション Cookie、登録解除、同一オリジン検証、プロジェクト権限を併用する。端末登録コードはローカル管理操作で発行する。アプリの権限と Tailscale の制御はそれぞれ適用される。 [Tailscale Serve](https://tailscale.com/docs/reference/tailscale-cli/serve) [転送ヘッダーの実装](https://github.com/tailscale/tailscale/blob/main/ipn/ipnlocal/serve.go)
- WoL は自宅側の別ホストで同じアプリの電源専用プロファイルを動かし、スマホと PC のどちらも中継の HTTPS 画面に直接接続する。中継サービスは固定 MAC とブロードキャストに送信し、固定 API のネットワーク到達、認証、モデル一覧、最小推論を順に確認する。操作の重複抑止と失敗状態を持たせる。GPU サーバー・Windows・スマホは tailnet へ参加し、GPU 推論へのアクセスは Windows の SSH 転送と自宅中継からのプローブに限定する。 [Tailscale の WoL 構成例](https://tailscale.com/blog/wake-on-lan-tailscale-upsnap)

要件 ID と試験の対応、現時点の制約は [受け入れ試験](ACCEPTANCE.md) に記録する。
