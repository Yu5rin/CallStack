// ZIP の隣に、照合用の .sha256 と、社内配布で使う latest.json を書く。
//   node scripts/write-release-files.mjs <ZIP> <版>
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export async function writeReleaseFiles(zip, version) {
  const name = path.basename(zip);
  if (name !== `CallStack-${version}-win-x64.zip`) throw new Error(`ZIP の名前が版と合いません: ${name}`);
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(zip)) hash.update(chunk);
  const sha256 = hash.digest('hex');
  await writeFile(`${zip}.sha256`, `${sha256}  ${name}\n`, 'utf-8');
  await writeFile(
    path.join(path.dirname(zip), 'latest.json'),
    `${JSON.stringify({ version, file: name, sha256, notes: '' }, null, 2)}\n`,
    'utf-8',
  );
  return sha256;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [zip, version] = process.argv.slice(2);
  if (!zip || !version) {
    console.error('使い方: node scripts/write-release-files.mjs <ZIP> <版>');
    process.exit(1);
  }
  console.log(`SHA256: ${await writeReleaseFiles(zip, version)}`);
}
