# ビルド済みイメージでの導入

`compose.release.yaml` は、Knotplane のソースcheckoutやローカルビルドを必要としない導入用のCompose定義です。Control、Agent、Browser Runtime用のmedia workerは、同じ明示的なrelease tagで配布されます。タグを省略した起動はできません。IngressのTraefikは、AMD64とARM64を含む固定manifest digestで指定されています。

Git tagとOCI tagは、技術的には同名へ付け替えられます。releaseを発行したら、Control、Agent、media workerそれぞれのmanifest digestをrelease記録に残します。`v*` のGit tagは削除・force push・再利用を禁止し、GHCRでも既存tagへの再publishを禁止します。公開workflowは既存のimage tagを見つけた時点で停止し、registryの到達性を確認できない時にも停止します。この検査は同時実行を原子的に防ぐものではないため、リポジトリのtag保護とrelease運用も必要です。

各GHCR imageにはBuildKitが生成するSBOMとprovenanceを添付します。releaseのmanifest digest、SBOM、provenanceは同じrelease記録として保存してください。ControlとAgentはApache-2.0と第三者noticeを同梱し、AgentはRailpack 0.46.1のMIT license、Debian binary package一覧、各source packageのDebian source URLも同梱します。

## 初回導入

公開したrelease tagを `vX.Y.Z` に置き換えて、導入先の空のディレクトリで実行します。

```bash
curl --fail --show-error --location --remote-name \
  https://raw.githubusercontent.com/Knotplane/core/vX.Y.Z/compose.release.yaml
export KNOTPLANE_VERSION=vX.Y.Z
docker compose -f compose.release.yaml pull
docker pull ghcr.io/knotplane/media-worker:"$KNOTPLANE_VERSION"
docker compose -f compose.release.yaml up -d
docker compose -f compose.release.yaml exec -T control cat /data/setup-token
```

coreリポジトリがprivateの場合は、raw URLの代わりに、そのリポジトリを読めるtokenでGitHub CLIからrelease tagのファイルを取得します。環境変数にトークンを置く場合も、shell履歴やComposeファイルには保存しません。

```bash
gh api --header 'Accept: application/vnd.github.raw+json' \
  'repos/Knotplane/core/contents/compose.release.yaml?ref=vX.Y.Z' \
  > compose.release.yaml
```

GHCR packageがprivateの場合は、pull前にそのpackageを読めるGitHub classic personal access tokenでログインします。組織がSSOを使う場合はその認可も必要です。トークンには `read:packages` を与えます。

```bash
printf '%s' "$CR_PAT" | docker login ghcr.io --username YOUR_GITHUB_LOGIN --password-stdin
```

管理画面は既定で `http://localhost:4310` です。アプリのHTTP/HTTPS ingressはそれぞれ `127.0.0.1:8080` と `127.0.0.1:8443` で待ち受けます。外部公開には、公開用のbind設定とWebAuthnのorigin/RP ID、TLS設定を明示してから使います。

## 公開インストーラーの管理画面

公式インストーラーが新しい公開VPSへ設定するreleaseでは、Control自身を直接公開しません。ControlはDocker network内に留まり、Traefikが共有route directoryに書かれた正確な公開IPv4だけをHTTPSでControlへ転送します。`KNOTPLANE_ADMIN_IP`が空の既存・開発環境では、このrouteは作られず、上記のlocalhost設定のままです。

Traefikの`ipcert` resolverはLet’s Encryptの`shortlived` profileを使い、IP address certificatesを`/certificates/ipcert.json`へ保存します。証明書の有効期間は160時間で、Traefikは期限の2日前から2時間ごとに更新を試みます。HTTP-01のため、公開VPSはそのIPv4のTCP 80番と443番をインターネットから受信できる必要があります。80番を別のWebサーバーが使用している環境、NATが異なるIPへ転送する環境、またはこのACME profileを提供しないCAでは、この自動IP HTTPSは利用できません。

管理者セットアップで登録する独自ドメインとアプリの独自ドメインは`letsencrypt` resolverを使います。これはrouteが明示的にresolverを指定した場合だけ証明書を要求し、アカウントemailを必須にしません。管理画面用のIP certificateと同じACME storageを共有しないため、アプリの設定変更やrollbackが初回管理画面の証明書状態を置き換えることはありません。

IP address certificatesを実際に発行するには、Let’s EncryptがIP identifierに対して要求する`shortlived` profileを使う必要があります。Traefik 3.8のACME providerはprofile指定とdefault generated certificateをサポートします。公開CAへ接続しないisolated proofは`test/e2e/ingress-ip-acme.mjs`、実際のVPSではインストーラー後に外部ネットワークからcertificate chainと`https://<IP>/setup`を確認します。

AgentはDocker socketをマウントします。Knotplaneが管理するコンテナを作成・停止するための権限であり、導入先のDockerホスト全体への強い権限です。管理専用のホストまたは適切に隔離したDocker daemonで使ってください。

## 更新と戻し

更新前に現在の値を控え、新しいtagを指定してpullしてから再作成します。named volumeは維持されるため、`down -v` は通常の更新や戻しに使いません。

```bash
export KNOTPLANE_VERSION=vX.Y.Z
docker compose -f compose.release.yaml pull
docker pull ghcr.io/knotplane/media-worker:"$KNOTPLANE_VERSION"
docker compose -f compose.release.yaml up -d
```

問題があれば、直前に正常だったtagを指定して同じ手順を実行します。設定やDBのschema変更が後方互換であることは、releaseの注意事項で確認してください。

同じバイト列を復元する必要がある場合は、release記録のdigestを使って3つのimage参照を上書きします。`sha256:...` は実際に記録したmanifest digestへ置き換えます。

```bash
export KNOTPLANE_CONTROL_IMAGE=ghcr.io/knotplane/control@sha256:...
export KNOTPLANE_AGENT_IMAGE=ghcr.io/knotplane/agent@sha256:...
export KNOTPLANE_MEDIA_WORKER_IMAGE=ghcr.io/knotplane/media-worker@sha256:...
docker compose -f compose.release.yaml pull
docker pull "$KNOTPLANE_MEDIA_WORKER_IMAGE"
docker compose -f compose.release.yaml up -d
```

Browser Runtimeまたはmedia処理には、同じtagまたは記録済みdigestの `ghcr.io/knotplane/media-worker` がDocker hostに必要です。初回導入と更新の手順にある `docker pull` を省略しないでください。private packageではpull時にDocker loginが必要です。すでに必要なimageを取得済みなら、その後の利用にログインを維持する必要はありません。

## 発行者向け

`vMAJOR.MINOR.PATCH` のGit tagをKnotplane/coreへpushすると、`.github/workflows/publish-images.yml` が次の3つを同じtagでGHCRへ発行します。

- `ghcr.io/knotplane/control`
- `ghcr.io/knotplane/agent`
- `ghcr.io/knotplane/media-worker`

検証jobはrepository contentsを読むだけです。画像公開jobだけが、関連packagesへ書き込める `GITHUB_TOKEN` を持ちます。release tagをpushした時だけ、そのtagが指すcommitから画像を発行します。画像は `latest` を付けず、利用者は必ずrelease tagまたは記録済みdigestを指定します。AMD64とARM64の両方を発行対象にします。

最初の発行後に、3つのGHCR packageをpublicに設定します。public packageはDocker loginなしでpullできます。packageごとのvisibilityとrelease digestに紐付くSBOM・provenanceを確認してから、インストーラーのrelease manifestを公開します。
