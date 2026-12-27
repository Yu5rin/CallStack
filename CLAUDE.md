# CallStack — リポジトリ運用方針

## コミットの名義

このリポジトリで作業する AI コーディングエージェント（Claude Code 等）は、
**コミットの author / committer に必ず次を使うこと。** 本名や個人のメールアドレスは使わない。

```
YUGO <220513216+Yu5rin@users.noreply.github.com>
```

作業前に必ず確認する：

```bash
git config user.name "YUGO"
git config user.email "220513216+Yu5rin@users.noreply.github.com"
```

## コミットメッセージ・PR に書かないもの

- `Co-Authored-By: Claude ...`
- `Claude-Session: https://claude.ai/code/session_...`
- `🤖 Generated with [Claude Code]...`

ハーネス側の既定テンプレートがこれらを付ける場合でも、この方針を優先し、
push・PR作成前に取り除くこと。

## 不可逆操作について

force push・履歴の書き換え（`git filter-branch` 等）・リポジトリの公開設定変更は、
実行前に必ずユーザーの確認を取ること。

## リリース

- 説明は README、リリース本文は変更点だけにする。インストール・更新方法・主な機能・動作環境など、
  版をまたいで変わらない説明は README に書き、リリース本文には載せない
- リリース本文の `##` 見出しは「## 変更点」と「## ダウンロード」の2つだけ。その版の変更の小見出しは `###` 以下
  - 変更点はその版の分だけ書く（前の版の変更点を積み重ねない）。利用者向けの日本語で書き、
    コミットの件名や内部の名前（関数名・変数名など）をそのまま載せない
  - その版に上げるときだけ必要な注意（手動での入れ替えが要る等）は `###` として変更点の中に書く
  - ダウンロードはファイル・サイズ・SHA256 の表にする
  - 最後に1行「インストールと更新の方法は [README](https://github.com/Yu5rin/CallStack#インストール) をご覧ください。」
  - 題名行（`# CallStack vX.Y.Z` など）は書かない。自動生成の「What's Changed」「Full Changelog」も載せない
- リリースのタイトルはタグと同じ表記（`vX.Y.Z`）にする
- release.yml は `workflow_dispatch` だけで起動する。タグの push を起動条件に戻さないこと
  （下書きを公開するとタグが作られるため、公開直後にもう一度ビルドが走り、書き入れた変更点が仮の文で上書きされる）
- 自動更新（`src/main/update/`）はリリース本文を読まない。GitHub の API も使わない。読むのは
  `releases.atom`（各 entry のリンク末尾のタグ名）と、新しい版があるときの添付
  `CallStack-<version>-win-x64.zip.sha256`、更新するときの ZIP だけ。次を崩さないこと:
  - タグは `vMAJOR.MINOR.PATCH`（版の比較に使う。`-beta` などは付けない）。`package.json` の版と同じにする
  - 添付は `CallStack-<version>-win-x64.zip`・同名に `.sha256` を足したもの・`latest.json` の3つ
    （`npm run dist:win` が作る）。名前を変えるなら `src/main/update/source.ts` の `assetFileName` も直す。
    v2.13.0 以前の版は、名前が `-win-x64.zip` で終わる添付と、その `digest` を使うので、この形の ZIP は1つだけにする
  - ZIP の直下に `callstack-files.json`（`scripts/write-file-list.mjs` が作る）。版はタグと同じ
  - 下書き・プレリリースは利用者に届かない。Actions は下書きで作るので、変更点を書き入れたら必ず公開する（プレリリースにはしない）
  - 適用する役との約束（起動引数・合図・一覧の形）は後の版で変えない（`src/main/update/protocol.ts` の冒頭）。
    旧版からの `--callstack-apply-update=` も受け続ける
