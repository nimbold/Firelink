import { describe, expect, it } from 'vitest';
import { applyToastEviction, type ToastState } from './ToastContext';

describe('applyToastEviction', () => {
  it('caps visible toasts at 4 when a transient critical error arrives with 3 protected and 1 pinned toast', () => {
    const existing: ToastState[] = [
      { id: 'p1', message: 'Protected 1', variant: 'info', preventEviction: true },
      { id: 'p2', message: 'Protected 2', variant: 'info', preventEviction: true },
      { id: 'p3', message: 'Protected 3', variant: 'info', preventEviction: true },
      { id: 'a1', message: 'Actionable 1', variant: 'warning', isActionable: true },
    ];
    const incoming: ToastState = {
      id: 'err-1',
      message: 'Critical transient error',
      variant: 'error',
    };

    const result = applyToastEviction(existing, incoming);
    const active = result.filter(t => !t.exiting);

    expect(active).toHaveLength(4);
    expect(active.map(t => t.id)).toEqual(['p1', 'p2', 'p3', 'err-1']);
  });

  it('caps visible toasts at 4 when a transient critical error arrives with 4 actionable toasts', () => {
    const existing: ToastState[] = [
      { id: 'a1', message: 'A1', variant: 'warning', isActionable: true },
      { id: 'a2', message: 'A2', variant: 'warning', isActionable: true },
      { id: 'a3', message: 'A3', variant: 'warning', isActionable: true },
      { id: 'a4', message: 'A4', variant: 'warning', isActionable: true },
    ];
    const incoming: ToastState = {
      id: 'err-2',
      message: 'Critical error',
      variant: 'error',
    };

    const result = applyToastEviction(existing, incoming);
    const active = result.filter(t => !t.exiting);

    expect(active).toHaveLength(4);
    expect(active.map(t => t.id)).toEqual(['a2', 'a3', 'a4', 'err-2']);
  });

  it('evicts oldest protected toast rather than dropping an incoming critical error when 4 protected toasts exist', () => {
    const existing: ToastState[] = [
      { id: 'p1', message: 'P1', variant: 'info', preventEviction: true },
      { id: 'p2', message: 'P2', variant: 'info', preventEviction: true },
      { id: 'p3', message: 'P3', variant: 'info', preventEviction: true },
      { id: 'p4', message: 'P4', variant: 'info', preventEviction: true },
    ];
    const incoming: ToastState = {
      id: 'err-3',
      message: 'Critical error',
      variant: 'error',
    };

    const result = applyToastEviction(existing, incoming);
    const active = result.filter(t => !t.exiting);

    expect(active).toHaveLength(4);
    expect(active.map(t => t.id)).toEqual(['p2', 'p3', 'p4', 'err-3']);
  });

  it('does not evict protected toasts for non-critical info toasts', () => {
    const existing: ToastState[] = [
      { id: 'p1', message: 'P1', variant: 'info', preventEviction: true },
      { id: 'p2', message: 'P2', variant: 'info', preventEviction: true },
      { id: 'p3', message: 'P3', variant: 'info', preventEviction: true },
      { id: 'p4', message: 'P4', variant: 'info', preventEviction: true },
    ];
    const incoming: ToastState = {
      id: 'info-1',
      message: 'Routine info',
      variant: 'info',
    };

    const result = applyToastEviction(existing, incoming);
    const active = result.filter(t => !t.exiting);

    expect(active).toHaveLength(4);
    expect(active.map(t => t.id)).toEqual(['p1', 'p2', 'p3', 'p4']);
  });
});
