// The `*` route of ARCH §8.1 (WP0), also used for malformed ids in the URL. The server answers 404 for
// things the reader may not know exist (§4.1), so the text does not claim the page never existed.

import { Link } from 'wouter';
import { links } from '../links.ts';
import { usePageTitle } from '../notify.ts';
import './layout.css';

export function NotFound() {
  usePageTitle('找不到页面 · labtex');
  return (
    <main className="lt-page-center">
      <div className="lt-notfound">
        <h1 className="lt-notfound-title">找不到这个页面</h1>
        <p className="lt-notfound-text">链接可能有误，或者你没有访问它的权限。</p>
        <Link href={links.home()} className="lt-notfound-link">
          回到首页
        </Link>
      </div>
    </main>
  );
}
