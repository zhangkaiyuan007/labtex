// Suspense fallback while a lazily loaded page chunk arrives (ARCH §8.1: every page is React.lazy).
// `inline` fills the surrounding column instead of the viewport (the channel shell's middle column).

import { Spinner } from '../ui/Spinner.tsx';
import './layout.css';

export function PageFallback({ inline = false }: { inline?: boolean }) {
  return (
    <div className={inline ? 'lt-fill-center' : 'lt-page-center'} aria-busy="true">
      <Spinner size={20} label="正在加载页面" />
    </div>
  );
}
