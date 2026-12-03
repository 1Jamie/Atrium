/**
 * Shared click-and-drag scrolling with light flick momentum for Atrium overlay
 * Servo panes (handles Gamescope mouse-emulated touch as well as mouse/trackpad).
 */
(function () {
  if (window.__atriumDragScrollInstalled) return;
  window.__atriumDragScrollInstalled = true;

  const THRESHOLD = 8;
  const IGNORE_SELECTOR =
    'input, textarea, select, option, [contenteditable="true"], [role="slider"], .atrium-slider, [data-no-drag-scroll]';

  let active = null;
  let didDrag = false;
  let clearDragTimer = null;
  let momentumRaf = 0;
  let lastTouchMs = 0;

  function cancelMomentum() {
    if (momentumRaf) {
      cancelAnimationFrame(momentumRaf);
      momentumRaf = 0;
    }
  }

  function clearDidDragSoon() {
    if (clearDragTimer) clearTimeout(clearDragTimer);
    clearDragTimer = setTimeout(() => {
      didDrag = false;
      clearDragTimer = null;
    }, 0);
  }

  function isScrollableOverflow(val) {
    return val === 'auto' || val === 'scroll' || val === 'overlay';
  }

  function findScroller(target) {
    let el = target && target.nodeType === 1 ? target : target?.parentElement;
    while (el && el !== document) {
      const st = getComputedStyle(el);
      const canY =
        isScrollableOverflow(st.overflowY) && el.scrollHeight > el.clientHeight + 1;
      const canX =
        isScrollableOverflow(st.overflowX) && el.scrollWidth > el.clientWidth + 1;
      if (canY || canX) {
        return { el, canX, canY };
      }
      el = el.parentElement;
    }
    const root = document.scrollingElement || document.documentElement;
    if (root) {
      const canY = root.scrollHeight > root.clientHeight + 1;
      const canX = root.scrollWidth > root.clientWidth + 1;
      if (canY || canX) return { el: root, canX, canY };
    }
    return null;
  }

  function startMomentum(scroller, canX, canY, vx, vy) {
    cancelMomentum();
    let velX = canX ? vx : 0;
    let velY = canY ? vy : 0;
    if (Math.abs(velX) < 0.3 && Math.abs(velY) < 0.3) return;

    function step() {
      let moved = false;
      if (canY && Math.abs(velY) >= 0.3) {
        const before = scroller.scrollTop;
        scroller.scrollTop = before - velY;
        if (scroller.scrollTop !== before) moved = true;
        else velY = 0;
      }
      if (canX && Math.abs(velX) >= 0.3) {
        const before = scroller.scrollLeft;
        scroller.scrollLeft = before - velX;
        if (scroller.scrollLeft !== before) moved = true;
        else velX = 0;
      }
      velX *= 0.92;
      velY *= 0.92;
      if (moved && (Math.abs(velX) >= 0.3 || Math.abs(velY) >= 0.3)) {
        momentumRaf = requestAnimationFrame(step);
      } else {
        momentumRaf = 0;
      }
    }
    momentumRaf = requestAnimationFrame(step);
  }

  function endDrag(allowMomentum) {
    if (!active) return;
    const state = active;
    active = null;

    if (state.dragging) {
      document.documentElement.style.userSelect = state.prevUserSelect;
      clearDidDragSoon();
      if (
        allowMomentum &&
        performance.now() - state.lastMoveTime < 100
      ) {
        startMomentum(
          state.scroller,
          state.canX,
          state.canY,
          state.velX,
          state.velY
        );
      }
    }
  }

  window.addEventListener(
    'touchstart',
    () => {
      lastTouchMs = performance.now();
      cancelMomentum();
      endDrag(false);
    },
    { passive: true, capture: true }
  );

  window.addEventListener(
    'mousedown',
    (e) => {
      if (performance.now() - lastTouchMs < 400) return;
      cancelMomentum();
      if (e.button !== 0) return;
      const target =
        e.target && e.target.nodeType === 1 ? e.target : e.target?.parentElement;
      if (!target || target.closest(IGNORE_SELECTOR)) return;

      const found = findScroller(target);
      if (!found) return;

      const now = performance.now();
      active = {
        scroller: found.el,
        canX: found.canX,
        canY: found.canY,
        startX: e.clientX,
        startY: e.clientY,
        startScrollLeft: found.el.scrollLeft,
        startScrollTop: found.el.scrollTop,
        lastX: e.clientX,
        lastY: e.clientY,
        lastMoveTime: now,
        velX: 0,
        velY: 0,
        dragging: false,
        prevUserSelect: '',
      };
    },
    { passive: true }
  );

  window.addEventListener('mousemove', (e) => {
    if (!active) return;
    // Recover if Servo drops mouseup outside the pane or across boundaries.
    if (typeof e.buttons === 'number' && (e.buttons & 1) === 0) {
      endDrag(false);
      return;
    }

    const now = performance.now();
    if (!active.dragging) {
      const movedY = active.canY && Math.abs(e.clientY - active.startY) >= THRESHOLD;
      const movedX = active.canX && Math.abs(e.clientX - active.startX) >= THRESHOLD;
      if (!movedY && !movedX) return;

      active.dragging = true;
      didDrag = true;
      if (clearDragTimer) {
        clearTimeout(clearDragTimer);
        clearDragTimer = null;
      }
      active.prevUserSelect = document.documentElement.style.userSelect;
      document.documentElement.style.userSelect = 'none';
      // Re-anchor at threshold crossing to avoid an initial jump.
      active.startX = e.clientX;
      active.startY = e.clientY;
      active.startScrollLeft = active.scroller.scrollLeft;
      active.startScrollTop = active.scroller.scrollTop;
      active.lastX = e.clientX;
      active.lastY = e.clientY;
      active.lastMoveTime = now;
      return;
    }

    e.preventDefault();
    if (active.canY) {
      active.scroller.scrollTop = active.startScrollTop - (e.clientY - active.startY);
    }
    if (active.canX) {
      active.scroller.scrollLeft = active.startScrollLeft - (e.clientX - active.startX);
    }

    const dt = now - active.lastMoveTime;
    if (dt >= 1 && dt <= 120) {
      const scale = 16.667 / dt;
      const instVx = (e.clientX - active.lastX) * scale;
      const instVy = (e.clientY - active.lastY) * scale;
      active.velX = active.velX * 0.4 + instVx * 0.6;
      active.velY = active.velY * 0.4 + instVy * 0.6;
    } else if (dt > 120) {
      active.velX = 0;
      active.velY = 0;
    }
    active.lastX = e.clientX;
    active.lastY = e.clientY;
    active.lastMoveTime = now;
  });

  window.addEventListener('mouseup', () => endDrag(true));
  window.addEventListener('blur', () => endDrag(false));
  document.documentElement.addEventListener('mouseleave', () => endDrag(true));

  window.addEventListener(
    'click',
    (e) => {
      if (!didDrag) return;
      didDrag = false;
      if (clearDragTimer) {
        clearTimeout(clearDragTimer);
        clearDragTimer = null;
      }
      e.preventDefault();
      e.stopPropagation();
    },
    { capture: true }
  );
})();
