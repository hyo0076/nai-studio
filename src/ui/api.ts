let csrfPromise: Promise<string> | undefined;

async function csrf(): Promise<string> {
  if (!csrfPromise) csrfPromise = fetch('/api/session', { credentials: 'same-origin' })
    .then(async response => {
      if (!response.ok) throw new Error('스튜디오 연결을 확인한 뒤 다시 시도해 주세요.');
      const data = await response.json() as { csrfToken: string };
      return data.csrfToken;
    }).catch(error => { csrfPromise = undefined; throw error; });
  return csrfPromise;
}

export async function api<T = unknown>(path: string, method = 'GET', body?: unknown): Promise<T> {
  const headers: Record<string, string> = {};
  if (method !== 'GET') headers['x-studio-csrf'] = await csrf();
  if (body !== undefined && !(body instanceof FormData)) headers['Content-Type'] = 'application/json';
  const response = await fetch(path, {
    method, headers, credentials: 'same-origin',
    body: body === undefined ? undefined : body instanceof FormData ? body : JSON.stringify(body),
  });
  const data = await response.json().catch(() => null);
  if (!response.ok) throw new Error(data?.error || `요청을 완료하지 못했어요. (${response.status})`);
  return data as T;
}

export const errorMessage = (error: unknown) => error instanceof Error ? error.message : String(error);
export const bytes = (size: number) => size < 1024 * 1024 ? `${(size / 1024).toFixed(0)} KB` : `${(size / (1024 * 1024)).toFixed(1)} MB`;
export const dateTime = (date: string) => new Date(date).toLocaleString('ko-KR', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
