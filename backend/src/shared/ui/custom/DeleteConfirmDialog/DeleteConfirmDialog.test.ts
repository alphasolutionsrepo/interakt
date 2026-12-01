// src/shared/ui/custom/DeleteConfirmDialog/DeleteConfirmDialog.test.ts

import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

import { confirmClick, DeleteConfirmDialog } from './DeleteConfirmDialog';

// The dialog's content only exists while open, in a portal: render it in place
vi.mock('@/components/ui/alert-dialog', () => {
  const pass = ({ children }: { children?: unknown }) => children ?? null;
  return { AlertDialog: pass, AlertDialogAction: ({ children }: { children?: unknown }) => createElement('button', null, children as never), AlertDialogCancel: pass, AlertDialogContent: pass, AlertDialogDescription: pass, AlertDialogFooter: pass, AlertDialogHeader: pass, AlertDialogTitle: pass };
});

const render = (props: Partial<Parameters<typeof DeleteConfirmDialog>[0]>) =>
  renderToStaticMarkup(createElement(DeleteConfirmDialog, { open: true, onOpenChange: () => {}, onConfirm: () => {}, ...props }));

describe('DeleteConfirmDialog', () => {
  it('says "Deleting..." while working, unless given other words', () => {
    expect(render({ isLoading: true })).toContain('Deleting...');
    expect(render({ isLoading: true, loadingText: 'Disconnecting...' })).toContain('Disconnecting...');
    expect(render({ isLoading: true, loadingText: 'Disconnecting...' })).not.toContain('Deleting...');
  });
});

describe('the confirm click', () => {
  it('lets the dialog close at once by default', () => {
    const event = { preventDefault: vi.fn() };
    const confirm = vi.fn();
    confirmClick(false, confirm)(event);
    expect(event.preventDefault).not.toHaveBeenCalled();
    expect(confirm).toHaveBeenCalledOnce();
  });

  it('keeps it open while the work runs when asked to', () => {
    const event = { preventDefault: vi.fn() };
    const confirm = vi.fn();
    confirmClick(true, confirm)(event);
    expect(event.preventDefault).toHaveBeenCalledOnce();
    expect(confirm).toHaveBeenCalledOnce();
  });
});

describe('an error from the work', () => {
  it('is shown in the dialog, and nothing is shown without one', () => {
    expect(render({ error: 'The app could not be disconnected.' })).toContain('The app could not be disconnected.');
    expect(render({})).not.toContain('role="alert"');
  });
});
