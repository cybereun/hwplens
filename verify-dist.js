const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');

async function verifyDistArtifacts({
  distDir = path.join(__dirname, 'dist'),
  version,
  env = process.env
} = {}) {
  if (!version) throw new Error('검증할 앱 버전이 필요합니다.');
  const installerName = `HwpLens-Setup-${version}.exe`;
  const blockmapName = `${installerName}.blockmap`;
  const latestName = 'latest.yml';
  const installerPath = path.join(distDir, installerName);
  const blockmapPath = path.join(distDir, blockmapName);
  const latestPath = path.join(distDir, latestName);

  for (const filePath of [installerPath, blockmapPath, latestPath]) {
    const stat = await fsp.stat(filePath).catch(() => null);
    if (!stat?.isFile() || stat.size === 0) {
      throw new Error(`배포 산출물이 없거나 비어 있습니다: ${filePath}`);
    }
  }

  const latest = await fsp.readFile(latestPath, 'utf8');
  if (!new RegExp(`(^|\\n)version:\\s*${version.replace(/[.*+?^${}()|[\\]\\\\]/g, '\\$&')}(\\s|$)`).test(latest)) {
    throw new Error(`latest.yml 버전이 ${version}과 일치하지 않습니다.`);
  }
  if (!latest.includes(installerName)) {
    throw new Error(`latest.yml에 ${installerName}이 지정되어 있지 않습니다.`);
  }

  const signingConfigured = Boolean(env.CSC_LINK || env.CSC_KEY_BASE64);
  return {
    version,
    installerPath,
    blockmapPath,
    latestPath,
    signingConfigured,
    signed: signingConfigured
  };
}

if (require.main === module) {
  const packageJson = require('./package.json');
  verifyDistArtifacts({ version: packageJson.version })
    .then((result) => {
      console.log(`배포 산출물 검증 완료: v${result.version}`);
      console.log(`설치 파일: ${result.installerPath}`);
      if (result.signingConfigured) {
        console.log('코드 서명 설정: 인증서 환경 변수가 설정되어 있습니다.');
      } else {
        console.warn('코드 서명 설정: 미설정(CSC_LINK 또는 CSC_KEY_BASE64 필요)');
      }
    })
    .catch((error) => {
      console.error(`배포 산출물 검증 실패: ${error.message}`);
      process.exitCode = 1;
    });
}

module.exports = { verifyDistArtifacts };
