// An in-app link for components that may render outside the router's React tree (the review column has a
// React root of its own inside the editor): a plain <a> whose click goes through app/links navigate(),
// which the router installs. Modified clicks (new tab, new window) keep the browser's behaviour.

import type { AnchorHTMLAttributes, MouseEvent } from 'react';
import { navigate } from '../../../app/links.ts';

export function AppLink({ href, onClick, ...rest }: AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) {
  const click = (e: MouseEvent<HTMLAnchorElement>) => {
    onClick?.(e);
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    navigate(href);
  };
  return <a href={href} onClick={click} {...rest} />;
}
