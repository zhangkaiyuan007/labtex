// Message Markdown (ARCH §8.8, §11 WP2 acceptance: XSS, KaTeX options, KaTeX loaded only for `$`).

import { act, render } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { me, userSummary } from '../../../app/testing/fixtures.ts';
import { resetSessionForTests, useSession } from '../../../app/stores/session.ts';
import { KATEX_OPTIONS, setKatexLoaderForTests, typesetMath, type KatexLike } from './katex.ts';
import { Markdown } from './Markdown.tsx';
import { mayContainMath, renderMarkdown } from './render.ts';

function dom(html: string): HTMLElement {
  const div = document.createElement('div');
  div.innerHTML = html;
  return div;
}

describe('renderMarkdown', () => {
  test('raw HTML is text: <img onerror> is shown as written, never an element', () => {
    const root = dom(renderMarkdown('<img src=x onerror=alert(1)>'));
    expect(root.querySelector('img')).toBeNull();
    expect(root.textContent!.trim()).toBe('<img src=x onerror=alert(1)>');
  });

  test('javascript: links are dropped, remote images are not loaded', () => {
    expect(dom(renderMarkdown('[x](javascript:alert(1))')).querySelector('a')).toBeNull();
    expect(dom(renderMarkdown('![a](https://example.com/a.png)')).querySelector('img')).toBeNull();
  });

  test('$…$ and $$…$$ become formula spans with the source until KaTeX arrives', () => {
    const root = dom(renderMarkdown('energy $E=mc^2$ and\n\n$$\n\\int_0^1 x\\,dx\n$$'));
    const spans = root.querySelectorAll<HTMLElement>('.lt-math');
    expect([...spans].map(s => s.dataset.tex)).toEqual(['E=mc^2', '\\int_0^1 x\\,dx']);
    expect(spans[0]!.dataset.display).toBe('0');
    expect(spans[1]!.dataset.display).toBe('1');
    expect(spans[0]!.textContent).toBe('$E=mc^2$');
  });

  test('prices are not formulas (Pandoc dollar rule)', () => {
    const root = dom(renderMarkdown('it costs $5 and $10'));
    expect(root.querySelector('.lt-math')).toBeNull();
    expect(mayContainMath('it costs $5')).toBe(true);
    expect(mayContainMath('no math here')).toBe(false);
  });

  test('@mentions of known users only; mine are marked', () => {
    const usernames = new Map([['alice', 1], ['bob', 2]]);
    const root = dom(renderMarkdown('@bob 看一下 @alice，@nobody 不算，mail a@bob.cn 也不算', { usernames, me: 1 }));
    const m = [...root.querySelectorAll<HTMLElement>('.lt-mention')];
    expect(m.map(x => x.textContent)).toEqual(['@bob', '@alice']);
    expect(m[1]!.hasAttribute('data-mine')).toBe(true);
    expect(m[0]!.hasAttribute('data-mine')).toBe(false);
  });

  test('arXiv ids and DOIs become chips, also when autolinked, never nested links', () => {
    const root = dom(renderMarkdown('见 arXiv:2401.01234 与 10.1145/3366423.3380000，以及 https://arxiv.org/abs/2312.00001 和 https://doi.org/10.1000/xyz123'));
    const chips = [...root.querySelectorAll('a.lt-ref-chip')];
    expect(chips.map(a => a.textContent)).toEqual(['arXiv:2401.01234', '10.1145/3366423.3380000', 'arXiv:2312.00001', '10.1000/xyz123']);
    expect(chips.every(a => a.querySelector('a') === null)).toBe(true);
    expect(chips[0]!.getAttribute('href')).toBe('https://arxiv.org/abs/2401.01234');
    expect(chips[0]!.getAttribute('rel')).toBe('noopener noreferrer');
  });

  test('links to this site stay in the tab; others open a new one', () => {
    const root = dom(renderMarkdown('[#审稿](/c/1/t/2) https://example.com'));
    const [inner, outer] = [...root.querySelectorAll('a')];
    expect(inner!.getAttribute('target')).toBeNull();
    expect(outer!.getAttribute('target')).toBe('_blank');
  });
});

describe('KaTeX', () => {
  afterEach(() => setKatexLoaderForTests(null));

  test('options are the fixed set of §8.8', () => {
    expect(KATEX_OPTIONS).toEqual({ trust: false, strict: 'ignore', maxSize: 20, maxExpand: 500, throwOnError: false });
  });

  test('\\href{javascript:…} produces no link with the real KaTeX', async () => {
    const root = dom(renderMarkdown('$\\href{javascript:alert(1)}{x}$ and $x^2$'));
    await typesetMath(root);
    expect(root.querySelector('a')).toBeNull();
    expect(root.querySelectorAll('[data-typeset]').length).toBe(2);
    expect(root.querySelector('.katex')).not.toBeNull();
  });

  test('a body without $ never loads KaTeX; one with $ does and is typeset in place', async () => {
    resetSessionForTests();
    useSession.setState({ me: me(1), users: new Map([[1, userSummary(1, 'Alice')]]) });
    const render_ = vi.fn<KatexLike['renderToString']>(tex => `<span class="katex">${tex}</span>`);
    const loader = vi.fn(async (): Promise<KatexLike> => ({ renderToString: render_ }));
    setKatexLoaderForTests(loader);

    const view = render(<Markdown body="no formulas, just text" />);
    await act(async () => {});
    expect(loader).not.toHaveBeenCalled();

    view.rerender(<Markdown body="area $x^2$" />);
    await act(async () => {});
    expect(loader).toHaveBeenCalledTimes(1);
    expect(render_).toHaveBeenCalledWith('x^2', { ...KATEX_OPTIONS, displayMode: false });
    expect(view.container.querySelector('.lt-math[data-typeset] .katex')?.textContent).toBe('x^2');
  });

  test('a failed load keeps the source and may be retried', async () => {
    let fail = true;
    setKatexLoaderForTests(async () => {
      if (fail) throw new Error('offline');
      return { renderToString: tex => `K:${tex}` };
    });
    const root = dom(renderMarkdown('$a$'));
    await typesetMath(root);
    expect(root.textContent!.trim()).toBe('$a$');
    fail = false;
    await typesetMath(root);
    expect(root.textContent!.trim()).toBe('K:a');
  });
});
