import { useEffect, type RefObject } from 'react';

export const MOBILE_SIDEBAR = '(max-width: 768px)';

export function useSidebarSwipe(shell: RefObject<HTMLDivElement | null>, enabled: boolean, open: boolean, setOpen: (open: boolean) => void) {
  useEffect(() => {
    const element = shell.current;
    if (!enabled || !element) return;
    const mobile = window.matchMedia(MOBILE_SIDEBAR);
    let start: { id: number; x: number; y: number } | undefined;
    const direction = open ? -1 : 1;
    const horizontal = (dx: number, dy: number) => direction * dx > Math.abs(dy) * 1.4;

    function onStart(event: TouchEvent) {
      start = undefined;
      const touch = event.touches[0];
      const target = event.target;
      if (!mobile.matches || event.touches.length !== 1 || !(target instanceof Element) ||
          target.closest('input, textarea, select, [contenteditable], pre, [role="dialog"]')) return;
      if (open ? !target.closest('.ag-sidebar, .ag-sidebar-backdrop') : touch.clientX > 36) return;
      start = { id: touch.identifier, x: touch.clientX, y: touch.clientY };
    }

    function onMove(event: TouchEvent) {
      if (!start) return;
      const touch = event.touches[0];
      if (event.touches.length !== 1 || touch.identifier !== start.id) {
        start = undefined;
        return;
      }
      const dx = touch.clientX - start.x;
      const dy = touch.clientY - start.y;
      if (Math.abs(dy) > 12 && Math.abs(dy) > Math.abs(dx)) start = undefined;
      else if (Math.abs(dx) > 12 && horizontal(dx, dy) && event.cancelable) event.preventDefault();
    }

    function onEnd(event: TouchEvent) {
      const gesture = start;
      start = undefined;
      if (!gesture || !mobile.matches) return;
      const touch = Array.from(event.changedTouches).find(t => t.identifier === gesture.id);
      if (!touch) return;
      const dx = touch.clientX - gesture.x;
      if (Math.abs(dx) < 52 || !horizontal(dx, touch.clientY - gesture.y)) return;
      if (event.cancelable) event.preventDefault();
      setOpen(!open);
    }

    function onCancel() { start = undefined; }
    element.addEventListener('touchstart', onStart, { passive: true });
    element.addEventListener('touchmove', onMove, { passive: false });
    element.addEventListener('touchend', onEnd, { passive: false });
    element.addEventListener('touchcancel', onCancel);
    return () => {
      element.removeEventListener('touchstart', onStart);
      element.removeEventListener('touchmove', onMove);
      element.removeEventListener('touchend', onEnd);
      element.removeEventListener('touchcancel', onCancel);
    };
  }, [shell, enabled, open, setOpen]);
}
