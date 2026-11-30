import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export function configuration() {
  if (Number(process.versions.node.split('.')[0]) < 24) {
    throw new Error('Node.js 24 이상이 필요합니다. Node.js를 업데이트한 뒤 다시 실행해 주세요.');
  }
  const port = Number(process.env.NAI_STUDIO_PORT ?? 3210);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('NAI_STUDIO_PORT는 1~65535 사이의 포트 번호여야 합니다.');
  return {
    root, port, url: `http://127.0.0.1:${port}`,
    dataDir: path.resolve(root, process.env.NAI_STUDIO_DATA_DIR ?? 'data'),
  };
}

function connectionRefused(error) {
  return error?.code === 'ECONNREFUSED'
    || error?.cause?.code === 'ECONNREFUSED'
    || (Array.isArray(error?.cause?.errors) && error.cause.errors.length > 0
      && error.cause.errors.every(item => item.code === 'ECONNREFUSED'));
}

/** A listening port or generic HTTP 200 is not sufficient to identify our app. */
export async function probe(url) {
  try {
    const response = await fetch(`${url}/api/health`, { signal: AbortSignal.timeout(1500), redirect: 'error' });
    if (!response.ok) { await response.body?.cancel(); return 'other'; }
    const data = await response.json();
    return data?.ok === true && (data?.name === 'Nyoru Studio' || data?.name === 'NAI Studio') ? 'studio' : 'other';
  } catch (error) {
    // An occupied but unresponsive port must not cause a second server to be started.
    return connectionRefused(error) ? 'offline' : 'unknown';
  }
}

export const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
export function report(error) {
  console.error(`Nyoru Studio: ${error instanceof Error ? error.message : '작업을 완료하지 못했습니다.'}`);
  process.exitCode = 1;
}
