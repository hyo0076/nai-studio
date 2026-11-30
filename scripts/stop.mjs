import { configuration, probe, report, wait } from './launcher-common.mjs';

async function main() {
  if (process.argv.slice(2).includes('--help')) {
    console.log('Nyoru Studio 종료: node scripts/stop.mjs\n실행 중인 Nyoru Studio의 종료 API만 사용합니다. 다른 프로세스는 종료하지 않습니다.');
    return;
  }
  if (process.argv.length > 2) throw new Error('지원하지 않는 옵션입니다. --help로 사용법을 확인해 주세요.');
  const { url, port } = configuration();
  const health = await probe(url);
  if (health === 'offline') { console.log('Nyoru Studio가 이미 종료되어 있습니다.'); return; }
  if (health !== 'studio') throw new Error(`${port} 포트의 프로그램을 Nyoru Studio로 확인하지 못해 종료 요청을 보내지 않았습니다.`);
  const sessionResponse = await fetch(`${url}/api/session`, { signal: AbortSignal.timeout(5000), redirect: 'error' });
  if (!sessionResponse.ok) throw new Error('Nyoru Studio 종료용 세션을 확인하지 못했습니다.');
  const session = await sessionResponse.json();
  if (typeof session.csrfToken !== 'string' || !/^[0-9a-f]{64}$/i.test(session.csrfToken)) throw new Error('Nyoru Studio 세션 응답이 올바르지 않습니다.');
  const response = await fetch(`${url}/api/shutdown`, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10_000),
    headers: { 'Content-Type': 'application/json', 'x-studio-csrf': session.csrfToken }, body: '{}',
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error('종료 요청을 처리하지 못했습니다. 이전 빌드라면 업데이트 후 서버를 다시 실행해 주세요.');
  }
  await response.body?.cancel();
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const state = await probe(url);
    if (state === 'offline' || state === 'other') { console.log('Nyoru Studio를 종료했습니다.'); return; }
    await wait(250);
  }
  throw new Error('종료 요청은 전달했지만 아직 응답이 있습니다. 작업 상태와 data/logs/server.log를 확인해 주세요.');
}

await main().catch(report);
