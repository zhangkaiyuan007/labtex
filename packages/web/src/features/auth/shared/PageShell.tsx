// The frame of /settings and /admin (DESIGN §2.9): a 48-high header "← 返回 │ 管理", then the page. The admin
// page adds its 220-wide navigation; content is at most 720 wide.

import { ArrowLeft } from 'lucide-react';
import type { ReactNode } from 'react';
import { useLocation } from 'wouter';
import { links } from '../../../app/links.ts';
import { Button } from '../../../app/ui/index.ts';
import './PageShell.css';

export function PageHeader({ title }: { title: string }) {
  const [, navigate] = useLocation();
  return (
    <header className="lt-pageshell-header">
      <Button variant="ghost" size="sm" icon={<ArrowLeft />} onClick={() => navigate(links.home())}>返回</Button>
      <span className="lt-pageshell-sep" aria-hidden="true" />
      <h1 className="lt-pageshell-title">{title}</h1>
    </header>
  );
}

/** A titled section of a settings page: 18/24 600 heading, optional 13/20 description, then setting rows. */
export function PageSection({ id, title, description, children, actions }: {
  id?: string; title: string; description?: ReactNode; children?: ReactNode; actions?: ReactNode;
}) {
  return (
    <section className="lt-pageshell-section" id={id} aria-labelledby={id ? `${id}-title` : undefined}>
      <div className="lt-pageshell-section-head">
        <h2 className="lt-pageshell-section-title" id={id ? `${id}-title` : undefined}>{title}</h2>
        {actions}
      </div>
      {description && <p className="lt-pageshell-section-text">{description}</p>}
      {children}
    </section>
  );
}
