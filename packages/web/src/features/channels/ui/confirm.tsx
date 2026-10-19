// A small confirmation step on top of the WP0 Dialog (DESIGN §4.15: sm, the dangerous action's button is
// the danger variant). useConfirm() returns the element to render and an ask() that resolves to the choice.

import { useCallback, useRef, useState, type ReactNode } from 'react';
import { Button } from '../../../app/ui/Button.tsx';
import { Dialog } from '../../../app/ui/Dialog.tsx';

export interface ConfirmOptions {
  title: string;
  body?: ReactNode;
  confirm: string;
  danger?: boolean;
}

export function useConfirm(): [ReactNode, (o: ConfirmOptions) => Promise<boolean>] {
  const [opts, setOpts] = useState<ConfirmOptions | null>(null);
  const resolver = useRef<((v: boolean) => void) | null>(null);

  const ask = useCallback((o: ConfirmOptions) => new Promise<boolean>(resolve => {
    resolver.current?.(false);
    resolver.current = resolve;
    setOpts(o);
  }), []);

  const done = (v: boolean) => {
    resolver.current?.(v);
    resolver.current = null;
    setOpts(null);
  };

  const element = (
    <Dialog
      open={opts !== null}
      onClose={() => done(false)}
      title={opts?.title ?? ''}
      size="sm"
      footer={opts && (
        <>
          <Button variant="secondary" onClick={() => done(false)}>取消</Button>
          <Button variant={opts.danger ? 'danger' : 'primary'} onClick={() => done(true)}>{opts.confirm}</Button>
        </>
      )}
    >
      {opts?.body}
    </Dialog>
  );
  return [element, ask];
}
