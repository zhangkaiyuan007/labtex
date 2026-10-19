// 快捷键 (DESIGN §6.3, the one shortcut table of the project; opened by the rail's ? and by "?").

import { Dialog } from '../../../app/ui/index.ts';
import { formatShortcut } from '../../../app/ui/shortcut.ts';

const GROUPS: ReadonlyArray<{ title: string; rows: ReadonlyArray<[string, string]> }> = [
  {
    title: '编辑器',
    rows: [
      ['编译（先单遍预览，再完整编译）', 'Mod+Enter'],
      ['只出单遍预览', 'Shift+Mod+Enter'],
      ['粗体 / 斜体', 'Mod+B / Mod+I'],
      ['加批注', 'Ctrl+Shift+C'],
      ['打开 / 关闭批注面板', 'Mod+J'],
      ['注释或取消注释行', 'Mod+/'],
      ['删除行 / 复制选区', 'Mod+D / Mod+Shift+D'],
      ['重做', 'Mod+Y'],
      ['在当前文件查找', 'Mod+F'],
      ['全项目搜索', 'Mod+Shift+F'],
      ['自动补全', 'Ctrl+Space'],
      ['退出跟随', 'Escape'],
    ],
  },
  {
    title: '通用',
    rows: [
      ['快速切换', 'Mod+K'],
      ['在大区之间跳', 'F6 / Shift+F6'],
      ['打开快捷键列表', '?'],
    ],
  },
];

export function ShortcutsDialog({ onClose }: { onClose(): void }) {
  return (
    <Dialog open onClose={onClose} title="快捷键" size="md">
      {GROUPS.map(g => (
        <section key={g.title} className="lt-psection">
          <h3 className="lt-psection-title">{g.title}</h3>
          <table className="lt-shortcuts">
            <tbody>
              {g.rows.map(([what, keys]) => (
                <tr key={what}>
                  <td>{what}</td>
                  <td className="lt-shortcuts-keys">
                    {keys.split(' / ').map((k, i) => (
                      <span key={k}>
                        {i > 0 && ' / '}
                        {formatShortcut(k).map((cap, j) => <kbd key={j}>{cap}</kbd>)}
                      </span>
                    ))}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      ))}
    </Dialog>
  );
}
