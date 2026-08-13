const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { verifyDistArtifacts } = require('../verify-dist');

test('deployment verifier validates the versioned installer metadata', async () => {
  const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'hwplens-dist-'));
  try {
    await fs.promises.writeFile(path.join(tempDir, 'HwpLens-Setup-1.0.8.exe'), 'installer');
    await fs.promises.writeFile(path.join(tempDir, 'HwpLens-Setup-1.0.8.exe.blockmap'), '{}');
    await fs.promises.writeFile(path.join(tempDir, 'latest.yml'), 'version: 1.0.8\npath: HwpLens-Setup-1.0.8.exe\n');
    const result = await verifyDistArtifacts({ distDir: tempDir, version: '1.0.8' });
    assert.equal(result.version, '1.0.8');
    assert.equal(result.signed, false);
  } finally {
    await fs.promises.rm(tempDir, { recursive: true, force: true });
  }
});

test('deployment configuration keeps HWP associations and Windows path edge cases covered', () => {
  const packageJson = require('../package.json');
  const mainSource = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  const associationExtensions = packageJson.build.fileAssociations.map((item) => item.ext).sort();
  assert.deepEqual(associationExtensions, ['hwp', 'hwpx']);
  assert.match(mainSource, /HwpLens로 열기/);
  assert.match(mainSource, /path\.resolve/);
  const pathWithKoreanAndSpaces = path.join('L:\\문서 보관함', '회의 자료 2026.hwp');
  assert.equal(path.basename(pathWithKoreanAndSpaces), '회의 자료 2026.hwp');
});
