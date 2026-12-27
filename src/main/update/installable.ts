import path from 'node:path';
import { IN_PROGRESS_MARKER_NAME, readFileList } from './fileList.ts';
import { errCode, errText, pathExists, type UpdateFs } from './updateFs.ts';

/** この環境で、自分で入れ替えられるか。 */
export interface InstallEnv {
  fs: UpdateFs;
  isPackaged: boolean;
  platform: string;
  /** Linux で実物を確かめるための抜け道（win32 以外の packaged だけ） */
  e2e: boolean;
  installDir: string;
  /** PORTABLE_EXECUTABLE_DIR */
  portableDir: string | null;
  appVersion: string;
  exeName: string;
}

/** 入れ替えられない理由。入れ替えられるなら null。 */
export async function cannotInstallReason(env: InstallEnv): Promise<string | null> {
  if (!env.isPackaged) return '開発中の実行では入れ替えません。';
  if (env.platform !== 'win32' && !env.e2e) return 'Windows 以外では自動で入れ替えられません。配布元から新しい版を入手してください。';
  const names = await env.fs.promises.readdir(env.installDir).catch(() => [] as string[]);
  if (names.some((n) => /^Uninstall .*\.exe$/i.test(n))) {
    return 'インストーラー版は自動で入れ替えられません。新しい版のインストーラーを実行してください。';
  }
  if (env.portableDir) return 'ポータブル版（単一の exe）は自動で入れ替えられません。新しい exe に置き換えてください。';
  try {
    const list = await readFileList(env.fs, env.installDir, env.exeName);
    if (list.version !== env.appVersion) {
      return `ファイルの一覧の版（${list.version}）が実行中の版（${env.appVersion}）と違います。配布元の ZIP を展開して、手で入れ直してください（data フォルダーは残します）。`;
    }
  } catch (err) {
    return `このフォルダーは自動で入れ替えられません。配布元の ZIP を展開して、手で入れ直してください（data フォルダーは残します）。${errCode(err) === 'ENOENT' ? '' : errText(err)}`;
  }
  const probe = path.join(env.installDir, `.write-test-${process.pid}`);
  try {
    await env.fs.promises.writeFile(probe, 'ok');
    await env.fs.promises.unlink(probe);
  } catch {
    return `${env.installDir} に書き込めないため、自動では入れ替えられません。書き込める場所へ CallStack のフォルダーを移してください。`;
  }
  if (await pathExists(env.fs, path.join(env.installDir, IN_PROGRESS_MARKER_NAME))) {
    return '前の更新が途中で止まった目印が残っています。CallStack を起動し直して、表示される案内に従ってください。';
  }
  return null;
}
