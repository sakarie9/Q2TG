export class MediaTimeoutError extends Error {}

export async function withMediaTimeout<T>(reason: string, run: (
  refresh: () => void, expired: () => boolean,
) => Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  let expired = false;
  try {
    return await new Promise<T>((resolve, reject) => {
      timer = setTimeout(() => {
        expired = true;
        reject(new MediaTimeoutError(reason));
      }, 120000);
      run(() => { if (!expired) timer.refresh(); }, () => expired).then(resolve, reject);
    });
  }
  finally {
    clearTimeout(timer);
  }
}
