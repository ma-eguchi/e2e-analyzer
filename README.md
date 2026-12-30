# E2E Analyzer

Playwright と [e2e](https://e2e.com) のテストコードと実行結果を読み、テストを遅くしている箇所と、最初に見る失敗を根拠つきで示します。診断中にテストコードを書き換えたり、テストを実行したりしません。

診断の入口は2つあります。テストを実行せずに調べるなら `npx e2e-analyzer`、フックや操作ごとの時間まで測るなら専用 Reporter と `cli.cjs analyze` を使います。npm のパッケージに入っているのは前者だけです。

## e2e のAI操作とリプレイを調べる

バージョン 0.2.0 から e2e のテストと実行レポート（`report-1`）に対応しています。Node.js 22 以上で、診断対象のプロジェクトのルートから実行します。

```sh
npx e2e-analyzer@0.2.0 --input .e2e/report.json --out artifacts/diagnosis
```

保存先を変更している場合は `--input` に実際のレポートのパスを渡してください。ソースだけを調べる場合は `--no-report` を使います。

- ソースから `agent.act` や `agent.assert` などを呼んでいる位置を示します。Playwright と e2e が混在するプロジェクトも診断できます。
- 実行レポートからモデル呼び出し回数、入力・出力トークン、操作の再生回数、記録との不一致（`REPLAY_STALE`）、キャッシュミスを集計します。取得できない使用量は不明と表示します。
- 診断結果は `artifacts/diagnosis/e2e-analyzer.html` と `e2e-analyzer.json` に保存します。診断にモデルやブラウザは不要です。

[20件の同時依頼で4方式を比較した結果と再現手順](https://github.com/ma-eguchi/e2e-analyzer/blob/a3a44d7f41fa89b3202bfd557566df921a28cf2f/docs/e2e-hybrid.ja.md)も参照してください。比較実験のコードは GitHub で配布しています。

## テストコードとレポートを調べる

Node.js 22 以上が必要です。診断したいプロジェクトのルートで実行します。

```sh
npx e2e-analyzer --no-report
```

別の場所にあるプロジェクトは、`npx e2e-analyzer ../my-app` のように引数で渡します。CI で使うなら、バージョンを固定して開発用の依存に入れてください。

```sh
npm install --save-dev --save-exact e2e-analyzer
```

`waitForTimeout`、`networkidle`、`force: true`、`.only`、直列実行、スキップの場所を、ファイル名と行番号で示します。設定ファイルやテストは実行しません。

Playwright の JSON レポートがあれば、失敗のまとまりと遅いテストの上位5件も示します。`--out` をつけると `e2e-analyzer.html` と `e2e-analyzer.json` を書き出し、同名のファイルは置き換えます。

```sh
npx playwright test --reporter=json > results.json
npx e2e-analyzer --input results.json --out artifacts/diagnosis
```

1行目はテストを実行してレポートを作るコマンドです。すでに JSON レポートがあれば、2行目だけで調べられます。下で説明する専用 Reporter の `analyzer-report.json` も渡せます。

| オプション | 動作 |
|---|---|
| `--input FILE` | 読み込む JSON レポートを指定する |
| `--no-report` | レポートを自動で探さず、テストコードだけを調べる |
| `--out DIR` | HTML と JSON を書き出す |
| `--json` | 全件を JSON で標準出力に出す |
| `--fail-on none\|error\|warning` | 指定した段階以上の指摘があれば終了コード1にする。既定は `none` |
| `--layers preview\|openai` | 検査項目を単体、結合、E2E のどこに置くかの案を出す |

終了コードは、完了なら0、`--fail-on` に達したら1、引数や入出力のエラーなら2です。

### コードから分かる範囲

- 示すのは指摘の場所で、実行回数や短縮できる時間ではありません。ループや複数のプロジェクトで何度実行されたかは、レポートで確かめてください。
- 動的に組み立てた設定、独自のファイル名、別ファイルのヘルパーは追い切れません。範囲が不確かな設定には警告を出します。
- 失敗は、症状と、ロケーターまたは発生箇所が同じものをまとめます。同じまとまりでも、原因は別かもしれません。
- 出力にはファイルのパスとプロジェクト名が入ります。共有前に確認してください。
- `--layers openai` は実験機能です。`OPENAI_API_KEY` を使って検査の種類と操作の分類ラベルを OpenAI に送り、料金がかかる場合があります。模擬応答でしか試していません。`preview` と通常の診断は、外部に何も送りません。

## フックと操作の時間まで測る

専用 Reporter で記録すると、次のことが分かります。

| 見つけるもの | 示す内容 |
|---|---|
| 固定待ち（`waitForTimeout`） | ファイルと行、回数、実測時間 |
| 共通の前処理（`beforeEach`） | ファイルと行、件数、待ちと fixture の準備を除く時間 |
| 共通の先頭操作（`test.step`） | 操作名の並び、件数、待ちを除く時間 |
| 遅いテスト | リトライを含む試行合計の上位5件 |

それぞれに推奨変更と、変更前に確かめる副作用を添えます。変更後も不具合を検出できるかどうかは自動では判定しません。

専用 Reporter は npm のパッケージに入っていないので、clone して使います。`npm ci` は不要です。

```sh
git clone https://github.com/ma-eguchi/e2e-analyzer.git ~/e2e-analyzer
```

診断したいプロジェクトで、専用 Reporter をつけてテストを実行します。

```sh
npx playwright test --reporter=list,$HOME/e2e-analyzer/lib/reporter.cjs
node ~/e2e-analyzer/cli.cjs analyze --input analyzer-report.json --out analyzer-result
```

`analyzer-result/index.html` をブラウザで開きます。同じ内容が `summary.json` にも入ります。出力先の2ファイルは再生成時に置き換わります。

`analyzer-report.json` の出力先は環境変数 `E2E_ANALYZER_REPORT` か、設定ファイルの `reporter: [['/path/to/e2e-analyzer/lib/reporter.cjs', { outputFile: 'out/report.json' }]]` で変えられます。

`analyzer-report.json` にはステップ名がそのまま残り、`fill` の入力値を含む場合があります。共有やコミットの前に確認してください。

### 記録から分かる範囲

- Playwright 標準の JSON も `--input` に渡せます。ただし API 呼び出しとフックが記録されないため、固定待ちと `beforeEach` は未計測になります。
- 固定待ちの指定値は Playwright の記録に含まれないため、実測平均を表示します。`test.step('waitForTimeout(400)', ...)` のように名前に書いた場合だけ指定値も表示します。
- 共通の先頭操作は `test.step` のトップレベルの名前で比べ、各テストの最後の操作は本体とみなして除きます。途中で分かれるテストがあれば、合計時間が最も長い並びから順に示します。
- 名前や位置が同じでも、再利用して安全とは限りません。入力と状態の独立性を確認してください。

## 同梱のベンチマーク

固定待ちと共通操作が占める時間を、ローカルの架空の購入テストで別々に計測します。短縮しても仕込んだ不具合を検出できるかも確かめます。外部サービスや認証情報は不要です。

### デモを動かす

npm と Chromium を使います。macOS と Linux を想定し、最新結果の参照にシンボリックリンクを使います。

```sh
npm ci
npx playwright install chromium
npm run check
npm run demo
```

Linux でシステム依存も必要な場合は `npx playwright install --with-deps chromium` を使います。デモの出力は [artifacts/latest/index.html](artifacts/latest/index.html) と同じ場所の `summary.json` です。HTML はオフラインで読めます。デモは各方式1回の参考値で、故障試験は未実施です。

### 実験台

`node app/server.cjs` で http://127.0.0.1:4173 を開けます。Ctrl+C で終了すると注文と保存状態は消えます。テストでは各ワーカー専用のランダムなポートが自動的に割り当てられます。

```sh
npx playwright test --list
npm run e2e
npx playwright test --project lean
BUG=coupon npx playwright test --project lean --grep ' C02$'
```

最後のコマンドは意図的に失敗します。`BUG` は `none`（既定）、`coupon`、`shipping`、`decline`、`duplicate`、`cart` から一つだけ選びます。`LATENCY_MS` はログイン、カート追加、配送先確定、注文の各 POST に加える時間で、既定は120です。期待値は [cases.cjs](cases.cjs) に固定しています。

### 計測と比較

```sh
npm run bench -- --warmup 1 --runs 5 --workers 1 --latency-ms 120
npm run bench -- --warmup 0 --runs 1 --workers 1 --latency-ms 0
npm run verify:faults
npm run analyze -- --input artifacts/latest --out artifacts/diagnosis
```

| 方式 | 準備 | 連続して購入まで操作 |
|---|---|---|
| slow | 毎回 UI、共通の3操作後に各400ms待機 | 12件 |
| lean | 毎回 UI、表示状態と期待値を確認 | 12件 |
| fork | ワーカーごとに UI で準備。C01 は通し、残りは独立セッションに復元 | 1件 |

主比較は lean → fork です。slow → lean は意図的な固定待ち36回（指定合計14.4秒）を除く別の実験です。全方式で新規 BrowserContext と同一の購入・検査処理を使います。fork は配送先確定後のメモリ内の会員状態を複製します。DB、ブラウザのメモリや履歴、処理中の通信には対応しません。期限切れや画面間の引き継ぎに依存する問題を見逃し得るため、lean を全経路の対照として維持します。

各方式を新規プロセスで逐次実行し、本計測の先頭を slow、lean、fork と循環させます。親の単調時計でプロセス起動直前から終了までを測ります。ブラウザ、サーバー、保存と復元、後処理を含み、依存取得や比較レポート作成は除外します。予熱と故障試験も集計対象外です。短縮秒数は基準中央値から変更後中央値を引いた値で、短縮率はこれを基準中央値で割ります。失敗・欠測があると比較を保留します。

`verify:faults` は全方式で正常12件を確認し、故障ごとに新規プロセスで代表1件を実行します。ID、検査名、期待値、実測値、段階の全一致を要求します。対象成功は見逃し、無関係な失敗は実行エラーです。fork の cart は準備時に検出します。正常36件と故障15組の全てが揃うとコマンドが成功します。

実行別の `artifacts/<run-id>/` に条件と順序を含む `run.json`、`raw/`、関連する実行IDを示す `refs.json`、集計とHTMLが残ります。`latest` は最新の実行を指します。別条件の故障検証は区別して表示します。過去の結果は移動せず、比較をリセットするには `artifacts` を別名に変更してください。

## GitHub Actions

PR では依存取得、ブラウザ不要の検査、Chromium の準備、lean 全件を実行します。Actions → E2E Analyzer → Run workflow では120msの反復、0msの参考計測、故障検証を同じジョブで順番に実行します。集計 JSON と HTML だけを5日間保存します。ジョブ全体の時間や費用はこのベンチマークでは測れません。

## ライセンス

[MIT](LICENSE)
