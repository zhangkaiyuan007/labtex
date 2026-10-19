// Uploading into a paper (ARCH §4.4 #59): one multipart request per file, into folder `dir`. A name that
// already exists comes back as 409; those files are returned as conflicts for the caller to ask about, and
// uploaded again with overwrite=1 when the user says so.

import { HttpError, type FileEntry } from '@labtex/shared';
import { api } from '../../../app/api.ts';

export interface UploadResult {
  added: FileEntry[];
  /** Files whose name exists (and that were not uploaded). */
  conflicts: File[];
  failed: Array<{ name: string; error: unknown }>;
}

export async function uploadFiles(projectId: number, dir: string, files: readonly File[], opts: { overwrite?: boolean } = {}): Promise<UploadResult> {
  const out: UploadResult = { added: [], conflicts: [], failed: [] };
  // One at a time: the server checks quotas per request, and a weak uplink is not helped by parallel uploads.
  for (const file of files) {
    const fd = new FormData();
    fd.set('file', file, file.name);
    fd.set('dir', dir);
    if (opts.overwrite) fd.set('overwrite', '1');
    try {
      const res = await api('POST /api/projects/:projectId/upload', { projectId }, fd);
      out.added.push(res.file);
    } catch (e) {
      if (e instanceof HttpError && e.code === 'conflict' && !opts.overwrite && (e.details as { fileId?: unknown } | null)?.fileId !== undefined) {
        out.conflicts.push(file);
      } else {
        out.failed.push({ name: file.name, error: e });
      }
    }
  }
  return out;
}
