このフォルダには、文字起こしで話者を分けるためのプログラム
nemo-speech が入ります（Windows では nemo-speech.exe）。

  取得元     : https://github.com/NVIDIA/NeMo-Speech.cpp
  コミット   : 0ebf18b708e45a699177cb90814f81217eb0e598
  ライセンス : Apache-2.0（LICENSE.txt、NOTICE.txt）
  利用       : ggml、SentencePiece、Protocol Buffers、Abseil など（静的リンク）
               （THIRD_PARTY_NOTICES.txt）
  変更点     : 認識・話者識別のライブラリを静的リンクにして、exe 1つにまとめています

実行には AVX2 に対応した CPU が必要です。
このフォルダの中身は、アプリを更新すると新しい版のものに置き換わります。

ソースからビルドする場合は scripts/build-diar.ps1 を実行してください。
モデル（Nemotron-3-Diarization、OpenMDW-1.1）はアプリに含まれていません。
アプリの設定画面「文字起こし」からダウンロードします。
