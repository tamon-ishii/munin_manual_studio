# Munin Manual Studio 操作マニュアル

**Munin Manual Studio** は、人間と AI がそれぞれの強みを活かしながら、実画面のスクリーンショット撮影・注釈付け・原稿執筆・品質検査・HTML 公開までをひとつの画面で完結できるマークダウンマニュアル制作スタジオです。

## 画面構成と主な操作入口

![Munin Manual Studio の全体画面と操作入口](assets/studio-current-overview.png)

1. **プロジェクト操作**（フォルダー名メニュー / 「**開く**」）：作業対象のプロジェクトフォルダーを開いたり、最近開いたフォルダーへ切り替えたりします。原稿・画像の保存先確認も行えます。
2. **表示と設定**（「**表示 ▾**」 / 「**設定**」）：ファイルツリー・撮影リソース一覧・AIターミナルの表示切替とレイアウト初期化、および「**設定**」（`キーボード` / `撮影` / `文章・図のAI` / `用語集` / `HTML出力` / `外観` の6タブ）を開きます。
3. **雛形作成・対象アプリ設定**（「**AIで雛形作成**」 / 「**対象アプリケーションの設定**」）：プロジェクト全体の構成案をAIで下書きしたり、MarkIts で撮影する対象アプリの起動パス・引数・作業フォルダーを登録したりします。
4. **原稿の保存・撮影・検査・公開**（「**保存**」 / 「**撮影**」 / 「**原稿チェック**」 / 「**HTML出力**」）：現在の原稿を保存し、MarkIts による画面撮影、リンク・注釈・用語集の一括検査、MkDocs / Zensical での静的 HTML 出力を実行します。
5. **原稿を編集**（リッチテキスト / Markdown ソース / 分割プレビュー / **AIメモバナー**）：通常の書式編集と Markdown ソース編集を切り替えながら執筆できます。原稿内に `<!-- ai-note: ... -->` が含まれている場合は、上部に青いAIメモバナーが表示され、ワンクリックで一覧確認・AIへの一括依頼が可能です。
6. **AIターミナル**（「**編集箇所を送る**」 / 「**AI協業ツール**」 / 「**外部変更を確認**」）：アプリ内蔵ターミナルから Codex / Claude Code / Agy を起動し、ローカル MCP サーバー `munin-studio` と連携して協業します。エディタの選択箇所を文脈付きで渡したり、5種類の横断支援ツールを呼び出したり、AI が編集した複数ファイルを Diff トレーで安全に承認・差し戻しできます。

## マニュアル目次

| ページ | 内容 |
| --- | --- |
| [準備と最初の原稿作成](getting-started.md) | OS別の起動方法、プロジェクトの開き方、最初の原稿作成と保存手順 |
| [原稿編集・AI支援・AIターミナル](editing-and-ai.md) | リッチ編集・書式ツールバー、AI接続設定、部分修正、AIターミナルの基本操作 |
| [画像とスクリーンショットの管理](images-and-screenshots.md) | MarkIts での撮影・注釈・クロップ・再撮影、撮影リソース一覧、表示設定 |
| [AIとの協業ワークフロー](ai-collaboration.md) | 用語集・強化された原稿チェック・エディタ⇄ターミナル文脈連携・AIメモ・外部変更確認トレー |
| [AI協業ツールとMCPリファレンス](ai-collab-hub.md) | 構成ダッシュボード・読者別出力・事実裏取り・アプリ変更影響・操作記録→手順書・派生生成・多言語差分同期・MCP一覧 |
| [全文検索・置換・Git履歴](search-outline-and-git.md) | ファイルツリー検索、相対リンク自動更新付きのファイル移動、全文検索・選択置換、原稿単位のGitコミットと復元 |
| [HTML出力と困ったときの対処](publishing-and-troubleshooting.md) | MkDocs / Zensical による静的サイト生成、公開時の自動クリーンアップ、トラブルシューティング |
| [日常の運用手順チェックリスト](operations.md) | 執筆・撮影・AI更新・公開前確認を一連の流れで確認できる運用手順まとめ |

## 基本ワークフロー

```mermaid
flowchart LR
    A["1. プロジェクトを開く\n用語集・対象アプリを設定"] --> B["2. 画面撮影・操作記録\n(MarkIts連携)"]
    B --> C["3. 原稿執筆・AI協業\n(AIメモ / ターミナル連携 / 協業ツール)"]
    C --> D["4. 外部変更の確認と承認\n(Diffトレー / 原稿チェック)"]
    D --> E["5. HTML出力\n(MkDocs / Zensical / 読者別ビルド)"]
```

## 前提条件と動作環境

利用目的に応じて、以下の環境を準備してください。

* **配布版を利用する場合（Markdown編集・手動撮影）**:
  * GitHub Releases の ZIP を展開し、OS 別の実行ファイル（Windows: `manual-studio.exe`、macOS: `Munin Manual Studio.app`、Linux: `manual-studio`）を起動します。
  * Markdown 編集および MarkIts を使った手動の画面撮影・注釈編集に Node.js や Rust は不要です。
* **ソースから起動する場合**:
  * Python 3、Node.js（npm）、Rust（Cargo）を用意します。
  * 初回取得時は `git clone --recurse-submodules`、既存リポジトリでは `git submodule update --init --recursive` で `crates/markits` サブモジュールを取得したうえで、プロジェクトルートから以下を実行します。

```sh
python3 start_manual_studio.py
```

* **AI 連携・HTML 出力を利用する場合（任意）**:
  * **AI 機能 / AI ターミナル**: 「**設定** → **文章・図のAI**」で接続先（CLI ツール：Codex / Claude Code / Agy、ローカル LLM、または OpenAI 互換クラウド API）を設定します。AI ターミナルを使う場合は、対応する CLI が PATH 上にあり認証済みであることを確認してください。
  * **HTML 出力**: Python 環境に `mkdocs-material` または `zensical` を用意します（プロジェクト直下の `.venv` にあるツールも自動検出されます）。詳細は [HTML出力と困ったときの対処](publishing-and-troubleshooting.md) を参照してください。

## 主なショートカットキー一覧

| 操作 | Windows / Linux | macOS |
| --- | --- | --- |
| 原稿を保存 | `Ctrl+S` | `Cmd+S` |
| 元に戻す / やり直す | `Ctrl+Z` / `Ctrl+Shift+Z` (`Ctrl+Y`) | `Cmd+Z` / `Cmd+Shift+Z` |
| 選択範囲をAIで修正・挿入 | `Ctrl+Shift+G` | `Cmd+Shift+G` |
| 編集箇所をAIターミナルへ送る | `Ctrl+Shift+T` | `Cmd+Shift+T` |
| カーソル位置にAIメモを挿入 | `Ctrl+Shift+M` | `Cmd+Shift+M` |
| ファイルツリーの絞り込み検索 | `Ctrl+F` | `Cmd+F` |
| プレビューを再読込 | `Ctrl+Shift+R` | `Cmd+Shift+R` |
| MarkIts グローバル撮影ショートカット | `Ctrl+Shift+E`（設定で変更可） | `Cmd+Shift+E`（設定で変更可） |

> [!TIP]
> ショートカットキーは画面上部の「**設定** → **キーボード**」および「**設定** → **撮影**」からカスタマイズできます。

初めて使う方は、[準備と最初の原稿作成](getting-started.md) から読み始めてください。AI と連携した効率的な執筆方法を知りたい方は、[AIとの協業ワークフロー](ai-collaboration.md) を参照してください。
