// Files attached in the composer before sending (ARCH §8.8 附件): each pasted or dropped screenshot is
// downscaled right away (images.ts) while the blob-URL thumbnail already shows; the "原图" toggle sends
// the originals instead. At most MAX_ATTACHMENTS_PER_MESSAGE files, each within limits.maxUploadMb.

import { MAX_ATTACHMENTS_PER_MESSAGE } from '@labtex/shared';
import { useCallback, useEffect, useRef, useState } from 'react';
import { isScalableImage, prepareImage, type ImageCodec } from '../data/images.ts';

export interface PendingFile {
  key: string;
  original: File;
  /** The downscaled copy once ready (or the original when downscaling did not pay off). */
  prepared: File | null;
  preparing: boolean;
  downscaled: boolean;
  /** blob: URL of the original image, for the thumbnail; null for other files. */
  previewUrl: string | null;
}

export interface PendingFilesApi {
  files: readonly PendingFile[];
  /** "原图": send the files as they were attached. */
  original: boolean;
  setOriginal(v: boolean): void;
  /** Adds files; returns the reasons of the ones refused (too many, too large). */
  add(list: readonly File[]): string[];
  remove(key: string): void;
  clear(): void;
  /** True while a downscale is running and the originals are not wanted. */
  busy: boolean;
  /** What to upload, in order. */
  forSend(): Array<{ blob: Blob; name: string }>;
  anyDownscaled: boolean;
}

let seq = 0;

export function usePendingFiles(opts: { maxBytes: number; codec?: ImageCodec }): PendingFilesApi {
  const [files, setFiles] = useState<PendingFile[]>([]);
  const [original, setOriginal] = useState(false);
  const live = useRef(files);
  live.current = files;

  // Thumbnails are object URLs: released with their file, and all of them when the composer goes away.
  useEffect(() => () => {
    for (const f of live.current) if (f.previewUrl) URL.revokeObjectURL(f.previewUrl);
  }, []);

  const add = useCallback((list: readonly File[]) => {
    const refused: string[] = [];
    const accepted: PendingFile[] = [];
    const room = MAX_ATTACHMENTS_PER_MESSAGE - live.current.length;
    for (const file of list) {
      if (accepted.length >= room) {
        refused.push(`一条消息最多带 ${MAX_ATTACHMENTS_PER_MESSAGE} 个附件`);
        break;
      }
      if (file.size > opts.maxBytes && !isScalableImage(file.type)) {
        refused.push(`${file.name} 超过 ${Math.round(opts.maxBytes / 1048576)} MB 的上限`);
        continue;
      }
      const scalable = isScalableImage(file.type);
      accepted.push({
        key: `att-${++seq}`,
        original: file,
        prepared: scalable ? null : file,
        preparing: scalable,
        downscaled: false,
        previewUrl: file.type.startsWith('image/') ? URL.createObjectURL(file) : null,
      });
    }
    if (accepted.length === 0) return refused;
    setFiles(prev => [...prev, ...accepted]);
    for (const p of accepted) {
      if (!p.preparing) continue;
      void prepareImage(p.original, { codec: opts.codec }).then(r => {
        setFiles(prev => prev.map(f => (f.key === p.key ? { ...f, prepared: r.file, preparing: false, downscaled: r.downscaled } : f)));
      });
    }
    return refused;
  }, [opts.maxBytes, opts.codec]);

  const remove = useCallback((key: string) => {
    setFiles(prev => {
      const gone = prev.find(f => f.key === key);
      if (gone?.previewUrl) URL.revokeObjectURL(gone.previewUrl);
      return prev.filter(f => f.key !== key);
    });
  }, []);

  const clear = useCallback(() => {
    setFiles(prev => {
      for (const f of prev) if (f.previewUrl) URL.revokeObjectURL(f.previewUrl);
      return [];
    });
    setOriginal(false);
  }, []);

  const forSend = useCallback(() => live.current.map(f => {
    // An original over the limit can still go once downscaled; with "原图" it is refused by the server.
    const blob = original ? f.original : (f.prepared ?? f.original);
    return { blob, name: blob instanceof File ? blob.name : f.original.name };
  }), [original]);

  return {
    files,
    original,
    setOriginal,
    add,
    remove,
    clear,
    busy: !original && files.some(f => f.preparing),
    forSend,
    anyDownscaled: files.some(f => f.downscaled),
  };
}
