このフォルダには、Haas-ja v1.5 モデルで文字起こしをするためのプログラム
haas-gguf が入ります（Windows では haas-gguf.exe）。

  取得元     : https://github.com/third-intelligence/Haas-ASR の ondevice/gguf
  コミット   : e8764a8b01a3db66b1260eb43b424c3a3536828a
  ライセンス : Apache-2.0（LICENSE-Haas-ASR.txt）
  静的リンク : ggml v1.2.0（MIT、LICENSE-ggml.txt）

実行には AVX2 に対応した CPU が必要です。
このフォルダの中身は、アプリを更新すると新しい版のものに置き換わります。

ソースからビルドする場合は scripts/build-haas.ps1 を実行してください。
モデルはアプリの設定画面「文字起こし」からダウンロードします。
