# Munin Manual Studio

**「AIとつくる、壊さない。」マニュアル制作を劇的に効率化する次世代マークダウンエディタ**

マニュアルやドキュメントの作成で、こんな悩みはありませんか？

* **「AIに任せたのに、変えてほしくない場所まで勝手に書き換えられた…」**
* **「画面が変わるたびにスクリーンショットを撮り直すのが面倒…」**
* **「日々のドキュメント作成・更新をもっとラクに終わらせたい！」**

**Munin Manual Studio** なら、必要な箇所だけを安全にAI編集し、スクリーンショットの撮影・注釈・再撮影までこれひとつで完結できます。

<br />

<br />

<br />

![Munin Manual Studio 編集画面と基本操作](docs/assets/readme-quickstart.png)

* [主な機能](#主な機能)
* [クイックスタート](#クイックスタート)
* [スクリーンショットの撮影と管理](#スクリーンショットの撮影と管理)
* [AI接続とAIターミナル](#ai接続とaiターミナル)
* [関連ドキュメント](#関連ドキュメント)

## 主な機能

* **Markdown編集**: リッチテキスト編集・Markdownソース編集の切替、分割プレビュー（編集＋プレビュー）、Mermaid図、カスタマイズ可能な書式ツールバー、全文検索・置換、見出しアウトライン移動に対応。
* **原稿作成支援・AI部分編集**: 選択範囲やカーソル位置の「AIで修正・挿入」（複数推敲スキルの並列Diff比較に対応）に加え、「原稿作成支援」から操作記録の下書き化、FAQ等の派生ページ作成、外部AI向け指示パッケージ出力に対応。
* **スクリーンショット管理（MarkIts連携）**: AI設定なしで実画面の撮影・操作記録・注釈・クロップ・再撮影・候補比較が可能。
* **画像・撮影リソース管理**: 撮影リソース一覧と画像整理ダイアログで、使用原稿の確認・挿入・差し替え・未使用画像の退避（`.munin/trash`）と復元に対応。
* **AIターミナル連携**: Codex・Claude・Agyをアプリ内ターミナルから起動し、ローカルMCPサーバー（`munin-studio`）と同梱MarkItsツール（`--studio-tools`）で実画面の撮影・UIMap解析・推敲・原稿編集を実行。
* **原稿チェック・HTML出力**: 「原稿チェック」（品質・リンク検査、自動校正・用語統一、事実確認、鮮度・影響範囲）と、「HTML出力」（MkDocs / Zensical / Python不要の単一HTML、ナビゲーション編集、読者別出力）に対応。

## クイックスタート

### 前提条件

* **配布版を利用する場合**: GitHub ReleasesのZIPを展開し、OSごとの実行ファイル（Windows: `manual-studio.exe`、macOS: `Munin Manual Studio.app`、Linux: `manual-studio`）を起動します。Markdown編集と手動撮影にNode.jsやRustは不要です。
* **ソースから起動する場合**: Python 3、Node.js（npm）、Rust（Cargo）を用意します。MarkItsは`crates/markits`のGitサブモジュールとして管理しています。

初回取得時は次を実行してください。

```sh
git clone --recurse-submodules https://github.com/tamon-ishii/munin_manual_studio.git
```

既存のチェックアウトでは、`git submodule update --init --recursive`で取得できます。親リポジトリの更新後も同じコマンドで参照先を合わせてください。

起動ランチャーはMarkItsのソースが未取得の場合に自動で取得します。以前の構成のキャッシュやデータが残っている場合は、`.munin/launcher-backups`へ保管してから取得し、ビルドキャッシュを再利用します。

プロジェクトルート（`start_manual_studio.py`のあるフォルダー）で次を実行して起動します。

```sh
python3 start_manual_studio.py
```

### 基本の操作手順

![クイックスタートの操作箇所](docs/assets/readme-quickstart.png)

1. 画面上部の「**開く**」（①）を押し、対象プロジェクトのフォルダーをワークスペースとして開きます（フォルダ名メニューから最近開いたフォルダーも選べます）。
2. 左ペインのファイルツリーで既存の原稿を選ぶか、「**＋ 作成 ▾**」（②）から新規原稿を作成して編集します。
3. 必要に応じて「**AI設定**」で接続を設定します。修正する文章やMermaidコードを選択するか挿入位置にカーソルを置き、「**AIで修正・挿入**」（③、選択中は「選択範囲をAIで編集」、Ctrl/Cmd+Shift+G）を開きます。指示を入力して「候補を作成」を押し、差分（Diff）を確認して「選んだ変更を反映」で確定します。
4. 右側のプレビューと上部の「**原稿チェック**」（④）でリンクや画像参照を確認し、「**保存**」（Ctrl/Cmd+S）で原稿を保存します。

**操作後の結果**: 編集したMarkdown原稿がプロジェクトに保存され、プレビューに即座に反映されます。HTML出力の準備とコマンドは[HTML出力と困ったときの対処](manual_doc/publishing-and-troubleshooting.md)を参照してください。

### HTMLを出力する

上部の「HTML出力」を開き、「基本出力」タブで「MkDocs」「Zensical」または「単一HTML（Python不要・PDF印刷対応）」を選んで「HTMLを作成」を押します。「出力先フォルダー」はデスクトップ版の「参照…」で選ぶか、プロジェクトからの相対パスを入力します。「未使用の画像をHTML出力に含めない」チェックのほか、「ナビゲーション」タブでの目次順・セクション編集や、「読者別出力」タブでの対象読者ごとのHTML出力にも対応しています。「出力先を保存」または「HTMLを作成」で変更が保存されます。

デスクトップ版はHTMLの作成が完了すると、出力したトップページを自動で開きます。「HTMLを開く」から、入力欄の出力先にあるトップページを再度開けます。

「設定」→「HTML出力」で、公開サイト名・既定の出力先・MkDocs実行ディレクトリ（`.venv` 探索先）・未使用画像の除外設定を保存できます。サイト名と目次設定は再出力時に反映されます。

Studioから参照できるPATHに `zensical` があれば、そのまま使えます。プロジェクトや親フォルダーの `.venv` にインストールしたMkDocs / Zensicalも利用できます。PATHを変更した場合はStudioを起動し直してください。CLIでは `manualctl build-zensical --root PROJECT` や Python 不要の `manualctl build-single-html --root PROJECT` を使えます。Studioは公開用の一時設定を生成し、ZensicalにはMaterialに近いclassicテーマを使います。

## スクリーンショットの撮影と管理

デスクトップ版でスクリーンショットを追加・更新するには、次の手順で操作します。手動での撮影・再撮影・MarkIts編集にAI設定は不要です。

### 1. 対象アプリケーションの設定

![対象アプリケーションの設定ダイアログ](docs/assets/readme-app-register.png)

1. 上部ナビゲーションの「**対象アプリ設定**」を開き、「**起動コマンド**」に対象アプリの実行ファイルまたは起動コマンド、必要に応じて「**引数（1行に1つ）**」「**アプリの起動フォルダー（省略可）**」「**AIに伝えるアプリの概要**」を入力します。
2. 「**設定を保存**」を押してプロジェクトに設定を保存します。

**操作後の結果**: 登録内容がプロジェクトの`.munin/target-application.json`に保存され、撮影やAI連携時に参照されます。

### 2. 画面の撮影・注釈と原稿への挿入

![リソース一覧とスクリーンショット操作](docs/assets/readme-screenshot-workflow.png)

1. 必要に応じて「**対象アプリ設定**」で対象アプリを準備します。
2. 左ペイン「**撮影リソース**」の「**撮影**」、または上部の「**画面を撮影**」から撮影を開始します。
3. 対象アプリの画面を表示して撮影し、MarkItsで番号バッジ・枠線・矢印・吹き出し・クロップを編集して保存します。
4. 原稿を開いた状態で「画面を撮影」から開始した場合は挿入位置を確認して原稿へ反映します。「撮影リソース」から撮影した場合は、対象画像の操作から原稿へ挿入できます。アプリ画面が変わった場合は再撮影やMarkItsでの再編集・候補の比較採用を行えます。

**操作後の結果**: 原本と編集履歴を保持したまま完成画像が`docs/assets/`（またはプロジェクトの画像保存先）に出力され、原稿内にMarkdown画像リンクが挿入されます。

## AI接続とAIターミナル

文章・図のAI接続は画面上部の「**設定**」→「**AI接続**」で設定し、変更は自動保存されます。

* **CLIツール**: 対応するAI CLI（Agy / Claude / Codex）をPATHから実行できるようにし、認証を済ませて「AIエージェント」を選びます。
* **ローカルLLM**: OllamaやLM Studioなどを起動し、エンドポイントURLとモデルを指定します。
* **クラウドAPI**: OpenAI互換APIのエンドポイントURL、APIキー、モデルを指定します。

アプリ内の「**AIターミナル**」でCodexまたはClaude Codeを起動すると、StudioのローカルMCPサーバー `munin-studio` がそのセッションに追加されます。`/mcp` で接続を確認でき、ウィンドウ一覧、スクリーンショット撮影、画像のUIMap確認、MarkIts注釈、操作スクリプトの検証をAIに依頼できます。MCPの保存先はStudioで開いているプロジェクトです。

Codex・Claude Code・Agyでは「自動審査」を切り替えられます。オンにすると、次の接続でCLIが対応する自動審査モードを使います。接続中に切り替えると再接続の確認が表示されます。

`annotate-and-insert` は、既存のスクリーンショットを `scene` で加工して新しいPNGに保存し、開いている原稿のカーソル位置に挿入します。必須引数は `image`、`output`、`scene` です。挿入後の原稿は未保存なので、内容を確認してから保存できます。新しく撮影する場合は、先に `capture` を使います。

| MCPツール | 用途 |
|---|---|
| `active-editor` | 開いている原稿とカーソル位置、未保存の有無を確認します。`include_content: true` で編集中の本文も取得できます。 |
| `find-images` | `query` で、画像や撮影リソースを名前、パス、使用先の原稿から検索します。 |
| `insert-image` | `image` にPNGまたはJPEGのパス、または `resource_id` に撮影リソースIDを指定し、カーソル位置へ挿入します。 |
| `preview-edit` | `page`、`before`（現在の本文）、`after`（変更案）を渡し、Studioで選んだ差分だけを原稿に反映します。 |
| `proofreading-skills` | 標準およびプロジェクト独自の推敲スキルとルールを取得します。 |
| `proofread-text` | `source` と `skill` を渡すと、設定済みのAPIまたはローカルLLMで添削し、Markdownを `content` で返します。 |
| `proofread` | `page`、現在の本文 `before`、スキルIDをキーにした最大3案の `drafts` を渡します。Studioで差分ごとに採用した箇所を、未保存の編集として反映します。 |
| `import-generated-image` | 接続中のAIクライアントが生成した画像を `image` で指定し、Studioの生成画像リソースに取り込みます。応答の `path` を `insert-image` に渡せます。 |

画像生成と原稿の添削は、AIターミナルからMCP経由で扱います。Studioの「原稿チェック」では、ローカルリンクや画像参照の検査と、保存済みのレビュー結果の確認ができます。

プロジェクト独自の推敲スキルは、プロジェクト直下の `.munin/proofreading-skills.json` に追加します。IDは半角英数字、ハイフン、アンダースコアを使い、標準スキルと重複させないでください。

```json
[
  {"id":"house-style","rules":"文末を「です・ます」に統一し、ボタン名を「」で囲む。"}
]
```

`insert-image` と `preview-edit` はエディター上の編集として反映され、原稿の保存はStudioから行います。

`.munin/ai-terminal/` のガイドと同梱の `--studio-tools` は、Agyや操作スクリプトの実行にも利用できます。ファイルの追加・削除・名前変更はファイルツリーに自動で反映されます。開いている原稿が外部で更新されると、Studioは編集中の変更がない場合に自動で読み直します。未保存の変更がある場合は編集内容を保持し、外部更新を通知します。

## 関連ドキュメント

* 利用者向けガイド:
  * [Munin Manual Studio 利用ガイド](manual_doc/index.md)
  * [準備と最初の原稿作成](manual_doc/getting-started.md)
  * [原稿編集とAI支援](manual_doc/editing-and-ai.md)
  * [画像とスクリーンショットの管理](manual_doc/images-and-screenshots.md)
  * [HTML出力と困ったときの対処](manual_doc/publishing-and-troubleshooting.md)
  * [全文検索・置換・Git履歴](manual_doc/search-outline-and-git.md)
* アプリ起動・開発環境の説明: [Manual Studio README](apps/manual-studio/README.md)
* 現行の機能・保存先・互換仕様: [仕様一覧](docs/specs/README.md)
* 要件と変更計画の区別: [OpenSpecの案内](openspec/README.md)
