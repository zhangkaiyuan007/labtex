// Catches render errors (and failed page-chunk loads) below it and offers a reload instead of a blank
// page — or renders `fallback` instead (an app-wide overlay that may fail without taking the page down).
// Errors still reach the console.

import { Component, type ErrorInfo, type ReactNode } from 'react';
import { Button } from '../ui/Button.tsx';
import './layout.css';

interface Props { children?: ReactNode; fallback?: ReactNode }
interface State { error: Error | null }

export class ErrorBoundary extends Component<Props, State> {
  override state: State = { error: null };

  static getDerivedStateFromError(error: unknown): State {
    return { error: error instanceof Error ? error : new Error(String(error)) };
  }

  override componentDidCatch(error: unknown, info: ErrorInfo): void {
    console.error('[app] render error', error, info.componentStack);
  }

  override render(): ReactNode {
    const { error } = this.state;
    if (!error) return this.props.children;
    if (this.props.fallback !== undefined) return this.props.fallback;
    return (
      <main className="lt-page-center">
        <div className="lt-notfound" role="alert">
          <h1 className="lt-notfound-title">页面出错了</h1>
          <p className="lt-notfound-text">{error.message}</p>
          <Button variant="primary" onClick={() => window.location.reload()}>
            重新加载
          </Button>
        </div>
      </main>
    );
  }
}
