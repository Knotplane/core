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

## アプリケーション構成、Private Network、Bindings

Knotplane はVMやIPを設定する代わりに、Project内のアプリケーション構成を
管理します。CanvasではFrontend、Backend、PostgreSQL、Valkeyをノードとして
置きます。各Environmentには専用のPrivate Networkがあり、その中のWebサービスは
名前で相互にHTTP通信できます。接続線を作る必要はありません。

たとえば `backend` がport `3000` なら、同じEnvironmentにあるすべてのサービスから
`http://backend.knotplane.internal:3000` で到達できます。Environmentが異なれば
同じ名前のサービスも分離されます。通信のリクエストとレスポンスは同じ接続を往復する
ため、Canvasの線は通信の一方向を表しません。

Bindingはデータベースの認証情報を安全に渡すため、またはサービス名を環境変数として
アプリに渡してコード側のURL組み立てを省くための任意の宣言です。サービスへの
`links` は後者で、`BACKEND` のような環境変数へ内部URLを注入します。接続先を
利用できる権限やネットワーク経路を新たに作るものではありません。

```json
{
  "resources": {
    "DB": { "type": "postgresql", "name": "db" },
    "CACHE": { "type": "valkey", "name": "cache" }
  },
  "services": {
    "backend": {
      "kind": "web",
      "image": "knotplane-counter:local",
      "port": 3000,
      "bindings": { "DB": "DB", "CACHE": "CACHE" }
    },
    "frontend": {
      "kind": "web",
      "image": "my-frontend:local",
      "port": 3000,
      "bindings": { "BACKEND": { "service": "backend" } }
    }
  }
}
```

上の設定をCLIで適用すると、Frontendには `BACKEND` として
`http://backend.knotplane.internal:3000` が渡されます。IPや接続情報をコピー
する必要はありません。相互にURLを渡したい場合は、双方の `links` を同じ変更に
宣言できます。HTTPリクエスト、再試行、認可の実装はアプリケーション側で行います。
PostgreSQLとValkeyはBindingで指定し、接続URLと資格情報は画面・API・CLIには
返りません。サービス名は小文字のDNS安全な名前にし、URL参照先は同一Environmentの
Webサービスに限られます。

サービスには任意で `preDeploy` を指定できます。これは一つのコマンドを表す
argv配列で、先頭要素が実行ファイル、以降が引数です。shell文字列ではないため、
shell展開・パイプ・リダイレクトは行いません。

```json
{
  "preDeploy": ["npm", "run", "migrate"]
}
```

新しいrevisionのイメージを解決した後、公開routeを切り替える前に、同じEnvironmentと
環境変数でこのコマンドを実行します。終了コード0の場合だけ新revisionへ切り替わります。
失敗時は変更を `partially_failed` として記録し、既存revisionと公開routeをそのまま維持します。
同じrevisionに対して失敗したpre-deployを自動再実行しません。Secretはargvに含めず、通常の
service設定の環境変数として渡してください。DB migrationなどpre-deployが行った副作用は
自動では取り消されないため、migration自体の後方互換性・rollbackはアプリケーション側で
設計してください。

`preDeploy` を省略した再デプロイ・Change・Preview同期では、既存のコマンドを維持します。
`"preDeploy": []` は明示的な解除で、新しいrevisionにはコマンドを保存・実行しません。
空でない指定では、各argv要素は空でない文字列で、先頭は空白だけにできません。

`production` と `prod` は保護されます。CanvasまたはCLIの変更内容を確認して
承認すると適用されます。Previewは本番の構成を独立したResourceとDomainへ複製し、
本番のDBデータ・Secret値・Domainをコピーしません。Previewを閉じるとWorkloadと
公開ルートを停止しますが、永続データは削除しません。

GitHub連携では指定ブランチのpushを自動デプロイし、同一リポジトリのPRにPreviewを
作れます。Webhookの登録と署名、ローカル環境を公開Webhookから到達可能にする方法は
[GitHub連携ガイド](docs/github.md)を参照してください。ローカルの `127.0.0.1` は
GitHubから到達できないため、公開URLまたはトンネルを用意するまで実際のWebhookは
配信されません。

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

Canvasから実行するサービスの再起動は、対象サービスを選んで変更として追加します。
`production` と `prod` では、ほかの変更と同様に承認してから適用されます。再起動は
現在稼働中の所有済みコンテナだけを stop/start し、同じrevisionとcontainer IDを維持して
readinessを確認します。イメージの再ビルド・再デプロイ・データ削除は行いません。

対象は稼働中のWebサービスまたはBotです。PostgreSQL/Valkeyの再起動、複数サービスの
一括復旧、定期的な自動再起動、外部への障害通知はまだこの機能の対象外です。途中で
control planeが再起動した手動再起動は安全のため失敗として記録され、勝手には再実行
されません。通常のCanvas/APIの状態取得もサービスを再起動しません。

Knotplaneの制御情報を復旧するには Compose の `knotplane-data` volumeを丸ごと取得してください。
ここにはcontrolのSQLite（`/data/control.sqlite`）と、その値を復号する`/data/secret-key`が
あります。片方だけを復元すると既存の環境変数・resource credentialを復号できません。

PostgreSQLの論理バックアップを復旧可能に保つには、同じバックアップ時点の次の三つを保全します。

- `knotplane-backups` named volume内の暗号化アーティファクト（`/backups/*.kpgb`）
- `knotplane-agent` named volume内の暗号鍵（agentの`/run/knotplane/postgres-backup.key`）
- `knotplane-data` named volume内のcontrol metadata、`/data/control.sqlite`、`/data/secret-key`

`postgres-backup.key`を失うと既存の`.kpgb`は復号できず、読み出せません。既定の一件あたりの
論理バックアップ上限は64 MiBです（`KNOTPLANE_BACKUP_MAX_BYTES`で1 MiBから512 MiBまで変更可能）。
現時点では自動削除・保持期間管理・冗長なoff-host保存はありません。同一ホスト上の別named volumeは
ホスト障害や誤操作から守る災害対策ではないため、三つを整合した時点で暗号化して外部の安全な保管先へ
複製してください。`knotplane-routes`、resourceごとのnamed volumeも、復旧目標に応じて同じ時点で
保全します。

PostgreSQL resource は Canvas または CLI から論理バックアップを作成できます。バックアップは
Knotplane が作成した暗号化済みスナップショットだけを扱い、復元は同じProjectの新しい
Environmentに新しいPostgreSQL resourceとして行います。稼働中のDB、既存Environment、
既存resourceを上書きする操作はありません。復元後は対象EnvironmentのアプリにBindingを
追加して内容を確認してから、必要な切替を明示的に行ってください。

この最初の実装は `pg_dump` / `pg_restore` による時点バックアップです。PITRではありません。
PITRにはbase backupに加えて継続したWAL archiveと復元可能時刻の管理が必要です。保持期間、
外部保存先、Volume snapshot、外部通知も今後のP1B範囲です。バックアップや復元の失敗はCanvasの
Alert一覧と履歴に残りますが、外部の監視も併用してください。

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

P1Aのアプリケーション構成テストは、保護環境の承認、Frontend・Backend・DB/KVの
Binding、Previewの独立データ、Preview closeを確認します。先にカウンター
イメージを `sdk` checkout から作ります。ControlとAgentを更新するときは、同じ
イメージを同時に二重ビルドしないように `build` と `up --no-build` を分けます。

```bash
cd ../sdk
docker build -f examples/counter/Dockerfile -t knotplane-counter:local .

cd ../core
credential_dir=$(mktemp -d)
chmod 700 "$credential_dir"
docker compose -p knotplane-e2e-p1a build control
docker compose -p knotplane-e2e-p1a up -d --no-build
KNOTPLANE_E2E=1 \
KNOTPLANE_E2E_COMPOSE_PROJECT=knotplane-e2e-p1a \
KNOTPLANE_E2E_URL=http://127.0.0.1:4310/api/v1/ \
KNOTPLANE_E2E_PASSWORD_FILE="$credential_dir/owner-password" \
node test/e2e/p1a.mjs
```

既定のHTTPSポートは `8443` です。検証用Composeで別ポートを使う場合は
`KNOTPLANE_E2E_HTTPS_PORT` と `KNOTPLANE_E2E_URL` にそのポートを渡します。
このテストもデータを削除しません。

Private Networkの検証は、同じEnvironmentの二つのWebサービスが宣言なしで
名前解決し、両方向に実HTTP通信できること、相互URL参照を一つの変更として適用
できること、別Environmentへ到達できないことを確認します。同じ検証用Composeと
owner資格情報を使います。

```bash
KNOTPLANE_E2E=1 \
KNOTPLANE_E2E_COMPOSE_PROJECT=knotplane-e2e-p1a \
KNOTPLANE_E2E_URL=http://127.0.0.1:4310/api/v1/ \
KNOTPLANE_E2E_PASSWORD_FILE="$credential_dir/owner-password" \
node test/e2e/network.mjs
```

P1Bの手動再起動テストは、保護環境で承認前にコンテナが変わらないこと、承認して
適用すると同じcontainer/revisionが再起動されること、readiness回復後もコンテナが
一つだけであること、通常の状態取得が再起動を発生させないことを確認します。

```bash
KNOTPLANE_E2E=1 \
KNOTPLANE_E2E_COMPOSE_PROJECT=knotplane-e2e-p1a \
KNOTPLANE_E2E_URL=http://127.0.0.1:4310/api/v1/ \
KNOTPLANE_E2E_PASSWORD_FILE="$credential_dir/owner-password" \
node test/e2e/restart.mjs
```

PostgreSQL logical backup のE2Eは、アプリのBinding経由でスナップショット前後の行を作成し、
source DBを再起動しても新しい値が保持されること、復元先にはスナップショット時点の値だけが
入ること、source DBは変更されないことを確認します。信頼できるKnotplane生成バックアップしか
復元しません。

```bash
KNOTPLANE_E2E=1 \
KNOTPLANE_E2E_COMPOSE_PROJECT=knotplane-e2e-p1a \
KNOTPLANE_E2E_URL=http://127.0.0.1:4310/api/v1/ \
KNOTPLANE_E2E_PASSWORD_FILE="$credential_dir/owner-password" \
node test/e2e/backup.mjs
```

Pre-deploy command のE2Eは、保護環境で成功したargv形式のcommandだけを新しいrevisionの
切替前に実行すること、失敗したcommandでは既存revisionと公開routeが維持されることを確認します。
commandはshell文字列として評価されず、配列の先頭を実行ファイルとして扱います。

```bash
KNOTPLANE_E2E=1 \
KNOTPLANE_E2E_COMPOSE_PROJECT=knotplane-e2e-p1a \
KNOTPLANE_E2E_URL=http://127.0.0.1:4310/api/v1/ \
KNOTPLANE_E2E_PASSWORD_FILE="$credential_dir/owner-password" \
node test/e2e/pre-deploy.mjs
```
