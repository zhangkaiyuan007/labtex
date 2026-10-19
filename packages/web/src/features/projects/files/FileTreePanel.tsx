// FileTreePanel (DESIGN §2.4 rail 面板, §4.5; ARCH §4.4 #58–61): the paper's files, who is in which file,
// and the tree operations — new file / folder (inline name field), upload (button, or files dropped from
// the desktop), rename (inline), move (drag a row onto a folder or onto the empty area for the top level),
// delete (confirmation). Header 36, rows 28 indented 16 per level; the selected row is the editor's current
// file; a file the latest build found errors in carries their count ("②", data.ts useFileErrors). Without
// file.write the tree is read-only (no actions, no dragging).

import { BINARY, can, checkPath, type FileEntry, type ProjectDetail } from '@labtex/shared';
import { useQueryClient } from '@tanstack/react-query';
import { ChevronDown, ChevronRight, File, FileImage, FilePlus, FileText, Folder, FolderOpen, FolderPlus, MoreHorizontal, Upload } from 'lucide-react';
import { useContext, useEffect, useMemo, useRef, useState, type DragEvent, type KeyboardEvent, type MouseEvent } from 'react';
import { api } from '../../../app/api.ts';
import { CollabSessionContext, EditorBusContext } from '../../../app/contexts.ts';
import type { ProjectPanelProps } from '../../../app/contracts.ts';
import { T } from '../../../app/testids.ts';
import { Badge, Button, Dialog, IconButton, Menu, PresenceBadge, toast, type MenuEntry } from '../../../app/ui/index.ts';
import { patchFiles, useFileErrors, useProject } from '../data.ts';
import { errorText, useCurrentFileId, usePeopleByFile } from '../hooks.ts';
import { useWorkspace } from '../store.ts';
import { buildTree, errorsOf, moveTarget, peopleOf, targetDir, visibleRows, type TreeNode } from './tree.ts';
import { uploadFiles } from './upload.ts';
import './FileTree.css';

const INDENT_PX = 16;
const collapsedKey = (projectId: number) => `lt.ws.${projectId}.collapsed`;

function readCollapsed(projectId: number): Set<string> {
  try {
    const v: unknown = JSON.parse(localStorage.getItem(collapsedKey(projectId)) ?? '[]');
    return new Set(Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
  } catch {
    return new Set();
  }
}

function iconFor(node: TreeNode, open: boolean) {
  if (node.kind === 'folder') return open ? <FolderOpen size={16} aria-hidden /> : <Folder size={16} aria-hidden />;
  if (node.kind === 'binary') return /\.(png|jpe?g|gif|webp|svg|eps|pdf)$/i.test(node.name) ? <FileImage size={16} aria-hidden /> : <File size={16} aria-hidden />;
  return <FileText size={16} aria-hidden />;
}

type Editing =
  | { mode: 'create'; kind: 'text' | 'folder'; dir: string }
  | { mode: 'rename'; node: TreeNode };

/** The DataTransfer type of an internal row drag (the file id). */
const DRAG_TYPE = 'application/x-labtex-file';

export function FileTreePanel({ projectId }: ProjectPanelProps) {
  const qc = useQueryClient();
  const project = useProject(projectId);
  const session = useContext(CollabSessionContext);
  const bus = useContext(EditorBusContext);
  const currentFileId = useCurrentFileId(bus);
  const people = usePeopleByFile(session);
  const fileErrors = useFileErrors(projectId);
  const command = useWorkspace(s => s.command);
  const [collapsed, setCollapsed] = useState(() => readCollapsed(projectId));
  const [selected, setSelected] = useState<string | null>(null);
  const [editing, setEditing] = useState<Editing | null>(null);
  const [menu, setMenu] = useState<{ node: TreeNode; x: number; y: number } | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<TreeNode | null>(null);
  const [dropDir, setDropDir] = useState<string | null>(null);
  const [conflicts, setConflicts] = useState<{ dir: string; files: globalThis.File[] } | null>(null);
  const fileInput = useRef<HTMLInputElement | null>(null);
  const uploadDir = useRef('');
  const treeRef = useRef<HTMLDivElement | null>(null);

  const detail: ProjectDetail | undefined = project.data;
  const files = detail?.files ?? [];
  const tree = useMemo(() => buildTree(files), [files]);
  const rows = useMemo(() => visibleRows(tree, collapsed), [tree, collapsed]);
  const canWrite = detail ? can(detail.myRole, 'file.write', { archived: detail.archived }) : false;
  const mainFileId = detail?.settings.mainFileId ?? null;
  const following = session?.presence.awareness.getLocalState()?.following ?? null;

  // The editor's file is the selected row (and its folders open).
  const currentPath = files.find(f => f.id === currentFileId)?.path ?? null;
  useEffect(() => {
    if (currentPath === null) return;
    setSelected(currentPath);
    setCollapsed(c => {
      const parents = currentPath.split('/').slice(0, -1).map((_, i, a) => a.slice(0, i + 1).join('/'));
      if (!parents.some(p => c.has(p))) return c;
      const next = new Set(c);
      for (const p of parents) next.delete(p);
      return next;
    });
  }, [currentPath]);

  useEffect(() => {
    try {
      localStorage.setItem(collapsedKey(projectId), JSON.stringify([...collapsed]));
    } catch {
      // not remembered
    }
  }, [collapsed, projectId]);

  const selectedNode = rows.find(r => r.node.path === selected)?.node ?? null;

  // Commands from the menubar (文件 → 新建文件 / 新建文件夹 / 上传).
  const lastSeq = useRef(command?.seq ?? 0);
  useEffect(() => {
    if (!command || command.seq === lastSeq.current) return;
    lastSeq.current = command.seq;
    if (!canWrite) return;
    if (command.name === 'new-file') setEditing({ mode: 'create', kind: 'text', dir: targetDir(selectedNode) });
    else if (command.name === 'new-folder') setEditing({ mode: 'create', kind: 'folder', dir: targetDir(selectedNode) });
    else if (command.name === 'upload') pickUpload(targetDir(selectedNode));
  });

  // ------------------------------------------------------------------------------------- actions

  const open = (node: TreeNode) => {
    setSelected(node.path);
    if (node.kind === 'folder') {
      toggle(node.path);
      return;
    }
    if (node.kind === 'binary') {
      window.open(BINARY.fileRaw(node.id), '_blank', 'noopener');
      return;
    }
    if (bus) bus.openFile(node.id);
    else useWorkspace.getState().setPendingOpen(node.id);
  };

  const toggle = (path: string) => setCollapsed(c => {
    const next = new Set(c);
    if (next.has(path)) next.delete(path);
    else next.add(path);
    return next;
  });

  const applyEntries = (entries: readonly FileEntry[]) => patchFiles(qc, projectId, entries.map(file => ({ op: 'update' as const, file })));

  const submitEdit = async (name: string): Promise<boolean> => {
    if (!editing) return true;
    const trimmed = name.trim();
    if (trimmed === '') {
      setEditing(null);
      return true;
    }
    if (trimmed.includes('/')) {
      toast({ kind: 'error', message: '名字里不能有 /' });
      return false;
    }
    const dir = editing.mode === 'create' ? editing.dir : targetDir({ kind: 'text', path: editing.node.path });
    const path = dir === '' ? trimmed : `${dir}/${trimmed}`;
    const checked = checkPath(path);
    if (!checked.ok) {
      toast({ kind: 'error', message: checked.message });
      return false;
    }
    try {
      if (editing.mode === 'create') {
        const { file } = await api('POST /api/projects/:projectId/files', { projectId }, { path: checked.path, kind: editing.kind });
        applyEntries([file]);
        setSelected(file.path);
        if (file.kind === 'text') open({ ...file, name: trimmed, children: [] } as TreeNode);
      } else if (checked.path !== editing.node.path) {
        const { files: moved } = await api('PATCH /api/files/:fileId', { fileId: editing.node.id }, { path: checked.path });
        applyEntries(moved);
        setSelected(checked.path);
      }
      setEditing(null);
      return true;
    } catch (e) {
      toast({ kind: 'error', message: errorText(e) });
      return false;
    }
  };

  const move = async (node: TreeNode, dir: string) => {
    const dest = moveTarget(node, dir);
    if (dest === null || node.id < 0) return;
    try {
      const { files: moved } = await api('PATCH /api/files/:fileId', { fileId: node.id }, { path: dest });
      applyEntries(moved);
    } catch (e) {
      toast({ kind: 'error', message: errorText(e) });
    }
  };

  const remove = async (node: TreeNode) => {
    try {
      const { deletedIds } = await api('DELETE /api/files/:fileId', { fileId: node.id });
      patchFiles(qc, projectId, deletedIds.map(fileId => ({ op: 'remove' as const, fileId })));
      toast({ kind: 'success', message: `已删除 ${node.name}` });
    } catch (e) {
      toast({ kind: 'error', message: errorText(e) });
    }
  };

  const pickUpload = (dir: string) => {
    uploadDir.current = dir;
    fileInput.current?.click();
  };

  const upload = async (list: readonly globalThis.File[], dir: string, overwrite = false) => {
    if (list.length === 0) return;
    const r = await uploadFiles(projectId, dir, list, { overwrite });
    for (const f of r.failed) toast({ kind: 'error', message: `${f.name}：${errorText(f.error)}` });
    if (r.added.length > 0) {
      applyEntries(r.added);
      toast({ kind: 'success', message: r.added.length === 1 ? `已上传 ${r.added[0]!.path}` : `已上传 ${r.added.length} 个文件` });
    }
    if (r.conflicts.length > 0) setConflicts({ dir, files: r.conflicts });
  };

  // ------------------------------------------------------------------------------- drag and drop

  const onDragStart = (e: DragEvent, node: TreeNode) => {
    if (!canWrite || node.id < 0) return;
    e.dataTransfer.setData(DRAG_TYPE, String(node.id));
    e.dataTransfer.effectAllowed = 'move';
  };
  const dirForDrop = (node: TreeNode | null) => (node === null ? '' : targetDir(node));
  const onDragOver = (e: DragEvent, node: TreeNode | null) => {
    if (!canWrite) return;
    const types = Array.from(e.dataTransfer.types);
    if (!types.includes(DRAG_TYPE) && !types.includes('Files')) return;
    e.preventDefault();
    e.stopPropagation();
    e.dataTransfer.dropEffect = types.includes(DRAG_TYPE) ? 'move' : 'copy';
    setDropDir(dirForDrop(node));
  };
  const onDrop = (e: DragEvent, node: TreeNode | null) => {
    if (!canWrite) return;
    e.preventDefault();
    e.stopPropagation();
    setDropDir(null);
    const dir = dirForDrop(node);
    const id = Number(e.dataTransfer.getData(DRAG_TYPE));
    if (id > 0) {
      const source = rows.find(r => r.node.id === id)?.node;
      if (source) void move(source, dir);
      return;
    }
    if (e.dataTransfer.files.length > 0) void upload(Array.from(e.dataTransfer.files), dir);
  };

  // ------------------------------------------------------------------------------------ keyboard

  const focusRow = (i: number) => {
    const el = treeRef.current?.querySelectorAll<HTMLElement>('[role="treeitem"]')[i];
    el?.focus();
  };
  const onRowKey = (e: KeyboardEvent, i: number, node: TreeNode) => {
    if (editing) return;
    const isOpen = node.kind === 'folder' && !collapsed.has(node.path);
    switch (e.key) {
      case 'ArrowDown': e.preventDefault(); focusRow(Math.min(rows.length - 1, i + 1)); break;
      case 'ArrowUp': e.preventDefault(); focusRow(Math.max(0, i - 1)); break;
      case 'Home': e.preventDefault(); focusRow(0); break;
      case 'End': e.preventDefault(); focusRow(rows.length - 1); break;
      case 'ArrowRight': if (node.kind === 'folder' && !isOpen) { e.preventDefault(); toggle(node.path); } break;
      case 'ArrowLeft': if (isOpen) { e.preventDefault(); toggle(node.path); } break;
      case 'Enter': e.preventDefault(); open(node); break;
      case 'F2': if (canWrite && node.id > 0) { e.preventDefault(); setEditing({ mode: 'rename', node }); } break;
      case 'Delete': if (canWrite && node.id > 0) { e.preventDefault(); setConfirmDelete(node); } break;
      default:
    }
  };

  // --------------------------------------------------------------------------------------- menus

  const menuItems = (node: TreeNode): MenuEntry[] => {
    const isMain = node.id === mainFileId;
    const holdsMain = node.kind === 'folder' && files.some(f => f.id === mainFileId && f.path.startsWith(`${node.path}/`));
    const items: MenuEntry[] = [];
    if (node.kind !== 'folder') items.push({ id: 'open', label: node.kind === 'binary' ? '在新标签页打开' : '打开', onSelect: () => open(node) });
    if (node.kind !== 'folder') items.push({ id: 'download', label: '下载', onSelect: () => window.open(BINARY.fileRaw(node.id), '_blank', 'noopener') });
    if (canWrite && node.id > 0) {
      if (node.kind === 'folder') {
        items.push(
          { type: 'separator' },
          { id: 'new-file', label: '在这里新建文件', onSelect: () => setEditing({ mode: 'create', kind: 'text', dir: node.path }) },
          { id: 'new-folder', label: '在这里新建文件夹', onSelect: () => setEditing({ mode: 'create', kind: 'folder', dir: node.path }) },
          { id: 'upload', label: '上传到这里', onSelect: () => pickUpload(node.path) },
        );
      }
      items.push(
        { type: 'separator' },
        { id: 'rename', label: '重命名', shortcut: 'F2', onSelect: () => setEditing({ mode: 'rename', node }) },
        { id: 'delete', label: '删除', danger: true, disabled: isMain || holdsMain, onSelect: () => setConfirmDelete(node) },
      );
    }
    return items;
  };

  const onContextMenu = (e: MouseEvent, node: TreeNode) => {
    e.preventDefault();
    setSelected(node.path);
    setMenu({ node, x: e.clientX, y: e.clientY });
  };

  // -------------------------------------------------------------------------------------- render

  const editRow = (depth: number, kind: 'text' | 'folder', initial: string, label: string) => (
    <div className="lt-ftree-row" data-editing="" style={{ paddingInlineStart: 8 + depth * INDENT_PX }}>
      <span className="lt-ftree-chevron" />
      <span className="lt-ftree-icon">{kind === 'folder' ? <Folder size={16} aria-hidden /> : <FileText size={16} aria-hidden />}</span>
      <NameField initial={initial} label={label} onSubmit={submitEdit} onCancel={() => setEditing(null)} />
    </div>
  );

  const createRowFor = (dir: string, depth: number) =>
    editing?.mode === 'create' && editing.dir === dir
      ? editRow(depth, editing.kind, '', editing.kind === 'folder' ? '新文件夹的名字' : '新文件的名字（例如 intro.tex）')
      : null;

  return (
    <section className="lt-ftree" aria-label="文件">
      <header className="lt-ftree-head">
        <h2 className="lt-ftree-title">文件</h2>
        {canWrite && (
          <div className="lt-ftree-actions">
            <IconButton size="xs" label="新建文件" icon={<FilePlus size={16} />} onClick={() => setEditing({ mode: 'create', kind: 'text', dir: targetDir(selectedNode) })} />
            <IconButton size="xs" label="新建文件夹" icon={<FolderPlus size={16} />} onClick={() => setEditing({ mode: 'create', kind: 'folder', dir: targetDir(selectedNode) })} />
            <IconButton size="xs" label="上传" icon={<Upload size={16} />} onClick={() => pickUpload(targetDir(selectedNode))} />
          </div>
        )}
      </header>
      <div
        ref={treeRef}
        className="lt-ftree-body"
        role="tree"
        aria-label="论文文件"
        data-drop={dropDir === '' ? '' : undefined}
        onDragOver={e => onDragOver(e, null)}
        onDragLeave={e => {
          if (e.currentTarget === e.target) setDropDir(null);
        }}
        onDrop={e => onDrop(e, null)}
      >
        {createRowFor('', 0)}
        {rows.map(({ node, depth }, i) => {
          if (editing?.mode === 'rename' && editing.node.path === node.path) {
            return <div key={node.path}>{editRow(depth, node.kind === 'folder' ? 'folder' : 'text', node.name, `重命名 ${node.name}`)}</div>;
          }
          const isFolder = node.kind === 'folder';
          const isOpen = isFolder && !collapsed.has(node.path);
          const rowPeople = peopleOf(node, isFolder && !isOpen, people);
          const rowErrors = errorsOf(node, isFolder && !isOpen, fileErrors);
          const isSelected = node.path === selected;
          return (
            <div key={node.path}>
              <div
                className="lt-ftree-row"
                role="treeitem"
                aria-level={depth + 1}
                aria-selected={isSelected}
                aria-expanded={isFolder ? isOpen : undefined}
                tabIndex={isSelected || (selected === null && i === 0) ? 0 : -1}
                data-testid={T.fileItem(node.path)}
                data-selected={isSelected || undefined}
                data-current={node.id === currentFileId || undefined}
                data-drop={isFolder && dropDir === node.path ? '' : undefined}
                draggable={canWrite && node.id > 0}
                style={{ paddingInlineStart: 8 + depth * INDENT_PX }}
                onClick={() => open(node)}
                onDoubleClick={() => canWrite && node.id > 0 && !isFolder && setEditing({ mode: 'rename', node })}
                onKeyDown={e => onRowKey(e, i, node)}
                onContextMenu={e => onContextMenu(e, node)}
                onDragStart={e => onDragStart(e, node)}
                onDragOver={e => onDragOver(e, isFolder ? node : null)}
                onDrop={e => onDrop(e, isFolder ? node : null)}
              >
                {Array.from({ length: depth }, (_, d) => (
                  <span key={d} className="lt-ftree-guide" style={{ insetInlineStart: 8 + d * INDENT_PX + 7 }} aria-hidden />
                ))}
                <span className="lt-ftree-chevron" aria-hidden>
                  {isFolder ? (isOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />) : null}
                </span>
                <span className="lt-ftree-icon">{iconFor(node, isOpen)}</span>
                <span className="lt-ftree-name" title={node.path}>{node.name}</span>
                <Badge className="lt-ftree-errors" variant="error" count={rowErrors} label={`上次编译有 ${rowErrors} 个错误`} />
                <PresenceBadge
                  className="lt-ftree-presence"
                  people={rowPeople}
                  followingId={following}
                  isMain={node.id === mainFileId}
                  avatarTestId={uid => T.fileAvatar(node.path, uid)}
                  onFollow={uid => session?.presence.setLocal({ following: uid, followPaused: false })}
                />
                <button
                  type="button"
                  className="lt-ftree-more"
                  aria-label={`${node.name} 的操作`}
                  tabIndex={-1}
                  onClick={e => {
                    e.stopPropagation();
                    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
                    setSelected(node.path);
                    setMenu({ node, x: r.left, y: r.bottom });
                  }}
                >
                  <MoreHorizontal size={14} aria-hidden />
                </button>
              </div>
              {isFolder && isOpen ? createRowFor(node.path, depth + 1) : null}
            </div>
          );
        })}
        {project.isSuccess && files.length === 0 && !editing && <p className="lt-ftree-empty">还没有文件</p>}
      </div>
      <input
        ref={fileInput}
        type="file"
        multiple
        hidden
        data-testid="file-upload-input"
        onChange={e => {
          const list = Array.from(e.currentTarget.files ?? []);
          e.currentTarget.value = '';
          void upload(list, uploadDir.current);
        }}
      />
      {menu && (
        <Menu
          open
          onOpenChange={o => !o && setMenu(null)}
          anchor={{ getBoundingClientRect: () => new DOMRect(menu.x, menu.y, 0, 0) }}
          items={menuItems(menu.node)}
          label={`${menu.node.name} 的操作`}
        />
      )}
      <Dialog
        open={conflicts !== null}
        onClose={() => setConflicts(null)}
        size="sm"
        title="文件已存在"
        footer={
          <>
            <Button onClick={() => setConflicts(null)}>跳过</Button>
            <Button
              variant="primary"
              onClick={() => {
                const c = conflicts;
                setConflicts(null);
                if (c) void upload(c.files, c.dir, true);
              }}
            >
              替换
            </Button>
          </>
        }
      >
        <p className="lt-ftree-confirm">
          {conflicts && conflicts.files.length === 1
            ? `“${conflicts.files[0]!.name}”已经有了，要用上传的版本替换它吗？`
            : `${conflicts?.files.map(f => `“${f.name}”`).join('、') ?? ''} 已经有了，要用上传的版本替换它们吗？`}
        </p>
      </Dialog>
      <Dialog
        open={confirmDelete !== null}
        onClose={() => setConfirmDelete(null)}
        size="sm"
        title={confirmDelete?.kind === 'folder' ? '删除文件夹' : '删除文件'}
        footer={
          <>
            <Button onClick={() => setConfirmDelete(null)}>取消</Button>
            <Button
              variant="danger"
              onClick={() => {
                const node = confirmDelete;
                setConfirmDelete(null);
                if (node) void remove(node);
              }}
            >
              删除
            </Button>
          </>
        }
      >
        <p className="lt-ftree-confirm">
          {confirmDelete?.kind === 'folder'
            ? `删除“${confirmDelete.path}”和里面的全部文件？`
            : `删除“${confirmDelete?.path ?? ''}”？`}
          可以在历史里找回。
        </p>
      </Dialog>
    </section>
  );
}

/** The inline name field of create and rename: Enter saves, Escape (or an empty name) cancels. */
function NameField({ initial, label, onSubmit, onCancel }: {
  initial: string; label: string; onSubmit: (name: string) => Promise<boolean>; onCancel: () => void;
}) {
  const ref = useRef<HTMLInputElement | null>(null);
  const busy = useRef(false);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.focus();
    // Select the name without its extension, like a file manager.
    const dot = initial.lastIndexOf('.');
    el.setSelectionRange(0, dot > 0 ? dot : initial.length);
  }, [initial]);
  const submit = async () => {
    if (busy.current) return;
    busy.current = true;
    try {
      await onSubmit(ref.current?.value ?? '');
    } finally {
      busy.current = false;
    }
  };
  return (
    <input
      ref={ref}
      className="lt-ftree-input"
      defaultValue={initial}
      aria-label={label}
      spellCheck={false}
      onKeyDown={e => {
        if (e.key === 'Enter') {
          e.preventDefault();
          void submit();
        } else if (e.key === 'Escape') {
          e.preventDefault();
          onCancel();
        }
      }}
      onBlur={() => void submit()}
    />
  );
}
