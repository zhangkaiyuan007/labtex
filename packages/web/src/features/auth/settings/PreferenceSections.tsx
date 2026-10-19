// 外观 / 编辑器 / 编译 / 聊天 of /settings (DESIGN §2.9 个人设置): every EditorPrefs field (ARCH §4.7), applied
// as soon as it is chosen (PATCH /api/me with the one field; the server merges). Defaults, choices and
// wording are DESIGN's table; the personal dictionary opens its own dialog (DictionaryDialog).

import { type EditorPrefs, type Me } from '@labtex/shared';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { apiWith } from '../../../app/api.ts';
import { qk } from '../../../app/query.ts';
import { Button, isMacPlatform, SegmentedControl, Switch } from '../../../app/ui/index.ts';
import { Select, SettingRow } from '../shared/controls.tsx';
import { PageSection } from '../shared/PageShell.tsx';
import { DictionaryDialog } from './DictionaryDialog.tsx';
import { useUpdateMe } from './useUpdateMe.ts';

type Pref<K extends keyof EditorPrefs> = EditorPrefs[K];

const THEMES: ReadonlyArray<{ value: Pref<'theme'>; label: string }> = [
  { value: 'light', label: '亮' },
  { value: 'dark', label: '暗' },
  { value: 'system', label: '跟随系统' },
];
const MOTIONS: ReadonlyArray<{ value: Pref<'motion'>; label: string }> = [
  { value: 'system', label: '跟随系统' },
  { value: 'reduce', label: '减少' },
  { value: 'full', label: '完整' },
];
const EDITOR_THEMES: ReadonlyArray<{ value: Pref<'editorTheme'>; label: string }> = [
  { value: 'follow', label: '跟随主题' },
  { value: 'light', label: '编辑器始终用亮色' },
];
const FONT_SIZES: ReadonlyArray<Pref<'fontSize'>> = [12, 13, 14, 16, 18, 20];
const LINE_HEIGHTS: ReadonlyArray<{ value: Pref<'lineHeight'>; label: string }> = [
  { value: 'compact', label: '紧凑 1.33' },
  { value: 'normal', label: '标准 1.6' },
  { value: 'wide', label: '宽松 2' },
];
const KEYMAPS: ReadonlyArray<{ value: Pref<'keymap'>; label: string }> = [
  { value: 'default', label: '默认' },
  { value: 'emacs', label: 'Emacs' },
];
const SPELL: ReadonlyArray<{ value: Pref<'spellLang'>; label: string }> = [
  { value: 'en', label: '英文' },
  { value: 'off', label: '关闭' },
];

export function PreferenceSections({ me }: { me: Me }) {
  const update = useUpdateMe();
  const prefs = me.editorPrefs;
  const set = <K extends keyof EditorPrefs>(key: K, value: EditorPrefs[K]) => {
    if (prefs[key] !== value) update.mutate({ editorPrefs: { [key]: value } as Partial<EditorPrefs> });
  };
  const [dictionaryOpen, setDictionaryOpen] = useState(false);
  const dictionary = useQuery({
    queryKey: qk.dictionary(),
    queryFn: async ({ signal }): Promise<string[]> => (await apiWith('GET /api/me/dictionary', {}, { signal })).words,
  });
  const sendKey = isMacPlatform() ? '⌘+Enter' : 'Ctrl+Enter';

  return (
    <>
      <PageSection title="外观">
        <SettingRow label="主题">
          {() => <SegmentedControl label="主题" value={prefs.theme} options={THEMES} onChange={v => set('theme', v)} />}
        </SettingRow>
        <SettingRow label="减少动效">
          {() => <SegmentedControl label="减少动效" value={prefs.motion} options={MOTIONS} onChange={v => set('motion', v)} />}
        </SettingRow>
      </PageSection>

      <PageSection title="编辑器">
        <SettingRow label="编辑器配色">
          {ids => <Select id={ids.controlId} value={prefs.editorTheme} options={EDITOR_THEMES} onChange={v => set('editorTheme', v)} />}
        </SettingRow>
        <SettingRow label="字号">
          {ids => (
            <Select id={ids.controlId} value={String(prefs.fontSize)} options={FONT_SIZES.map(n => ({ value: String(n), label: String(n) }))}
              onChange={v => set('fontSize', Number(v) as Pref<'fontSize'>)} />
          )}
        </SettingRow>
        <SettingRow label="行高">
          {ids => <Select id={ids.controlId} value={prefs.lineHeight} options={LINE_HEIGHTS} onChange={v => set('lineHeight', v)} />}
        </SettingRow>
        <SettingRow label="键位">
          {ids => <Select id={ids.controlId} value={prefs.keymap} options={KEYMAPS} onChange={v => set('keymap', v)} />}
        </SettingRow>
        <SettingRow label="拼写检查" help="个人开关；论文设置里还有一个整篇的开关">
          {ids => <Select id={ids.controlId} aria-describedby={ids.describedBy} value={prefs.spellLang} options={SPELL} onChange={v => set('spellLang', v)} />}
        </SettingRow>
        <SettingRow label="个人词典">
          {() => (
            <span className="lt-settings-inline">
              <span className="lt-settings-count">{dictionary.data ? `${dictionary.data.length} 个词` : ' '}</span>
              <Button size="sm" onClick={() => setDictionaryOpen(true)}>管理</Button>
            </span>
          )}
        </SettingRow>
        <SettingRow label="显示别人最近插入的文字淡色底">
          {ids => <Switch id={ids.controlId} checked={prefs.showRecentEdits} onChange={v => set('showRecentEdits', v)} />}
        </SettingRow>
      </PageSection>

      <PageSection title="编译">
        <SettingRow label="我开着 PDF 时触发自动编译" help="关掉以后，你开着 PDF 也不算有人在看">
          {ids => (
            <Switch id={ids.controlId} aria-describedby={ids.describedBy} checked={prefs.autoCompileTrigger}
              onChange={v => set('autoCompileTrigger', v)} />
          )}
        </SettingRow>
      </PageSection>

      <PageSection title="聊天">
        <SettingRow label="发送键">
          {ids => (
            <Select
              id={ids.controlId}
              value={prefs.sendOnEnter ? 'enter' : 'mod'}
              options={[
                { value: 'enter', label: 'Enter 发送，Shift+Enter 换行' },
                { value: 'mod', label: `${sendKey} 发送，Enter 换行` },
              ]}
              onChange={v => set('sendOnEnter', v === 'enter')}
            />
          )}
        </SettingRow>
      </PageSection>

      {dictionaryOpen && <DictionaryDialog onClose={() => setDictionaryOpen(false)} />}
    </>
  );
}
