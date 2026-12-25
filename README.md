# Zeee

Zli sharEd knowlEdgE。Zli のメンバー向けの、esa 的な Markdown ドキュメントツール。

本番: <https://zeee.zli.works>（初回デプロイが完了するまでは準備中のため 404 になる）

## 機能

- AuthZ OIDC（public client + PKCE S256）でログイン。ローカルでは `/auth/dev` を使える
- ページの作成・一覧・タイトル変更・削除（ソフトデリート）
- CodeMirror 6 + Yjs + Durable Object による共同編集と在席表示
- Markdown の閲覧 / 編集ビュー。GFM、コードハイライト、目次（TOC）
- `[[ページ名]]` の内部リンクとバックリンク。未作成ページはその場で作成できる
- D1 FTS5（trigram）による検索。2 文字以下は LIKE にフォールバック
- コマンドパレット（`⌘K` / `Ctrl+K`）で検索・最近見たページ。新規ページは専用ダイアログから作成
- 最近見たページのサイドバー表示（ユーザーごとに cookie / localStorage 保存、サーバー初期表示）
- 10 分ごとの自動 revision、手動保存、履歴のプレビューと復元
- ゴミ箱。削除済みページの復元と完全削除
- デスクトップ / モバイルのレスポンシブなサイドバーとナビゲーション

コメント、添付、通知、タグ、スペース、ページツリー、ページ単位 ACL はまだない。ログインした全員が全ページを編集できる。

## Zoo のチャンネルノートと連携する

Zoo と同じ AuthZ アカウントでログインし、アカウントメニューの「Zoo 連携」（`/zoo`）で許可する。Zoo でチャンネルの「ノート」から「Zeee から取り込む」を選ぶと、他の人が作成したページも一覧・検索できる。同期を開始したページのタイトルと本文だけがチャンネルに共有される。Zeee から Zoo への一方向で、Zoo での操作は元ページに反映しない。

許可は `zoo_account_links` にアカウント単位で保存する。解除すると以後の読み取りを拒否する。取得済みの本文は Zoo に残り、再連携すると同期が再開する。チャンネル単位で止める場合は Zoo のノートから同期を解除する。

配備時は GitHub Environment `production` の変数 `ZOO_SYNC_TOKEN_SHA256` に、Zoo の専用トークン文字列の SHA-256 を小文字の 16 進数で指定する。トークン本体は Zoo バックエンドだけで管理する。未設定の場合は連携を無効にする。Zoo 向け API（`POST /api/zoo/pages` と `POST /api/zoo/page`）はサービス認証に加え、AuthZ の発行者と subject が一致する連携済みアカウントを毎回確認する。現在はすべての有効ページが閲覧対象。ページ単位の閲覧制限を導入するときは両 API にも適用する。

## ローカル開発

必要なもの:

- Node.js 24.11 以上
- pnpm 12.16.1
- celld 0.6.2（`celld dev` を使う場合）

```sh
pnpm install

mkdir -p dist
printf 'ZEEE_DEV_AUTH=1\nPUBLIC_ORIGIN=http://127.0.0.1:9876\n' > dist/.dev.vars

pnpm dev:celld
```

<http://127.0.0.1:9876/auth/dev?name=alice&next=/> を開くと開発用セッションが作られる。`pnpm dev:celld` は celld 用のビルド、watch、`celld dev` をまとめて起動する。

`celld` が `CELLD_ESBUILD` の相対パスを解決できない環境では、絶対パスで直接起動する。

```sh
pnpm build:celld
CELLD_ESBUILD="$PWD/node_modules/.bin/esbuild" celld dev dist
```

- `.dev.vars` と `dist/` は Git 管理外。`ZEEE_DEV_AUTH` は本番に含めない
- `dist` はビルド成果物。生成物を直接編集しない
- D1 のスキーマは初回アクセス時に作成される

## 検証

```sh
pnpm check       # フォーマット / lint / 型チェック（vp check + tsc）
pnpm test        # 単体テストと Oracle テスト
pnpm build:celld # 本番と同じ celld 向けビルド
```

`pnpm spike` を使うと、celld を起動して共同編集・検索・履歴・再起動後の保持まで確認できる。celld が必要。

Oracle テストの対象・再現手順・ギャップ検査は [Oracle テスト](docs/oracles.md) を参照。

## CI / CD

### CI

`.github/workflows/ci.yml`。GitHub-hosted の `ubuntu-latest` で、PR と `main` への push、手動実行時に動く。

1. Node.js 24.11.0 / pnpm 12.16.1 をセットアップ
2. `pnpm install --frozen-lockfile`
3. `pnpm check`
4. `pnpm lint:oracles`
5. `pnpm test`
6. `pnpm test:oracles:gaps --seed 9217 --sample 20 --contexts 2`
7. `pnpm build:celld`

### CD

`.github/workflows/deploy.yml`。CI が `main` で成功したあと、または `workflow_dispatch` で本番へデプロイする。`workflow_dispatch` には任意の `ref` 入力を渡せる。

- GitHub Environment `production` を使用
- Secrets: `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`
- Vars: `CELLD_BUCKET`, `S3_ENDPOINT`, `AWS_REGION`（未設定時は workflow 内の既定値）
- `pnpm build:celld` の成果物を検証してから `celld deploy dist` を実行
- `ZEEE_MIGRATION_IMPORT` は本番に絶対に入れない（空文字（未設定も可）のみ許可。`dist/wrangler.json` の検証で弾く）
- デプロイ後に `https://zeee.zli.works/api/health` を最大 30 回確認

R2 の secrets が未設定の場合、deploy は失敗ではなく skip され、GitHub Actions の Summary に案内が出る。初回は Environment `production` の secrets を設定したうえで `workflow_dispatch` を実行する。

本番 URL は <https://zeee.zli.works>。初回デプロイが完了して `/api/health` が通るまでは 404 になる。R2 bucket、D1、celld の StatefulSet、Traefik、Cloudflare Tunnel などのインフラは [zoo2-infra](https://github.com/Zli-UoA/zoo2-infra) 側で管理する。このリポジトリはアプリケーションとデプロイ定義だけを持つ。

秘密情報や実際の credential はリポジトリに置かない。運用手順は [docs/operations.md](docs/operations.md) を参照。

## 構成

```text
Browser
  │ HTTPS / WSS
  ▼
Cloudflare → Traefik → celld (Worker + PageRoom Durable Object)
                         ├─ D1: users / sessions / pages / revisions / search
                         └─ R2: deployments / DO SQLite / D1
```

- 本文は Yjs の `Y.Text`。メタデータ、revision、検索は D1
- 1 ページ = 1 Durable Object。Worker 名と DO クラス名は固定
- 設計判断と制約は [docs/spike.md](docs/spike.md)
- 情報設計のアウトプットは [docs/ia/README.md](docs/ia/README.md)

## 共通カスタム絵文字

本番では GitHub Environment `production` の変数 `EMOJI_SERVICE_URL`、ローカルでは `.dev.vars` の `EMOJI_SERVICE_URL` に Zli-UoA/emoji の公開オリジン（末尾スラッシュなし）を設定すると、Markdownの `:名前:` 表示とCodeMirrorの名前・エイリアス補完が有効になる。ヘッダーの「絵文字」からサービスの管理画面を開く。OIDCのscope・resource・token保存は変更しない。

一覧はサーバーで60秒キャッシュし、ETagで再検証する。取得失敗時は最終成功一覧を保持する。未設定時は無効。インラインコード・コードブロック・リンク内は変換せず、未知の名前はテキストで表示する。

標準ショートコードも同じサービスのgemoji辞書を利用する。Markdownの通常テキスト内で `:+1:` などをUnicodeへ変換し、CodeMirrorの `:` 補完へ名前を追加する。同名のカスタム名・別名はカスタム画像を優先する。辞書はサーバーで1時間キャッシュ・ETag再検証し、障害時には最終成功辞書を使う。初回取得に失敗した場合は標準ショートコードを元の文字列で表示する。
