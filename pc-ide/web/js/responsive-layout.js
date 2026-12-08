export const LAYOUT_METRICS = Object.freeze({
  MIN_APP_WIDTH: 480,
  MIN_CENTER_READABLE: 500,
  MIN_CENTER_FLOOR: 460,
  DEFAULT_LEFT_WIDTH: 264,
  MIN_LEFT_WIDTH: 190,
  MAX_LEFT_WIDTH: 420,
  LEFT_RAIL_WIDTH: 54,
  DEFAULT_RIGHT_WIDTH: 350,
  MIN_RIGHT_WIDTH: 260,
  MAX_RIGHT_WIDTH: 620,
  RESIZER_WIDTH: 4,
  HIDE_LEFT_RAIL_BELOW: 580,
  RESTORE_HYSTERESIS: 24
});

function clampPanelWidth(value, minW, maxW, fallback) {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return fallback;
  return Math.max(minW, Math.min(maxW, Math.round(num)));
}

function normalizeState(input = {}) {
  const w = Math.max(LAYOUT_METRICS.MIN_APP_WIDTH, Math.round(Number(input.viewportWidth) || 0));
  const lw = clampPanelWidth(
    input.leftWidth,
    LAYOUT_METRICS.MIN_LEFT_WIDTH,
    LAYOUT_METRICS.MAX_LEFT_WIDTH,
    LAYOUT_METRICS.DEFAULT_LEFT_WIDTH
  );
  const rw = clampPanelWidth(
    input.rightWidth,
    LAYOUT_METRICS.MIN_RIGHT_WIDTH,
    LAYOUT_METRICS.MAX_RIGHT_WIDTH,
    LAYOUT_METRICS.DEFAULT_RIGHT_WIDTH
  );

  const needBoth = lw + LAYOUT_METRICS.RESIZER_WIDTH + rw + LAYOUT_METRICS.RESIZER_WIDTH + LAYOUT_METRICS.MIN_CENTER_READABLE;
  const needLeftOnly = lw + LAYOUT_METRICS.RESIZER_WIDTH + LAYOUT_METRICS.MIN_CENTER_READABLE;
  const needRightOnly = rw + LAYOUT_METRICS.RESIZER_WIDTH + LAYOUT_METRICS.MIN_CENTER_READABLE;
  const needRightWithRail = LAYOUT_METRICS.LEFT_RAIL_WIDTH + needRightOnly;

  return {
    w,
    lw,
    rw,
    needBoth,
    needLeftOnly,
    needRightOnly,
    needRightWithRail
  };
}

function estimateCenterWidth(w, lw, rw, s) {
  const leftOccupied = s.leftOverlay
    ? 0
    : s.leftCollapsed
      ? (s.leftHidden ? 0 : LAYOUT_METRICS.LEFT_RAIL_WIDTH)
      : (lw + LAYOUT_METRICS.RESIZER_WIDTH);
  const rightOccupied = s.rightOverlay
    ? 0
    : s.rightCollapsed
      ? 0
      : (rw + LAYOUT_METRICS.RESIZER_WIDTH);
  return w - leftOccupied - rightOccupied;
}

export function computeResponsiveSidebarState(input = {}) {
  const { w, lw, rw, needBoth, needLeftOnly, needRightOnly, needRightWithRail } = normalizeState(input);
  const hyst = LAYOUT_METRICS.RESTORE_HYSTERESIS;

  let leftCollapsed = Boolean(input.leftCollapsed);
  let rightCollapsed = Boolean(input.rightCollapsed);
  const userLeftCollapsed = Boolean(input.userLeftCollapsed);
  const userRightCollapsed = Boolean(input.userRightCollapsed);
  let autoCollapsedLeft = Boolean(input.autoCollapsedLeft);
  let autoCollapsedRight = Boolean(input.autoCollapsedRight);
  let leftOverlay = Boolean(input.leftOverlay) && !leftCollapsed;
  let rightOverlay = Boolean(input.rightOverlay) && !rightCollapsed;
  let leftHidden = Boolean(input.leftHidden) && leftCollapsed && !leftOverlay;

  // 1. Promote open overlay drawers back to docked when window widens enough
  if (leftOverlay) {
    const canDockLeft = !rightCollapsed && !rightOverlay ? w >= needBoth : w >= needLeftOnly;
    if (canDockLeft) {
      leftOverlay = false;
    }
  }
  if (rightOverlay) {
    const railCost = leftHidden ? 0 : LAYOUT_METRICS.LEFT_RAIL_WIDTH;
    const canDockRight = !leftCollapsed && !leftOverlay ? w >= needBoth : (w - railCost) >= needRightOnly;
    if (canDockRight) {
      rightOverlay = false;
    }
  }

  // 2. Progressive auto-collapse when shrinking
  if (!leftCollapsed && !leftOverlay && !rightCollapsed && !rightOverlay && w < needBoth) {
    rightCollapsed = true;
    autoCollapsedRight = true;
    rightOverlay = false;
  }

  if (!leftCollapsed && !leftOverlay && w < needLeftOnly) {
    leftCollapsed = true;
    autoCollapsedLeft = true;
    leftOverlay = false;
  }

  if (!rightCollapsed && !rightOverlay && leftCollapsed) {
    const availRight = leftHidden ? w : (w - LAYOUT_METRICS.LEFT_RAIL_WIDTH);
    if (availRight < needRightOnly) {
      rightCollapsed = true;
      autoCollapsedRight = true;
      rightOverlay = false;
    }
  }

  // 3. Stage 3 ultra-narrow left rail hiding (with hysteresis)
  if (leftCollapsed && !leftOverlay) {
    if (w < LAYOUT_METRICS.HIDE_LEFT_RAIL_BELOW) {
      leftHidden = true;
    } else if (leftHidden && w >= LAYOUT_METRICS.HIDE_LEFT_RAIL_BELOW + hyst) {
      leftHidden = false;
    }
  } else {
    leftHidden = false;
  }

  // 4. Auto-restore sidebars when widening back (only if auto-collapsed, never overriding user collapse)
  if (autoCollapsedLeft && leftCollapsed && !userLeftCollapsed) {
    const canRestoreLeft = !rightCollapsed && !rightOverlay
      ? w >= needBoth + hyst
      : w >= needLeftOnly + hyst;
    if (canRestoreLeft) {
      leftCollapsed = false;
      autoCollapsedLeft = false;
      leftHidden = false;
      leftOverlay = false;
    }
  }

  if (autoCollapsedRight && rightCollapsed && !userRightCollapsed) {
    const canRestoreRight = !leftCollapsed && !leftOverlay
      ? w >= needBoth + hyst
      : w >= needRightWithRail + hyst;
    if (canRestoreRight) {
      rightCollapsed = false;
      autoCollapsedRight = false;
      rightOverlay = false;
    }
  }

  const next = {
    leftCollapsed,
    rightCollapsed,
    autoCollapsedLeft,
    autoCollapsedRight,
    leftOverlay,
    rightOverlay,
    leftHidden
  };

  return {
    ...next,
    centerWidthEstimate: estimateCenterWidth(w, lw, rw, next)
  };
}

export function resolveManualSidebarToggle(input = {}) {
  const side = input.side === 'right' ? 'right' : 'left';
  const targetCollapsed = Boolean(input.targetCollapsed);
  const { w, lw, rw, needBoth, needLeftOnly, needRightOnly } = normalizeState(input);

  let leftCollapsed = Boolean(input.leftCollapsed);
  let rightCollapsed = Boolean(input.rightCollapsed);
  let userLeftCollapsed = Boolean(input.userLeftCollapsed);
  let userRightCollapsed = Boolean(input.userRightCollapsed);
  let autoCollapsedLeft = Boolean(input.autoCollapsedLeft);
  let autoCollapsedRight = Boolean(input.autoCollapsedRight);
  let leftOverlay = Boolean(input.leftOverlay) && !leftCollapsed;
  let rightOverlay = Boolean(input.rightOverlay) && !rightCollapsed;
  let leftHidden = Boolean(input.leftHidden) && leftCollapsed && !leftOverlay;

  if (side === 'left') {
    if (targetCollapsed) {
      leftCollapsed = true;
      leftOverlay = false;
      userLeftCollapsed = true;
      autoCollapsedLeft = false;
      leftHidden = w < LAYOUT_METRICS.HIDE_LEFT_RAIL_BELOW;
    } else {
      userLeftCollapsed = false;
      autoCollapsedLeft = false;
      leftCollapsed = false;
      leftHidden = false;
      if (!rightCollapsed && w < needBoth) {
        rightCollapsed = true;
        rightOverlay = false;
        autoCollapsedRight = true;
      }
      leftOverlay = !rightCollapsed ? false : w < needLeftOnly;
    }
  } else {
    if (targetCollapsed) {
      rightCollapsed = true;
      rightOverlay = false;
      userRightCollapsed = true;
      autoCollapsedRight = false;
    } else {
      userRightCollapsed = false;
      autoCollapsedRight = false;
      rightCollapsed = false;
      if (!leftCollapsed && w < needBoth) {
        leftCollapsed = true;
        leftOverlay = false;
        autoCollapsedLeft = true;
        leftHidden = w < LAYOUT_METRICS.HIDE_LEFT_RAIL_BELOW;
      }
      if (!leftCollapsed) {
        rightOverlay = false;
      } else {
        const availRight = leftHidden ? w : (w - LAYOUT_METRICS.LEFT_RAIL_WIDTH);
        rightOverlay = availRight < needRightOnly;
      }
    }
  }

  return {
    leftCollapsed,
    rightCollapsed,
    userLeftCollapsed,
    userRightCollapsed,
    autoCollapsedLeft,
    autoCollapsedRight,
    leftOverlay,
    rightOverlay,
    leftHidden,
    centerWidthEstimate: estimateCenterWidth(w, lw, rw, {
      leftCollapsed,
      rightCollapsed,
      leftOverlay,
      rightOverlay,
      leftHidden
    })
  };
}

export function clampSidebarDragWidth({
  side = 'left',
  desiredWidth = LAYOUT_METRICS.DEFAULT_LEFT_WIDTH,
  viewportWidth = 1440,
  otherSidebarWidth = 0,
  resizersWidth = LAYOUT_METRICS.RESIZER_WIDTH
} = {}) {
  const isRight = side === 'right';
  const minW = isRight ? LAYOUT_METRICS.MIN_RIGHT_WIDTH : LAYOUT_METRICS.MIN_LEFT_WIDTH;
  const maxW = isRight ? LAYOUT_METRICS.MAX_RIGHT_WIDTH : LAYOUT_METRICS.MAX_LEFT_WIDTH;
  const vw = Math.max(LAYOUT_METRICS.MIN_APP_WIDTH, Number(viewportWidth) || 0);
  const other = Math.max(0, Number(otherSidebarWidth) || 0);
  const resizers = Math.max(0, Number(resizersWidth) || 0);
  const maxByViewport = vw - other - resizers - LAYOUT_METRICS.MIN_CENTER_READABLE;
  const upperBound = Math.max(minW, Math.min(maxW, Math.floor(maxByViewport)));
  const raw = Number(desiredWidth);
  const safeDesired = Number.isFinite(raw) ? raw : minW;
  return Math.max(minW, Math.min(upperBound, Math.round(safeDesired)));
}
