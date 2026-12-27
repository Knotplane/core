# Knotplane core

Knotplane は、1台の Docker ホスト上で小規模な Web
サービス・Bot・PostgreSQL・Valkey
をプロジェクト/環境単位で運用するためのローカル P0
コントロールプレーンです。SDK/CLI は
[Knotplane/sdk](https://github.com/Knotplane/sdk) を使います。開発では `core` と
`sdk` を同じ親ディレクトリに sibling checkout して、`../sdk` として参照します。

## 起動と初期設定

管理画面は React と TanStack Router で実装しています。`npm start` は起動前に `dist/web` を生成し、Controlがその静的成果物を配信します。開発用依存が入ったcheckoutでは、次だけで初回起動まで完了します。

```bash
npm ci
npm start
```

画面を編集する時は、1つ目のターミナルで `npm start`、2つ目で `npm run dev:web` を実行します。Viteの開発サーバーは `/api` を `http://127.0.0.1:4310` へproxyします。異なるControl URLを使う場合は `KNOTPLANE_CONTROL_URL` を設定してください。

Dockerの`control`イメージはビルド段階で`dist/web`を生成し、実行時には開発用依存を含めずに`node src/control/main.ts`を起動します。ホスト上でも同じ最小実行環境を作る場合は、開発用依存を入れた状態で`npm run build:web`を実行してから`npm ci --omit=dev`を実行し、`node src/control/main.ts`で起動します。`npm start`は開発用依存を必要とします。

Docker Desktop（または Docker Engine）を起動してから、`core`
ディレクトリで実行します。管理画面はブラウザから `http://localhost:4310`、アプリ公開用
ingress は HTTP `127.0.0.1:8080` / HTTPS `127.0.0.1:8443`
です。いずれも既定ではローカルバインドです。

```bash
docker compose up --build -d
docker compose exec -T control cat /data/setup-token
```

ソースcheckoutを置かず、公開済みのDockerイメージだけで導入する場合は、
[ビルド済みイメージでの導入](docs/release-images.md)を使います。`compose.release.yaml` に
release tagを指定すれば、`docker compose pull` と `up -d` だけでControlとAgentを起動できます。
private GHCR packageを使う場合は、先にpackage読取権限のあるDocker loginが必要です。

表示された一回限りのトークンとパスキーで最初の管理者を登録します。復旧キーは必ず安全な場所に保管してください。登録完了後にセットアップトークンは削除されます。リモート Linux や独自ドメインの初期設定は[パスキー設定](docs/passkeys.md)を参照してください。デモイメージをサービスに使う場合は先にビルドします。`demo/` は `src/bundled/templates/starters/demo/` への互換リンクです。

```bash
docker build -t knotplane-demo:local ./demo
```

CLI の初期化例です。`login` プロンプトでは最初の管理者登録で控えた復旧キーも使えます。端末履歴やリポジトリに残さないでください。

```bash
cd ../sdk
npm ci
npm run build
printf '%s' "$KNOTPLANE_PASSWORD" | npm run knotplane -- login --url http://127.0.0.1:4310/api/v1 --password-stdin
npm run knotplane -- state --url http://127.0.0.1:4310/api/v1
```

## アプリ利用者の認証

管理画面の「アプリ認証」では、ProjectとEnvironmentに属するサービスへ利用者用の認証を追加できます。Knotplaneのownerやチームメンバーとは別のユーザーテーブルとセッションを使うため、アプリ利用者がControl Planeを操作する権限は持ちません。

設定時にアプリの正確なOriginを登録します。公開APIはそのOriginからのブラウザリクエストだけを受け付けます。アプリは次のJSON APIを使います。返された `token` はアプリ側で利用者のセッションとして保護して保持し、確認とログアウトでは `Authorization: Bearer <token>` を送ります。

```text
POST /api/v1/app-auth/public/apps/<app-id>/sign-up
POST /api/v1/app-auth/public/apps/<app-id>/login
POST /api/v1/app-auth/public/apps/<app-id>/session
POST /api/v1/app-auth/public/apps/<app-id>/logout
POST /api/v1/app-auth/public/apps/<app-id>/password-reset/complete
```

利用者の `password-reset/request` は常に同じ受理結果を返します。登録済みメールアドレスだけが管理画面の保留一覧に入り、管理者はそこから1時間で失効し一度しか使えないパスワード再設定URLを発行できます。URLのトークンはfragmentに含めるため、アプリのサーバーやRefererには送られません。アプリの再設定画面でfragmentを読み取り、`password-reset/complete` へTLSで送信してください。

登録、ログイン、再設定、OAuthはアプリ全体・接続元socket・利用者候補の各単位で短時間の受信枠を持ちます。Control Planeは未構成の転送ヘッダーを接続元として信頼しません。

対象サービスを選んだ後に「対象サービスへ適用」を実行すると、そのサービスは新revisionとして再デプロイされ、`KNOTPLANE_APP_AUTH_ID` にアプリ認証IDが渡ります。アプリはこの値を使って公開認証APIのパスを構成できます。OAuth Secret、利用者のパスワード、セッションはサービス環境変数に渡しません。

GitHub OAuthを有効にする場合は、GitHub OAuth Appに表示されるCallback URLとして次を登録します。

```text
https://<control-domain>/api/v1/app-auth/apps/<app-id>/oauth/github/callback
```

アプリから `oauth/github/start` を呼び、利用者をGitHubへ遷移させます。Callback後にアプリURLへ戻る `kp_app_auth_code` は一度だけ交換できます。Client SecretはControlの暗号化Vaultに保存され、画面や一覧APIには返しません。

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
作れます。初回セットアップ後に、GitHub Appを新規作成して接続するか、既存Appの
App ID・秘密鍵PEM・Webhook secretを入力できます。あとで設定を選べば、GitHubを
使わずにDocker imageや手動Webhookの運用を続けられます。Appのインストール先から
リポジトリと任意の有効なbranchを選び、ControlがGitHubの`refs/heads`から不変SHAへ解決して
からimportします。pushとPR Previewをサービスごとに有効化できます。既存Appを
使う場合は、現在のブラウザURLが公開URLとして自動表示されるので、同じURLに
`/api/v1/webhooks/github-app` を設定し、`push` と `pull_request` を有効にします。
Webhook secretは24文字以上にしてください。App ID、RSA秘密鍵PEM、secret、公開URLを
入力します。GitHub Appを切断するとKnotplane側のApp用サービス連携だけが消え、GitHub側の
Appやインストールは残ります。
Webhookの登録と署名、ローカル環境を公開Webhookから到達可能にする方法は
[GitHub連携ガイド](docs/github.md)を参照してください。ローカルの `127.0.0.1` は
GitHubから到達できないため、公開URLまたはトンネルを用意するまで実際のWebhookは
配信されません。TLS終端をリバースプロキシで行う場合は、公開URLに合わせて
`KNOTPLANE_WEBAUTHN_ORIGIN` と `KNOTPLANE_WEBAUTHN_RP_ID` を設定してください。
[パスキー設定](docs/passkeys.md)を参照してください。GitHub Appの秘密情報はKnotplaneに
暗号化保存され、サービスコンテナには渡りません。private repositoryのビルドはGitHub App経由の
短命なコミット固定アーカイブを使います。GitHub Appの秘密鍵・token・一時ダウンロードURLはAgentや
サービスコンテナに渡りません。これはAppで選択・インストール済みのrepositoryだけが対象です。
App importの永続マーカーがあるサービスは、Appの切断後にアーカイブなしで再buildできず、
手動Gitやmirror経路へ自動で切り替わりません。
GitHub Appを使わない既存の手動Git接続でprivate sourceをビルドする場合だけ、従来の
operator管理アーカイブミラーが必要です。

既存のDocker Compose構成は、Canvasの「作成」から **Docker Compose** を選び、
`compose.yaml` を貼り付けて取り込みます。Knotplaneはこの入力を解析するだけで、
`docker compose`、`command`、`entrypoint`、ホストパスを実行しません。対応するimage、
port宣言、環境変数、Compose内の依存関係、名前付きVolume、PostgreSQL/MySQL/MariaDB/
Valkeyは取り込み計画に表示されます。ホストpath、privileged、build、secrets、configs、
deploy、restart、working_dir、user、read_only、cap_drop、ulimitsとそのネストした値は
計画で一件ずつ明示され、確認後に手動設定します。Composeのportはそのまま公開されません。
取り込み確認でサービスごとに、内部ネットワークだけ、Traefikのドメイン、Cloudflare Tunnel、
または`127.0.0.1`にbindするhost TCP portを明示的に選べます。既定は内部ネットワークだけです。
適用は計画のfingerprintを確認した明示操作でのみ行われ、新規ProjectとEnvironmentを作成します。
既存のComposeを停止・変更しないため、初回取り込みの停止時間はありません。切替時の停止時間や
データ移行は、生成されたKnotplaneサービスを確認してから運用者が計画します。

デモサービスは `knotplane-demo:local`、port `3000`、`/health` で動作します。Web
として `port: 3000` を指定し、`demo.localhost` のような `.localhost` domain
を割り当てた場合は `https://demo.localhost:8443/health` で確認できます。

## 公開方式と Cloudflare Tunnel

Web service は用途に合わせて次の公開方式を選べます。既存serviceで `exposure`
を指定していない場合は、従来どおり `domains` があればTraefik経由で公開し、host
portは作りません。

```json
{
  "kind": "web",
  "image": "example:latest",
  "port": 3000,
  "domains": ["api.example.com"],
  "exposure": { "kind": "traefik" }
}
```

`traefik` はKnotplane ingressの80/443でdomainを振り分けます。既存のACME運用や
直接のreverse proxyを継続する場合に使います。

```json
{
  "kind": "web",
  "image": "example:latest",
  "port": 3000,
  "domains": [],
  "exposure": { "kind": "direct", "hostPort": 4300, "bindAddress": "192.168.1.20" }
}
```

`direct` はserviceのcontainer portを指定したhost IPv4とportへ割り当てます。
`bindAddress` を省略すると `127.0.0.1` になり、`0.0.0.0` またはLANのIPv4も
指定できます。direct serviceにdomainは設定できません。同じhost addressとportは
Dockerが排他するため、衝突したdeployは失敗します。revision切替では同じportを
引き継ぐため、旧revisionを停止してから新revisionを起動します。

```json
{
  "kind": "web",
  "image": "example:latest",
  "port": 3000,
  "domains": [],
  "exposure": { "kind": "cloudflare" }
}
```

`cloudflare` は `cloudflared → Knotplane Traefik → service` で公開します。Tunnelを
設定済みなら空の `domains` は新規service作成時に
`<service-name>-<short-id>.<zone-name>` へ自動割当します。複数domainを明示した場合も
同じserviceへ設定できます。公開portをhostへ開ける必要はありません。

Cloudflare DNSで管理しているzoneを用意し、Knotplane ownerとして管理画面の
Networkingからaccount ID、zone ID、zone name、tunnel name、API tokenを登録します。
APIでは `PUT /api/v1/networking/cloudflare` に次を送ります。更新時に`apiToken`を
省略すると保存済みtokenを保持します。tokenは暗号化してSQLiteとは別のhost keyで保存し、
read APIやstateには返しません。

```json
{
  "accountId": "<Cloudflare account ID>",
  "zoneId": "<Cloudflare zone ID>",
  "zoneName": "example.com",
  "tunnelName": "knotplane-home",
  "apiToken": "<scoped API token>"
}
```

API tokenにはCloudflare accountの **Cloudflare Tunnel Edit** と、対象zoneの
**DNS Edit** が必要です。hostからCloudflareのoutbound TCP/UDP 7844へ到達できる
必要があります。Knotplaneは最初のCloudflare serviceを同期する時にhostあたり1本の
remotely managed tunnelを作成し、connector tokenでmanagement Docker network上の
`cloudflared` containerを維持します。`KNOTPLANE_CLOUDFLARED_IMAGE` には
`cloudflare/cloudflared@sha256:<digest>` のような不変digestを指定します。tagだけの
imageはconnectorを起動しません。token変更時はconnectorを作り直します。

Tunnel connectorからTraefikへの接続もHTTPSで検証します。最初のconnector起動時に
Knotplane Agentが専用の内部CAと`tunnel-origin.knotplane.internal`用の証明書を作成します。
CA秘密鍵はAgent専用volume、証明書の秘密鍵はAgentが書き込みTraefikだけが読み込むvolume、
CA証明書はcloudflaredのread-only volumeに分離されます。cloudflaredはこのCAと固定SNIを使うため、management
network上の別コンテナはTraefikを偽装できません。利用者による証明書の準備やACMEの設定は
不要です。Agentは証明書の残り有効期間が30日未満になると新しいleaf証明書を生成し、
Traefikの動的設定を原子的に差し替えます。CAを更新した場合はconnectorも作り直して、新しい
CA bundleを確実に読み込みます。CA更新時は旧CAと新CAを同じbundleに残したままconnectorを
再起動し、その後にTraefikを新しいleafへ切り替えるため、途中でAgentが停止しても前の経路を
維持した状態から同期を再開できます。切替完了後は現行CAだけを含むbundleでconnectorをもう一度
起動し、以前のCA、鍵、leaf証明書を回収します。

Cloudflare設定とserviceのdesired stateからTunnel ingress、proxied CNAME、connectorを
同期します。CNAMEはKnotplaneが作成したrecordだけを記録して削除します。すでに同名の
DNS recordがある場合は所有権を引き継がず、service operationを失敗させます。Tunnelを
接続済みのままaccount、zone、zone name、tunnel nameを変えることはできません。古い
外部resourceを孤立させないため、先に既存Tunnelを切断してください。

`GET /api/v1/networking/cloudflare` は公開設定に加え、Cloudflare Tunnel APIが返す
接続数を `connection` として返します。`healthy` は1本以上のconnectorが観測できた状態、
`degraded` はconnector不在、`unknown` はCloudflare APIを確認できない状態です。

Tunnel準備またはconnector作成が失敗するとservice operationは30秒後に保留状態から再試行し、
Cloudflare APIの一時障害だけでservice operationを最終失敗にしません。失敗前のTraefik routeと
containerは新revisionへ切り替わりません。Agentが新revisionをreadinessまで完了した後だけ、
CloudflareのrouteとDNSを更新します。DNS同期の失敗はserviceを公開せず、30秒ごとのdurableな
再同期で復旧を続けます。Cloudflare DNS recordとTunnel設定は
独立しているため、外部でrecordを削除すると対象domainはCloudflare側で到達不能になります。
次の再同期でKnotplane所有recordを再作成して期待構成へ戻します。

Cloudflare integrationを廃止する時は、Cloudflare公開serviceをTraefikまたはdirectへ移行して
停止を確認した後、Knotplaneを稼働させたまま最後の再同期を完了させます。Knotplaneは記録した
CNAMEだけを削除します。最後にCloudflare dashboardまたはAPIでTunnelを削除し、
`KNOTPLANE_CLOUDFLARED_IMAGE` とAPI tokenをhost設定から外します。Knotplaneは他者が作成した
DNS recordやTunnelを削除しません。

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
一括復旧、定期的な自動再起動は対象外です。Recovery policy と署名付きallowlist先への
alertは別機能として利用できます。途中で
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
Recovery policyは5分から7日間隔で生成し、policy世代だけを保持数に従って削除できます。offsite copyを
有効にするにはoperator所有の絶対パスをAgentへmountし、コピー済みの世代だけを削除対象にします。同一ホスト上の
別named volumeはホスト障害から守らないため、offsite copyと復元試験を実運用前に確認してください。
`knotplane-routes`、resourceごとのnamed volumeも、復旧目標に応じて保全します。

PostgreSQL resource は Canvas または CLI から論理バックアップを作成できます。バックアップは
Knotplane が作成した暗号化済みスナップショットだけを扱い、復元は同じProjectの新しい
Environmentに新しいPostgreSQL resourceとして行います。稼働中のDB、既存Environment、
既存resourceを上書きする操作はありません。復元後は対象EnvironmentのアプリにBindingを
追加して内容を確認してから、必要な切替を明示的に行ってください。

通常のbackupは `pg_dump` / `pg_restore` による論理backupです。PITRは新規PostgreSQL Resourceを
`KNOTPLANE_PITR_ENABLED=1` で作成した場合だけ使え、base backupとWAL archiveから別Environmentへ
時点復旧します。外部保存、Volume snapshot、alertのprovider deliveryはoperator設定と個別の復元試験が必要です。
バックアップや復元の失敗はCanvasのAlert一覧と履歴に残りますが、外部の監視も併用してください。

## 公開方式と Cloudflare Tunnel

Web service は、内部ネットワーク、Traefik のドメイン、Cloudflare Tunnel、またはホストの指定 IPv4 と TCP ポートで公開できます。既存サービスは従来の Traefik 動作を維持します。

Cloudflare Tunnel は管理画面の Private network から Account ID、Zone ID、Zone name、Tunnel name、API token を登録します。API token には対象アカウントの **Cloudflare Tunnel Edit** と対象 zone の **DNS Edit** が必要です。Knotplane はホストごとに 1 本の Tunnel と、Knotplane が作成した CNAME レコードだけを同期します。

`cloudflared` のイメージは release Compose に固定 digest で含まれます。Tunnel と Traefik の接続は Knotplane 管理の内部 CA で検証します。証明書は自動作成・更新されるため、手動の証明書準備は不要です。

## 本体の更新

公式installerで導入したホストでは、Private network の「本体の更新」から公開済みの検証済みリリースへ更新できます。画面には現在版と最新公開版を表示し、更新対象がある場合だけ確認操作を表示します。更新では管理画面が短時間再起動します。

管理画面は固定形式の更新要求だけをホストへ渡します。ホスト側のroot serviceが公式manifest、Compose checksum、OCI digestを再検証し、最新版が現在版より新しい場合にだけ `knotplane-host update-from-ui` を実行します。URL、実行コマンド、任意のリリース版は管理画面から指定できません。ローカル開発環境と旧installerのホストでは、本体更新は利用できません。

## P1B–P2 の運用機能

Canvasの環境選択後にある「運用」から、Group、Micro DB、Document、Bucket、Queue、Cron、Actor、
Workflow、メールの送信キュー、trusted Worker、Session、Snapshot、復旧、静的Site、Pluginを操作できます。
Groupは同じPrivate Network内の作業単位であり、通信経路を分断するものではありません。Resourceを作る
Groupを選び、期限・所有数の上限・Capability・読み取り専用のShareをそこで管理します。削除または期限切れの
Groupに属するResourceとCapabilityは回収対象になります。

CLIは `sdk` checkoutでビルド後、同じ操作を `platform` サブコマンドで呼べます。

```bash
cd ../sdk
npm run build
npm run knotplane -- platform databases list --project my-project --environment development
npm run knotplane -- platform groups create --project my-project --environment development \
  --data '{"name":"builds","maxResources":20}'
```

`knotplane mcp` は標準入出力のMCPサーバーです。既定で環境・サービス・Resourceの読み取りだけを公開します。
変更案の作成を使うときだけ `--allow-propose` を明示します。Capabilityは短期・Group・Audience・操作名で固定され、
発行時に一度だけ表示されます。owner cookieやDocker socketを子アプリへ渡しません。

P2のWorkerとSessionは、ownerが `trusted: true` と指定した自分のコードのための機能です。実行時はネットワーク、
host mount、Docker socket、継承環境変数を持たない一時コンテナに制限します。第三者の任意コード公開実行環境、
複数利用者の隔離、CPU時間の正確な課金計測は提供しません。

P1BのRecovery policyはPostgreSQLの暗号化論理backupを5分から7日間で定期作成できます。offsiteコピーは
operatorが所有する絶対パスのbind mountを設定した場合だけ有効です。PITRは新規作成時に
`KNOTPLANE_PITR_ENABLED=1` を指定したPostgreSQL Resourceだけで利用します。詳細は
[recovery](docs/recovery.md)、[PITR](docs/pitr.md)、[platform](docs/platform.md)、
[runtime](docs/runtime.md)、[P1B–P2の境界](docs/through-p2.md)、
[Service Binding RPC](docs/service-rpc.md)を参照してください。

### 実装ドキュメントの入口

P2のPlatform domainと権限・承認・Capabilityの共通ルールは
[Platform API](docs/platform.md)です。個別のResourceと運用機能は次の資料を参照してください。

- Knotplane Statusは「運用」→「監視」でオーナーが環境とサービスを選び、プロジェクトごとに1ページを公開できます。
  初期状態は非公開です。公開すると、タイトル、選択したサービスの公開表示名（空欄なら内部名）、実行状態、生成時刻を誰でも閲覧できます。
  公開後に `failed` への変化を検知した時刻と、次に `running` に戻った時刻を記録し、未復旧分と復旧済みの直近20件を表示します。
  サービスを公開対象から外すとその履歴が消えます。公開停止時は全履歴を削除し、再公開時に新しいURLを発行します。
  HTTPの応答や稼働率は測定しません。Control停止中も案内を継続するには、任意で
  [Cloudflare Workersのミラー](status-worker/README.md)を別途設置できます。
- Queue、Cron、Actor、Workflow、メールは[Automation](docs/automation.md)、trusted Worker、
  Session、Sandbox、Dynamic Siteは[Runtime](docs/runtime.md)、PluginとAI変更支援は
  [Extensions](docs/extensions.md)です。
- Teamの招待・Project/Environment単位のroleは[Team access](docs/team-access.md)、ownerだけが
  実行できるコンテナ診断と一時tunnelは[Operations console](docs/operations-console.md)です。
- Web/Bot/one-off Jobの永続Volume、managed PostgreSQLの任意PgBouncer poolは
  [P1B–P2の境界](docs/through-p2.md#available-flows)を参照してください。Volumeを宣言から外しても
  データは自動削除されず、poolは新しいPostgreSQL Resource作成時だけ選択できます。
- 大きなバイナリ、署名URL、multipart、versioning、外部S3互換providerは
  [Object storage](docs/object-storage.md)です。小さいbase64 record storeの`buckets`とは別機能です。
- P2J–P2Nのroute access/rate limit/cache、Secrets/Flags、画像・Browser、Event stream/Pipeline/
  Analytics、AI Gateway/Vectorは[Route policies](docs/route-policies.md)、
  [Configuration services](docs/config-services.md)、[Media tools](docs/media-tools.md)、
  [Event streams](docs/event-streams.md)、[AI services](docs/ai-services.md)を参照してください。
  Image/Browser操作を有効にする時だけ専用worker imageを
  `docker build -f Dockerfile.media-worker -t knotplane/media-worker:local .` で用意します。
  Browserの対象originは既定で空の`KNOTPLANE_BROWSER_ALLOWED_ORIGINS`に完全一致で明示します。

これらはローカルControlの実装と設定手順です。外部Provider、公開DNS/TLS、実受信者メール、
本番ホストの運用実証の範囲は[外部検証の範囲](#外部検証の範囲)を確認してください。

P2Dのreplicaとscale-to-zeroは公開されたstateless Web serviceに限ります。DB、Queue consumer、Bot、
WebSocket、shared volumeには適用できません。単一DockerホストのためHA、複数node/region、自動再配置、
外部Providerのdelivery保証はありません。

## Service Binding RPC

RPCは既存のPrivate Networkを分ける機能ではありません。同じEnvironmentの `web` または `bot`
サービスが、明示したバージョン・メソッドだけを公開し、同じEnvironmentの呼び出し元が名前付き
Client Bindingとして受け取る機能です。通常の `services.ALIAS.fetch()`、Private URL、resource
Bindingはそのまま使えます。

Canvasでは対象サービスの **RPC** タブで公開契約を作り、呼び出し元側でサービス・版・alias・
必要なメソッドを選びます。IP、内部URL、資格情報、任意のJSONを入力する必要はありません。変更は
必ずChangeとして作られ、保護環境では承認後に適用されます。通常のサービス編集、HTTP Binding編集、
再デプロイは既存のRPC契約とClient Bindingを保持します。

契約は `rpc: {port, versions}` と `rpcBindings` で設定できます。CLIでは
`knotplane rpc plan <service> --environment <environment> --data <json>`、利用状況は
`knotplane rpc usage <service> --environment <environment>` を使います。SDKの生成結果は選んだ
alias とメソッドだけを型付きClientとして公開します。入力/出力スキーマ、10–30000ms timeout、
1–100 concurrency、更新系のidempotency、routingの宣言が検証されます。更新系broadcast、
互換性を壊すメソッド変更、利用中version/providerの削除、同名Binding衝突、環境をまたぐ参照は拒否
されます。

RPCの短期認可と監査はreceiverで検証されます。利用状況はcaller/target/version/method/outcome/
count/durationだけを集計し、request body、response body、token、secretは記録・表示しません。
サービス認可はエンドユーザーの業務権限を保証しないため、GuildやDocument等へのアクセス権はアプリ側で
引き続き検証してください。詳細な手順と境界は[Service Binding RPC](docs/service-rpc.md)にあります。

## 外部検証の範囲

外部実証は、テスト用GitHubリポジトリへの自動push、Draft PR Previewと閉鎖、Cloudflareの一時DNS/
HTTPS、Ethereal SMTP/IMAPに限ります。独自DNS/ACME、実際の受信者へのメール、本番ホストでの
運用、オフホスト災害復旧は今回検証していません。これらを実運用の保証として扱わず、別途の運用確認と
復旧訓練を行ってください。

## P0 の範囲

これは単一 Docker
ホスト向けです。RBAC/複数ユーザー、課金、外部シークレット管理、複数node/region、高可用性、
第三者コード実行、外部Providerのdelivery保証は対象外です。P2Dの水平スケールはeligibleな
stateless Web serviceだけを対象にします。インターネット公開前には、ホスト分離・監視・
バックアップ復元試験・脆弱性更新方針を整えてください。

## テスト

通常の型検査とユニットテストです。

```bash
npm test
npm run typecheck
docker compose config
```

ブラウザの画面回帰テストは明示的に有効化します。ヘルパーディレクトリはリポジトリ外に置き、各テストに対応する`playwright`パッケージと実行可能なブラウザを用意します。下記はローカルfixtureだけを使う9件の画面テストです。GitHub Appの通信もテスト用応答に置き換えます。

```bash
npm run build:web
KNOTPLANE_E2E=1 \
KNOTPLANE_E2E_HELPER_DIR=/absolute/path/to/playwright-helper \
KNOTPLANE_GITHUB_APP_E2E_HELPER_DIR=/absolute/path/to/playwright-helper \
KNOTPLANE_PASSKEY_E2E_HELPER_DIR=/absolute/path/to/playwright-helper \
sh -c '
  for scenario in passkey github-app github-import github-watch shared-variables selective-sync platform-react-state dashboard-appearance console-journey; do
    flag=$(printf "%s" "$scenario" | tr "[:lower:]-" "[:upper:]_")
    env "KNOTPLANE_E2E_$flag=1" node "test/e2e/$scenario.mjs" || exit $?
  done
'
```

個別に実行する場合も、対象に対応する`KNOTPLANE_E2E_<SCENARIO>=1`を設定します。テストは初期設定用の捨てデータ、localhost、fixtureだけを使用し、外部GitHubやDockerの実サービスを変更しません。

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
docker compose -p knotplane-e2e-p1a build control agent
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

P1D–P2のplatform E2Eは、GroupのCapability、Micro DBとSnapshotの複製、trusted Workerの
idempotency、Queueのlease/ack、Group削除後のCapability拒否を確認します。Worker実行用のDocker
imageをAgentが利用できる検証環境で実行してください。専用Compose projectのデータだけを使い、
実行後も検査用のProjectは残ります。

```bash
KNOTPLANE_E2E=1 \
KNOTPLANE_E2E_COMPOSE_PROJECT=knotplane-e2e-p1a \
KNOTPLANE_E2E_URL=http://127.0.0.1:4310/api/v1/ \
KNOTPLANE_E2E_PASSWORD_FILE="$credential_dir/owner-password" \
npm run test:e2e:platform
```

GitHub App import のDocker結合テストは、実GitHubには接続せず、in-processのGitHub応答と
一時Store・Unix Agent socketだけを使います。`node:22-alpine` を実Dockerでbuildし、ランダムな
専用container/network/imageを検証後に削除します。既存のKnotplane project・container・GitHub
権限には触れません。Docker daemonへのアクセスを明示して、空いているローカル環境でだけ実行します。

```bash
KNOTPLANE_E2E=1 \
KNOTPLANE_E2E_GITHUB_IMPORT_DOCKER=1 \
node --experimental-strip-types test/e2e/github-import-docker.mjs
```

GitHub App import のビルド経路は、Controlが検証した不変コミットのアーカイブを
Agentへ渡します。選択したサブディレクトリに `Dockerfile` または `dockerfile` が
あればそれを優先し、ない場合はRailpackでアプリケーションを判別します。Railpack
はAgentイメージに固定された0.46.1、Docker Buildx 0.39.1、Docker CLI 28.5.2を
使います。ビルド用のGitHub秘密鍵、installation token、Webhook secret、ユーザーの
Docker設定はコンテナへ渡しません。ControlとAgentは別のCompose build targetで、
AgentだけがDocker CLI、Buildx、Railpackを含みます。

ローカルの実DockerでRailpack経路を検証する場合は、検証済みLinuxバイナリの絶対パスを
指定します。このテストはGitHubへ接続せず、専用の一時コンテナ、ネットワーク、イメージだけを
作成して最後に削除します。

```bash
KNOTPLANE_E2E=1 \
KNOTPLANE_E2E_RAILPACK=1 \
node --experimental-strip-types test/e2e/github-railpack.mjs
```

テストスクリプト自身がLinuxのAgent targetを一時ビルドし、そのAgentコンテナからDocker
socketを使ってRailpack、Buildx、HTTP probeを実行します。Docker socketへ接続できない
環境ではテストは開始せずに失敗します。
