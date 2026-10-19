// NewProjectDialog (DESIGN §2.11; ARCH §4.4 #49, #50): name, channel (required: only channels I can post in),
// one of three templates — or a .zip dropped on (or picked in) the drop zone, which greys the templates
// out and names the paper after the archive. On success the user lands in the new paper.

import { HttpError, type ProjectTemplate } from '@labtex/shared';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { FileArchive, X } from 'lucide-react';
import { useId, useMemo, useRef, useState, type DragEvent } from 'react';
import { api } from '../../../app/api.ts';
import type { NewProjectDialogProps } from '../../../app/contracts.ts';
import { links, navigate } from '../../../app/links.ts';
import { useSession } from '../../../app/stores/session.ts';
import { T } from '../../../app/testids.ts';
import { Button, Dialog, IconButton, Input } from '../../../app/ui/index.ts';
import { channelsQuery, postableChannels, putProject } from '../data.ts';
import { formatBytes, nameFromZip } from '../format.ts';
import { errorText } from '../hooks.ts';
import { Field, Select } from './fields.tsx';

export const TEMPLATE_CARDS: ReadonlyArray<{ value: ProjectTemplate; title: string; desc: string; engine: string }> = [
  { value: 'blank', title: '空白', desc: '只有 main.tex', engine: '默认引擎' },
  { value: 'article', title: '英文文章', desc: 'article', engine: '默认引擎' },
  { value: 'article-zh', title: '中文文章', desc: 'article + ctex', engine: 'xelatex' },
];

export function NewProjectDialog({ defaultChannelId, onClose }: NewProjectDialogProps) {
  const qc = useQueryClient();
  const me = useSession(s => s.me);
  const limits = useSession(s => s.publicSettings?.limits);
  const channels = useQuery(channelsQuery());
  const options = useMemo(() => postableChannels(channels.data ?? [], me?.siteRole), [channels.data, me?.siteRole]);
  const ids = useId();
  const [name, setName] = useState('');
  const [channelId, setChannelId] = useState<number | null>(defaultChannelId);
  const [template, setTemplate] = useState<ProjectTemplate>('article');
  const [zip, setZip] = useState<File | null>(null);
  const [over, setOver] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ text: string; limit: boolean } | null>(null);
  const [zipError, setZipError] = useState<string | null>(null);
  const picker = useRef<HTMLInputElement | null>(null);

  const channel = channelId ?? options[0]?.id ?? null;
  const isGuest = me?.siteRole === 'guest';
  const trimmed = name.trim();
  const canSubmit = !isGuest && trimmed !== '' && channel !== null && !busy && !(error?.limit ?? false);

  const chooseZip = (f: File | null) => {
    setZipError(null);
    if (f && !/\.zip$/i.test(f.name)) {
      setZipError('只能导入 .zip 压缩包');
      return;
    }
    setZip(f);
    if (f && trimmed === '') setName(nameFromZip(f.name));
  };

  const submit = async () => {
    if (!canSubmit || channel === null) return;
    setBusy(true);
    setError(null);
    setZipError(null);
    try {
      let project;
      if (zip) {
        const fd = new FormData();
        fd.set('file', zip, zip.name);
        fd.set('name', trimmed);
        fd.set('channelId', String(channel));
        project = (await api('POST /api/projects/import', {}, fd)).project;
      } else {
        project = (await api('POST /api/projects', {}, { name: trimmed, channelId: channel, template })).project;
      }
      putProject(qc, project);
      onClose();
      navigate(links.project(project.id));
    } catch (e) {
      const text = errorText(e, '没有创建成功，请重试');
      if (e instanceof HttpError && e.code === 'limit_reached') setError({ text, limit: true });
      else if (zip && e instanceof HttpError && (e.code === 'invalid' || e.code === 'too_large')) setZipError(text);
      else setError({ text, limit: false });
    } finally {
      setBusy(false);
    }
  };

  const onDrop = (e: DragEvent) => {
    e.preventDefault();
    setOver(false);
    chooseZip(e.dataTransfer.files[0] ?? null);
  };

  return (
    <Dialog
      open
      onClose={onClose}
      title="新建论文"
      size="md"
      data-testid="new-project-dialog"
      footer={
        <>
          {error && <span className="lt-pfield-error" role="alert">{error.text}</span>}
          <Button onClick={onClose}>取消</Button>
          <Button variant="primary" loading={busy} disabled={!canSubmit} onClick={() => void submit()}>
            创建
          </Button>
        </>
      }
    >
      {isGuest ? (
        <p className="lt-pnote">访客不能新建论文。</p>
      ) : (
        <form
          onSubmit={e => {
            e.preventDefault();
            void submit();
          }}
        >
          <Field label="名称" htmlFor={`${ids}-name`}>
            <Input id={`${ids}-name`} value={name} maxLength={200} onChange={e => setName(e.currentTarget.value)} data-testid={T.projectName} autoFocus />
          </Field>
          <Field label="所属频道" htmlFor={`${ids}-channel`} hint={options.length === 0 && channels.isSuccess ? '你还没有可以发言的频道，先加入或新建一个频道' : undefined}>
            <Select id={`${ids}-channel`} value={channel ?? ''} onChange={e => setChannelId(Number(e.currentTarget.value))} disabled={options.length === 0}>
              {options.map(c => (
                <option key={c.id} value={c.id}># {c.name}</option>
              ))}
            </Select>
          </Field>
          <fieldset className="lt-templates" disabled={zip !== null} aria-label="模板">
            {TEMPLATE_CARDS.map(t => (
              <label key={t.value} className="lt-template">
                <input type="radio" name={`${ids}-template`} value={t.value} checked={template === t.value} onChange={() => setTemplate(t.value)} />
                <span className="lt-template-title">{t.title}</span>
                <span className="lt-template-desc">{t.desc}</span>
                <span className="lt-template-desc">{t.engine}</span>
              </label>
            ))}
          </fieldset>
          {zip ? (
            <div className="lt-dropzone" data-file="">
              <FileArchive size={20} aria-hidden />
              <span className="lt-dropzone-file">{zip.name}</span>
              <span>{formatBytes(zip.size)}</span>
              <IconButton size="xs" label="不导入这个压缩包" icon={<X size={16} />} onClick={() => chooseZip(null)} />
            </div>
          ) : (
            <div
              className="lt-dropzone"
              role="button"
              tabIndex={0}
              data-over={over || undefined}
              onClick={() => picker.current?.click()}
              onKeyDown={e => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  picker.current?.click();
                }
              }}
              onDragOver={e => {
                e.preventDefault();
                setOver(true);
              }}
              onDragLeave={() => setOver(false)}
              onDrop={onDrop}
            >
              或者把 .zip 拖到这里导入（≤ {limits?.maxUploadMb ?? 100} MB，≤ {limits?.maxImportFiles ?? 2000} 个文件）
            </div>
          )}
          {zipError && <p className="lt-pfield-error" role="alert">{zipError}</p>}
          <input
            ref={picker}
            type="file"
            accept=".zip,application/zip"
            hidden
            data-testid="import-zip-input"
            onChange={e => {
              chooseZip(e.currentTarget.files?.[0] ?? null);
              e.currentTarget.value = '';
            }}
          />
        </form>
      )}
    </Dialog>
  );
}
