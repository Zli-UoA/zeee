# Oracle テスト

TanStack Oracles は、生成した操作列を実装と独立したモデルに渡し、操作ごとの結果を照合する。既存のテストと同じ Vite+ テストランナーで実行する。

| オラクル                                                               | 検証する振る舞い                                                        | 検証範囲                                                                             |
| ---------------------------------------------------------------------- | ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| [ページ管理](../tests/oracles/page-lifecycle.oracle.test.ts)           | パス競合、改名後の旧リンク、ゴミ箱、本文の反映、検索結果とカーソル      | SQLite 上の DB API。正規化済みパス、ASCII の FTS / LIKE 検索                         |
| [共同編集](../tests/oracles/page-room.oracle.test.ts)                  | 保存後の ACK、書き込み失敗、更新の順序逆転、再起動後の再接続と同期      | 模擬 Durable Object と Yjs クライアント。実ネットワークとログの圧縮は範囲外          |
| [編集内容の検索反映](../tests/oracles/page-publication.oracle.test.ts) | 本文の保存、FTS 更新の間引き、編集を止めた後の検索反映                  | 模擬 Durable Object のアラームと SQLite の FTS。アラームの再試行とログの圧縮は範囲外 |
| [未送信の編集](../tests/oracles/pending-updates.oracle.test.ts)        | 重複 ACK と残りの更新、最新チェックポイント、ユーザー・ページごとの分離 | fake-indexeddb と同時に届く重複 ACK                                                  |
| [リビジョン](../tests/oracles/revisions.oracle.test.ts)                | ページごとの連番、新しい順の 50 件、一覧から外れた版の個別取得          | DB API への逐次保存。自動保存の間隔や復元リクエストは範囲外                          |

## 実行と再現

```sh
pnpm test:oracles
pnpm lint:oracles
pnpm test:oracles:gaps
```

各オラクルは固定シード、ランダムシード、名前付きの操作列を使う。失敗時は出力された `Replay:` 行の環境変数とテスト名を使う。コマンドが `vitest run` で出力された場合は `pnpm exec vitest run` に置き換える。

```sh
ORACLE_SEED=9217 ORACLE_PROPERTY=page-lifecycle pnpm test:oracles
```

ギャップ検査は一時的に実装を改変し、モデルとの比較が改変を検出できるか調べる。出力の末尾に表示される `summary.md` に、未改変のテスト結果、検出できなかった改変、再調査に使える情報がある。対象ファイルを絞るには次のように実行する。

```sh
pnpm exec oracle-gaps --package . --config vite.config.ts \
  --source src/client/persistence.ts --seed 8111 --contexts 2
```

PR の CI では通常のテストと Oracle 用 lint に加え、固定シードで各ファイルの改変をサンプリングする。ギャップ検査の終了コード 0 はレポート生成の完了を表す。検出できなかった改変は CI ログの `gap` や `unowned` を確認する。

## 追加・変更

- `tests/oracles/*.oracle.test.ts` に、仕様の出典、検証する範囲、対象関数を記録する。新しい対象ファイルは `test:oracles:gaps` に追加する。
- モデルの期待値は入力した操作だけから計算する。実装の関数やドライバーが観測した値は、比較時に使う。
- ドライバーでは実際の公開 API を使い、生成された ID や返却順など、仕様で固定していない値を正規化する。
- 固定の再現履歴と、意図的に誤らせた結果を拒む校正テストを加える。ギャップが見つかったら、到達する操作列、ドライバーの観測値、モデルとの比較を確認する。

パッケージに同梱された手順は `node_modules/@tanstack/oracles/skills/` にある。テストの設計には `oracles-design/SKILL.md`、調査には `oracles-explore/SKILL.md` を参照できる。
