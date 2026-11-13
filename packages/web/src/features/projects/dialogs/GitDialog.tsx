// GitDialog (DESIGN §2.12.1; ARCH §7.6): this paper's git address and how to use it — clone with a personal
// access token as the password, pull to get the web's edits, push to put yours into the live paper. Read-only
// roles see the clone part only; the push rules are what the server enforces (§7.6).

import { can, gitCloneCommand } from '@labtex/shared';
import { Check, Copy } from 'lucide-react';
import { useState } from 'react';
import type { ProjectDialogProps } from '../../../app/contracts.ts';
import { links } from '../../../app/links.ts';
import { Button, Dialog, IconButton, toast } from '../../../app/ui/index.ts';
import { useProject } from '../data.ts';
import './dialogs.css';

/** A folder name for `git clone … <dir>` from the paper's name: letters, digits, CJK, - and _. */
export function cloneDirName(name: string, projectId: number): string {
  const s = name.normalize('NFC').trim().replace(/[^\p{L}\p{N}_-]+/gu, '-').replace(/^-+|-+$/g, '').slice(0, 40);
  return s === '' ? `paper-${projectId}` : s;
}

export function GitDialog({ projectId, onClose }: ProjectDialogProps) {
  const project = useProject(projectId);
  const p = project.data;
  const canPush = p ? can(p.myRole, 'file.write', { archived: p.archived }) : false;
  return (
    <Dialog open onClose={onClose} size="md" title="Git 克隆与推送" data-testid="git-dialog"
      footer={<Button variant="primary" onClick={onClose}>完成</Button>}>
      <div className="lt-git-dialog">
        <p>在自己电脑上用 git 拉取这篇论文。用户名随便填，密码填<a href={`${links.settings()}#tokens`}>个人设置里的访问令牌</a>。</p>
        <CopyLine label="克隆命令" text={gitCloneCommand(location.origin, projectId, cloneDirName(p?.name ?? '', projectId))} testId="git-clone" />
        <ul>
          <li><code>git pull</code> 拿到网页上的最新内容：网页上还没保存成版本的改动，会先自动存成一个版本。</li>
          {canPush ? (
            <>
              <li><code>git push</code> 直接改进网页上的论文，正在编辑的人马上能看到；你上次 pull 之后网页上又改过的地方会自动合并，改到同一行时推送会被拒绝，先 pull 再推。</li>
              <li>只接受 main 分支；不能删除主文件，不支持符号链接和子模块。</li>
            </>
          ) : (
            <li>你对这篇论文没有编辑权限，只能拉取，不能推送。</li>
          )}
        </ul>
      </div>
    </Dialog>
  );
}

function CopyLine({ label, text, testId }: { label: string; text: string; testId: string }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      toast({ message: '复制失败，请手动选中复制', kind: 'error' });
    }
  };
  return (
    <div className="lt-git-copy">
      <code data-testid={testId}>{text}</code>
      <IconButton size="sm" label={copied ? '已复制' : `复制${label}`} icon={copied ? <Check /> : <Copy />} onClick={() => void copy()} />
    </div>
  );
}
