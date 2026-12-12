# Knotplane core

Knotplane は、1台の Docker ホスト上で小規模な Web
サービス・Bot・PostgreSQL・Valkey
をプロジェクト/環境単位で運用するためのローカル P0
コントロールプレーンです。SDK/CLI は
[Knotplane/sdk](https://github.com/Knotplane/sdk) を使います。開発では `core` と
`sdk` を同じ親ディレクトリに sibling checkout して、`../sdk` として参照します。

## 起動と初期設定

Docker Desktop（または Docker Engine）を起動してから、`core`
ディレクトリで実行します。管理画面は `http://127.0.0.1:4310`、アプリ公開用
ingress は HTTP `127.0.0.1:8080` / HTTPS `127.0.0.1:8443`
です。いずれも既定ではローカルバインドです。

```bash
docker compose up --build -d
docker compose exec -T control cat /data/setup-token
```

表示された一回限りのトークンで最初の owner
パスワードを設定します。設定完了後にこのトークンは削除されます。デモイメージをサービスに使う場合は先にビルドします。

```bash
docker build -t knotplane-demo:local ./demo
```

CLI の初期化例です。`login`
のパスワードは端末履歴やリポジトリに残さないでください。

```bash
cd ../sdk
npm ci
npm run build
printf '%s' "$KNOTPLANE_PASSWORD" | npm run knotplane -- login --url http://127.0.0.1:4310/api/v1 --password-stdin
npm run knotplane -- state --url http://127.0.0.1:4310/api/v1
```

Web サービスでは `port`、`domains`、環境変数、resource binding、CPU/メモリ/PID
上限を指定できます。binding は同一 environment の PostgreSQL/Valkey
にだけ接続でき、接続情報はサービス実行時に注入されます。画面/API の state
には値そのものを返さず、変数名だけを表示します。

デモサービスは `knotplane-demo:local`、port `3000`、`/health` で動作します。Web
として `port: 3000` を指定し、`demo.localhost` のような `.localhost` domain
を割り当てた場合は `https://demo.localhost:8443/health` で確認できます。

## HTTPS と ACME

開発時の `.localhost` ルートは ingress のローカル自己署名証明書で
`https://<host>.localhost:8443` に接続できます。公開ドメインで ACME HTTP-01
を使う場合は、DNS をこのホストへ向けて 80/443
を外部公開し、メールアドレスを設定して override を起動します。

```bash
KNOTPLANE_ACME_EMAIL=ops@example.com \
  docker compose -f compose.yaml -f compose.acme.yaml up --build -d
```

公開環境では `KNOTPLANE_ROUTE_BIND`、ファイアウォール、DNS、バックアップ、ホスト
OS の更新を明示的に管理してください。Git source は owner が指定した公開 HTTPS の
`.git` URL だけを受け付け、Docker がその remote context を直接取得します。Docker
socket を操作する agent は実質的にホスト root
相当なので、取得元のリポジトリも必ず信頼できるものに限定し、任意ユーザー入力を
deploy source に渡さないでください。信頼できる管理者だけに control plane
とそのホストへのアクセスを許可してください。

## 失敗時の確認と復旧

まず control/agent/ingress のログを確認し、必要なら Compose
サービスだけを再起動します。managed resource
やユーザーデータを手作業で削除しないでください。

```bash
docker compose logs --tail=200 control agent ingress
docker compose restart control agent
docker compose ps
```

バックアップは Compose の `knotplane-data` volume
を丸ごと取得してください。中には control の SQLite (`/data/control.sqlite`)
と、その値を復号する `/data/secret-key`
が一緒にあります。片方だけを復元すると既存の環境変数・resource credential
を復号できません。`knotplane-agent`、`knotplane-routes`、resource ごとの named
volume も、復旧目標に応じて同じ時点で保全します。

## P0 の範囲

これは単一 Docker
ホスト向けです。RBAC/複数ユーザー、課金、水平スケール、外部シークレット管理、バックアップ復元
UI、監査ログ、高可用性は P0
の対象外です。インターネット公開前には、ホスト分離・監視・バックアップ復元試験・脆弱性更新方針を整えてください。

## テスト

通常の型検査とユニットテストです。

```bash
npm test
npm run typecheck
docker compose config
```

実 Docker を触る P0A–P0C スモークテストは opt-in です。新規の、捨ててもよい
Compose プロジェクトだけで実行してください。テストはデータを削除しません。初回は
owner 資格情報を指定した mode `0600`
の一時ファイルだけに保持し、同じファイルを渡すと失敗後の再実行時も login
できます。秘密値は標準出力に表示しません。

```bash
credential_dir=$(mktemp -d)
chmod 700 "$credential_dir"
docker compose -p knotplane-check up --build -d
KNOTPLANE_E2E=1 \
KNOTPLANE_E2E_PASSWORD_FILE="$credential_dir/owner-password" \
node test/e2e/smoke.mjs
```

成功時は project/environment/resource/service が残ります。再実行時は同じ
`KNOTPLANE_E2E_PASSWORD_FILE`
を渡します。テスト用環境の破棄を明示的に選ぶ場合だけ、内容を確認してから
`docker compose -p knotplane-check down -v` を実行してください。この操作は agent
管理のコンテナや resource の named volume を削除しません。これらは必ず別途
inventory
を確認して、捨ててよいインスタンスでだけ個別に清掃してください。スモークテストは
PostgreSQL/Valkey の実 I/O と再起動後の永続化、自己署名 HTTPS、Bot
の停止/開始、デプロイ/ロールバック、環境越境 binding の拒否、control/agent
再起動後の重複なしを検証します。
