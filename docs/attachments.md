# 添付ファイル（画像・PDF・HTML など）設計

状態: 初版実装済み（2026-12-22）。未実装の項目は末尾の「実装状況」に残す。

## 1. 目的

Zli メンバーがページ本文に画像・PDF・HTML などを添付し、共同編集・履歴・検索と矛盾なく参照できるようにする。

- 添付はページに属し、ページのゴミ箱・復元・完全削除に追従する
- 本文には**期限切れしない安定した URL** を保存する
- 既定では**メンバー限定**。公開 URL は発行しない
- 画像はインライン表示、それ以外は安全なダウンロードとして配信する

## 2. スコープ

### 対象

- ファイル選択・クリップボード貼り付け・ドラッグ＆ドロップによるアップロード
- Markdown への挿入（画像は `![]()`、それ以外はリンク）と、種別に応じた表示（ラスタ画像・SVG・PDF・テキスト）
- ログイン必須の配信
- 種別判定・サイズ制限・ページ単位クォータ
- ページ完全削除時のオブジェクト削除

### 対象外（初版）

- ページ間での添付の共有・再利用
- 画像編集・トリミング・サムネイル生成
- ウイルススキャン
- 公開共有 URL
- ページ単位 ACL
- 本文への任意 HTML の埋め込み（許可しない）
- 添付単位の削除 UI
- PDF のページ内埋め込み（将来の専用記法）
- HTML の sandbox プレビュー（必要になったら別オリジンで）

## 3. 決定事項

| 項目                 | 決定                                                        | 理由                                                                                                          |
| -------------------- | ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| 保存先               | R2 bucket `zeee-assets`、binding `ATTACHMENTS`              | 画像で D1 を膨らませない。celld は `r2_buckets` を渡せる                                                      |
| メタデータ           | D1 の `attachment` テーブル                                 | ページとの外部キー・クォータ計算・監査に使う                                                                  |
| 配信                 | `https://zeee.zli.works/api/attachments/<id>`（要ログイン） | Markdown に固定 URL を書ける。bucket を公開しない                                                             |
| `zliusercontent.com` | **初版では使わない**                                        | zoo2 の方式は短命の署名 URL 前提で、本文に保存する URL と合わない。共有ドメインで untrusted HTML を動かさない |
| HTML / XML           | ダウンロードのみ（`text/plain` + attachment）               | アプリと同一オリジンで実行させない                                                                            |
| 画像（ラスタ / SVG） | インライン。SVG は `image/svg+xml` + 厳格な CSP             | `<img>` 文脈ではスクリプトと外部読み込みが無効。直接開いた場合も CSP で防ぐ                                   |
| テキスト             | `text/plain` でプレビュー可                                 | 安全に表示できる                                                                                              |
| Markdown             | 標準記法（画像 `![]()`、ファイル `[]()`）                   | 既存レンダラー・履歴・検索とそのまま互換                                                                      |
| 添付の個別削除       | 初版なし                                                    | revision が古い URL を参照し得る                                                                              |
| `Content-Type`       | クライアント申告を信頼せず magic bytes で判定               | 偽装防止                                                                                                      |

## 4. アーキテクチャ

```text
アップロード
  Browser (CodeMirror)
    │ POST /api/pages/:id/attachments
    │   X-Zeee-Filename: <percent-encoded>
    │   body: raw bytes
    ▼
  Worker (zeee)
    ├─ session 認証 + Origin 検査
    ├─ サイズ上限・magic bytes 判定・sha256・クォータ
    ├─ R2 put  (ATTACHMENTS, key = pages/<pageId>/<attachmentId>)
    └─ D1 insert (attachment)
         │
         ▼
        R2 bucket zeee-assets

表示
  Markdown ![alt](/api/attachments/<id>) / [name](/api/attachments/<id>)
    │ GET /api/attachments/<id>
    ▼
  Worker (session 認証)
    ├─ D1 lookup → kind / content_type / filename / sha256
    └─ R2 get → 種別に応じたヘッダーで返す
         │
         ▼
        画像: inline / PDF: inline / HTML: attachment
```

本文の同期（Yjs → PageRoom DO → D1 materialize）は変更しない。添付は本文の外側にあり、DO を経由しない。

## 5. データモデル

`migrations/0003_attachments.sql` を追加し、[schema.ts](../src/server/schema.ts) の marker 方式で適用する。

```sql
CREATE TABLE IF NOT EXISTS attachment (
  id TEXT PRIMARY KEY,
  page_id TEXT NOT NULL REFERENCES page(id) ON DELETE CASCADE,
  object_key TEXT NOT NULL UNIQUE,
  filename TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('image', 'svg', 'pdf', 'html', 'text', 'file')),
  content_type TEXT NOT NULL,
  byte_size INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  created_by TEXT REFERENCES app_user(id),
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS attachment_page_idx ON attachment(page_id);
CREATE INDEX IF NOT EXISTS attachment_created_idx ON attachment(created_at);

INSERT OR REPLACE INTO meta (key, value) VALUES ('migration:0003_attachments', '1');
```

- `object_key = pages/<page_id>/<id>`
- `kind` は配信ポリシー、`content_type` は判定済みのメディアタイプ（HTML は `text/html` のまま保存し、配信時に安全な型へ変換）
- `filename` は表示・ダウンロード用。object key には使わない
- `sha256` は ETag と完全性確認に使う
- D1 の外部キー cascade は、Worker 側の R2 削除後のバックストップ

## 6. 種別判定と配信ポリシー

先頭 1024 バイトで判定する。拡張子と申告 MIME は使わない。

| 判定                             | `kind`  | 保存する `content_type`    | 配信                                      |
| -------------------------------- | ------- | -------------------------- | ----------------------------------------- |
| PNG / JPEG / GIF / WebP / AVIF   | `image` | `image/png` など           | `inline`、`image/*`                       |
| SVG                              | `svg`   | `image/svg+xml`            | `inline`、`image/svg+xml` + 厳格な CSP    |
| `%PDF-`                          | `pdf`   | `application/pdf`          | `inline`、`application/pdf`               |
| `<html` / `<!doctype html` / XML | `html`  | `text/html` など           | `attachment`、`text/plain; charset=utf-8` |
| UTF-8 テキスト（NUL なし）       | `text`  | `text/plain`               | `inline`、`text/plain; charset=utf-8`     |
| その他                           | `file`  | `application/octet-stream` | `attachment`                              |

- テキスト判定は BOM・先頭空白を無視し、大文字小文字を区別しない
- SVG は BOM・XML 宣言・コメント・空白を無視して最初の `<svg`（または SVG の DOCTYPE）で判定する。`<html` が先に現れたら HTML
- PDF は先頭（空白を除く）の `%PDF-` で判定する。先頭がバイナリのときのみ、1024 バイト以内の `%PDF-` も許す（テキスト中の `%PDF-` は PDF にしない）
- PNG は 8 バイトのシグネチャ、JPEG は `FF D8 FF`、GIF は `GIF87a` / `GIF89a`、WebP は `RIFF....WEBP`、AVIF は ISO BMFF の `ftyp` brand
- 判定に悩むものは `file`（ダウンロード）に倒す

### 配信ヘッダー

共通:

- `X-Content-Type-Options: nosniff`
- `Content-Disposition`（inline または attachment、RFC 5987 の `filename*`）
- `ETag: "<sha256>"`
- `Cache-Control: private, no-cache`（毎回 ETag で再検証する。ログアウト後や削除済みの添付をブラウザキャッシュから見せない）
- `Cross-Origin-Resource-Policy: same-origin`
- `Content-Security-Policy: default-src 'none'`（HTML は `sandbox`、SVG は `style-src 'unsafe-inline'` と `sandbox` を追加）
- `Accept-Ranges: bytes`

`?download=1` は常に attachment（`?preview=1` と同時指定時も優先）、`?preview=1` は HTML / テキストを `text/plain` inline にする。

## 7. API

### 7.1 アップロード

```http
POST /api/pages/:id/attachments
Content-Type: application/octet-stream
X-Zeee-Filename: %E8%A8%AD%E8%A8%88%E8%B3%87%E6%96%99.pdf

<raw bytes>
```

- 認証必須。`sameOrigin` を満たすこと
- 対象ページは `deleted_at IS NULL` であること
- `Content-Length` があれば上限を先に検査し、なければストリームを上限付きで読む（[yjs.ts](../src/shared/yjs.ts) の `readBoundedBytes` を汎用化）
- ページクォータ（`SUM(byte_size)`）を検査
- 成功時 `201`:

```json
{
  "attachment": {
    "id": "…",
    "url": "/api/attachments/…",
    "kind": "pdf",
    "contentType": "application/pdf",
    "byteSize": 12345,
    "filename": "設計資料.pdf"
  }
}
```

- R2 put 成功後に D1 へ insert する。insert は「ページが有効（`deleted_at IS NULL AND purge_started_at IS NULL`）で、登録後のページ合計が上限以内」という条件付き SQL で、検査と登録を 1 文で原子的に行う。条件を満たさない場合は R2 に置いたオブジェクトを削除し、ページが無ければ `404`、容量超過なら `413` を返す
- 失敗した R2 削除は GC に任せる
- 監査ログ `attachment.upload`

エラー: `400`（空 body・ファイル名不正）、`401`、`403`（Origin）、`404`（ページなし）、`413`（サイズ・クォータ）。

### 7.2 配信

```http
GET /api/attachments/:id
```

- 認証必須。未ログインは `401`
- 行がなければ `404`
- `If-None-Match` が ETag と一致すれば `304`
- `Range` は単一レンジのみ R2 に転送し `206` / `Content-Range`。不正は `416`
- HEAD に対応できるなら同ヘッダーで本文なし

### 7.3 削除（将来）

```http
DELETE /api/attachments/:id
```

- 認証 + `sameOrigin`、R2 削除 → D1 削除、監査ログ
- 初版では UI を出さない

## 8. Markdown 連携

- 画像: `![alt](/api/attachments/<id>)`
- ファイル: `[name](/api/attachments/<id>)`
- alt / name は改行を空白にし、`\` と `]` をエスケープする
- URL は不変。revision・復元・バックリンクの excerpt でもそのまま機能する
- [MarkdownView.tsx](../src/components/MarkdownView.tsx) の `img` / `a` レンダラーは既存のまま使える。`rehype-sanitize` が相対 URL を通すことをテストで確認する
- raw HTML は許可しない（現在の sanitize を維持）
- [db.ts](../src/server/db.ts) の `excerptFromMarkdown` は画像・リンクを alt / テキストに変換するため、検索や一覧の抜粋は変わらない

### PDF 埋め込み（将来）

`@[pdf](/api/attachments/<id>)` を remark プラグインでリンクノードに変換し、`data-zeee-pdf` を付ける。sanitize schema は `a` の `data*` を既に許可しているので、`a` コンポーネントが `iframe` を描画する。標準の `![]()` は流用しない。

## 9. クライアント

### 9.1 アップロード

- `src/client/attachments.ts`
  - `uploadAttachment(pageId, file): Promise<AttachmentResult>`
  - `attachmentMarkdown(result): string`
- [CodeEditor.tsx](../src/components/CodeEditor.tsx)
  - `EditorView.domEventHandlers({ paste, drop })` を追加
  - `clipboardData.files` / `dataTransfer.files` があるときだけ `preventDefault` し、`onFiles(files)` を呼ぶ
  - 命令的ハンドルで `insertMarkdown(text)` を公開
- [Editor.tsx](../src/components/Editor.tsx)
  - 編集モードのツールバーに「ファイル」ボタンと hidden `<input type="file" multiple>`
  - アップロードキュー（順次実行）と状態表示
  - 成功ごとに `codeEditorRef.current?.insertMarkdown(...)`
  - 失敗はエラーテキストを出し、他のファイルは続行

挿入位置は、アップロード完了時点のカーソル位置（`selection.main.head`）とする。アップロード中に移動・選択した本文は削除せず、その位置に挿入する。アップロード中は閲覧モードへの切り替えをボタン・⌘E とも拒否し、エディタの準備ができるまでファイル選択を無効にする。

### 9.2 閲覧

- ラスタ画像と SVG は既存の `img` レンダラー。`max-width: 100%` は [styles.css](../src/styles.css) 済み
- PDF・テキストは通常のリンクとして開く（PDF はブラウザのビューア、テキストはそのまま表示）
- それ以外のファイルはダウンロード
- リンクは内部リンクと同じ扱いになり、attachment エンドポイントへ遷移する
- 壊れた参照は alt テキスト表示

## 10. ライフサイクルと GC

- ゴミ箱・復元: 添付は維持する
- 完全削除: [permanent.ts](../routes/api/pages/[id]/permanent.ts) で
  1. D1 の `page.purge_started_at` を立てて「完全削除中」にする（`beginPagePurge`）。この状態では `undeletePage` は復元を拒否し、`POST /api/pages/:id/undelete` は `409 PAGE_PURGE_IN_PROGRESS` を返す
  2. 対象ページの `object_key` を列挙
  3. R2 オブジェクトを削除
  4. `permanentlyDeletePage`（D1 cascade）
     R2 削除に失敗した場合は D1 を消さずに `503` を返す。`purge_started_at` は残るためページは復元できず、同じ完全削除リクエストを再試行すると残りのオブジェクト削除と D1 削除を続行できる（削除は冪等）。途中で消えたファイルがあるページを復元させないための仕様
- GC スクリプト `scripts/attachments-gc.mjs`: R2 の `pages/` を列挙し、D1 にない 24 時間以上前のオブジェクトを削除。S3 credential が必要なため手動運用とし、[operations.md](operations.md) に手順を書く。アップロードは R2 put の後に D1 insert するため、24 時間以内の未登録オブジェクトや完全削除中のページのものは削除しない
- 補足: ゴミ箱に長く残るページの添付は容量を使い続ける。必要なら「ゴミ箱 N 日後に完全削除」のポリシーを別途決める

## 11. セキュリティ

- ユーザー HTML / XML を `text/html` / `application/xhtml+xml` / `text/xml` で返さない
- SVG は `<img>` でのみ使う前提で `image/svg+xml` を返す。`default-src 'none'; style-src 'unsafe-inline'; sandbox` を付け、`<object>` / `<embed>` / iframe では開かない
- 常に `nosniff` + `Content-Disposition`
- magic bytes で判定し、拡張子・申告 MIME を信頼しない
- ファイル名は CR / LF / 引用符 / パス区切りを除去し、200 文字に制限
- アップロードは認証 + Origin 検査。取得も認証必須
- bucket は非公開。CORS ヘッダーを付けない（同一オリジンからのみ読む）
- セッション cookie は `__Host-zeee_session` を維持
- HTML を本気でプレビューしたくなった場合のみ、専用オリジン（例: `zeee-html.zliusercontent.com`）で `Content-Security-Policy: sandbox; default-src 'none'` を付けて返し、親側は `iframe sandbox`（`allow-scripts` なし）で表示する。R2 カスタムドメイン直配信では CSP を付けられないため不可
- PDF はブラウザ内蔵ビューアの隔離に依存する。厳格にしたければ PDF も将来の sandbox オリジンへ移せる

## 12. 制限とクォータ

| 制限                   | 値（案） |
| ---------------------- | -------- |
| 画像                   | 10 MiB   |
| PDF                    | 25 MiB   |
| HTML / SVG / テキスト  | 2 MiB    |
| その他                 | 25 MiB   |
| 1 リクエストの絶対上限 | 25 MiB   |
| ページあたり合計       | 100 MiB  |
| ファイル名長           | 200 文字 |

定数は `src/server/attachments.ts` に置く。ユーザー単位のレート制限は、必要になったら D1 の時間窓カウントで追加する。

## 13. 設定・インフラ

- [void.config.ts](../void.config.ts): `cloudflare.r2_buckets` に `{ binding: 'ATTACHMENTS', bucket_name: 'zeee-assets' }` を追加。`ASSETS` は静的アセットの binding と衝突するため使わない
- [types.ts](../src/server/types.ts): `ATTACHMENTS: R2Bucket`
- [celld/vite.ts](../celld/vite.ts) は `r2_buckets` を既に通す。`scripts/prepare-workerd-config.mjs` も対象キーに含む
- [infra/terraform/r2.tf](../infra/terraform/r2.tf): `zeee-assets` bucket を追加（`prevent_destroy`、マルチパート中断 lifecycle）。カスタムドメインと CORS は付けない
- [validate-deploy-config.mjs](../scripts/validate-deploy-config.mjs): `ATTACHMENTS` binding と bucket 名を検証
- ローカル開発: `celld dev` は R2 binding をローカル状態でエミュレートする（確認済み）
- バックアップ: `zeee-assets` を別 bucket へ S3 同期する手順を [operations.md](operations.md) に追記
- [README.md](../README.md) と [docs/ia/01-user-operations.md](ia/01-user-operations.md) を更新

`zeee-fleet`（celld 自身の耐久ストレージ）と `zeee-assets`（アプリの添付）は用途が違うので混ぜない。

## 14. テスト

- 単体: 各形式の magic bytes、偽装拡張子、切り詰め、テキスト判定、ファイル名サニタイズ、Content-Disposition、Markdown エスケープ
- ルート: `401` / `403` / `404` / `413` / `201`、種別ごとの配信ヘッダー、`304`、Range、`?download=1` / `?preview=1`
- D1: ページ完全削除で行が消える、ゴミ箱・復元で残る、クォータ計算、完全削除中の復元拒否、条件付き insert
- R2: テスト用のインメモリ fake を `tests/helpers/r2.ts` に用意
- ライフサイクル: R2 削除失敗時に D1 を消さない、再試行で収束する
- Oracle: 添付の状態遷移（upload → trash → restore → purge）を `tests/oracles/attachment-lifecycle.oracle.test.ts` として追加するか、統合テストで足りるかをフェーズ 1 で判断する。[docs/oracles.md](oracles.md) の記録ルールに従う

## 15. 実装フェーズ

| フェーズ                | 内容                                                                                     | 目安      |
| ----------------------- | ---------------------------------------------------------------------------------------- | --------- |
| 0. 前提確認             | `r2_buckets` の設定方法、`celld dev` の R2、sanitize の相対 URL、workerd pilot の config | 0.5 日    |
| 1. サーバー基盤         | migration、`ATTACHMENTS`、判定・制限・D1 ヘルパー、アップロード / 配信ルート、テスト     | 2〜3 日   |
| 2. エディタ UX          | クライアント API、paste / drop / ファイル選択、挿入、状態表示                            | 1 日      |
| 3. 閲覧の磨き込み       | 画像スタイル、PDF リンク、任意で PDF 埋め込み                                            | 0.5 日    |
| 4. ライフサイクル・運用 | 完全削除連動、GC、クォータ、Terraform、backup docs、CI validation                        | 1〜1.5 日 |

## 16. 未決事項

1. サイズ上限・ページクォータの最終値
2. PDF を inline のままにするか、常にダウンロードにするか
3. HTML の sandbox プレビューを初版に含めるか（含めない想定）
4. 添付の個別削除をいつ入れるか
5. ゴミ箱に残るページの添付をいつ回収するか
6. SVG の追加制限（最大寸法・要素数など）をどこまで入れるか

## 17. 実装状況

初版で実装済み:

- R2 `ATTACHMENTS` binding（bucket `zeee-assets`）と migration `0003`
- `POST /api/pages/:id/attachments`、`GET /api/attachments/:id`（認証・Range・ETag）
- magic bytes による種別判定、種別ごとのサイズ上限、ページクォータ
- エディタの paste / drop / ファイル選択と Markdown 挿入
- ラスタ画像・SVG・PDF・テキストの表示、HTML / XML のダウンロード配信
- ページ完全削除時の R2 掃除、deploy config の検証、Terraform の bucket 追加

未実装（必要になったら追加）:

- PDF の専用記法によるページ内埋め込み
- HTML の sandbox プレビュー（別オリジン）
- 孤児オブジェクトの GC スクリプト（[operations.md](operations.md) に手動手順を記載）
- 添付一覧・個別削除 UI
- サムネイル生成
