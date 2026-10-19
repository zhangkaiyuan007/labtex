// POST /api/attachments with upload progress (ARCH §4.4 #44, §8.8 "乐观预览加上传进度"). fetch() cannot
// report request-body progress, so this one request uses XMLHttpRequest; errors are the same HttpError
// shapes api() throws (app/api.ts), including `unavailable` + details.network for a failed connection.

import { CSRF_HEADER, HttpError, isApiErrorBody, type Attachment } from '@labtex/shared';
import { codeForStatus } from '../../../app/api.ts';

export interface UploadOptions {
  /** 0..1 as the bytes leave the browser. */
  onProgress?: (fraction: number) => void;
  signal?: AbortSignal;
  /** Test seam: the XMLHttpRequest constructor. */
  xhr?: () => XMLHttpRequest;
}

export function uploadAttachment(file: Blob, name: string, opts: UploadOptions = {}): Promise<Attachment> {
  return new Promise((resolve, reject) => {
    const xhr = opts.xhr ? opts.xhr() : new XMLHttpRequest();
    xhr.open('POST', '/api/attachments');
    xhr.setRequestHeader(CSRF_HEADER, '1');
    xhr.setRequestHeader('Accept', 'application/json');
    xhr.responseType = 'text';
    xhr.withCredentials = true;
    xhr.upload.onprogress = e => {
      if (e.lengthComputable && e.total > 0) opts.onProgress?.(Math.min(1, e.loaded / e.total));
    };
    xhr.onload = () => {
      let payload: unknown;
      try {
        payload = JSON.parse(xhr.responseText);
      } catch {
        payload = undefined;
      }
      if (xhr.status >= 200 && xhr.status < 300 && typeof payload === 'object' && payload !== null && 'attachment' in payload) {
        opts.onProgress?.(1);
        resolve((payload as { attachment: Attachment }).attachment);
        return;
      }
      reject(isApiErrorBody(payload)
        ? new HttpError(payload.error.code, payload.error.message, payload.error.details)
        : new HttpError(codeForStatus(xhr.status), `上传失败（HTTP ${xhr.status}）`));
    };
    xhr.onerror = () => reject(new HttpError('unavailable', '无法连接到服务器，请检查网络', { network: true }));
    xhr.onabort = () => reject(new DOMException('上传已取消', 'AbortError'));
    opts.signal?.addEventListener('abort', () => xhr.abort(), { once: true });
    const form = new FormData();
    form.set('file', file, name);
    xhr.send(form);
  });
}
