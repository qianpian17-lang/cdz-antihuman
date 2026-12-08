export const BRANCH_NUMBERING_THRESHOLD = 2;

function escapeRegExp(str) {
  return String(str || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function parseExplicitBranchNumber(session) {
  const candidates = [
    session?.branchMeta?.branchLabel,
    session?.sharedContext?.branch?.branchLabel,
    session?.title
  ];
  for (const raw of candidates) {
    if (!raw) continue;
    const m = String(raw).match(/分支\s*(\d+)/);
    if (m) {
      const n = Number.parseInt(m[1], 10);
      if (Number.isFinite(n) && n > 0) return n;
    }
  }
  return null;
}

export function sortBranchSiblings(branches = []) {
  return [...branches].sort((a, b) => {
    const ca = Number(a?.createdAt);
    const cb = Number(b?.createdAt);
    const aHasTs = Number.isFinite(ca) && ca > 0;
    const bHasTs = Number.isFinite(cb) && cb > 0;
    if (aHasTs && bHasTs && ca !== cb) return ca - cb;

    const na = parseExplicitBranchNumber(a);
    const nb = parseExplicitBranchNumber(b);
    if (na !== null && nb !== null && na !== nb) return na - nb;
    if (na !== null && nb === null) return -1;
    if (na === null && nb !== null) return 1;

    return String(a?.id || '').localeCompare(String(b?.id || ''));
  });
}

function unwrapOuterParens(text) {
  const s = String(text || '').trim();
  if (s.startsWith('（') && s.endsWith('）') && s.length > 2) {
    return s.slice(1, -1).trim();
  }
  if (s.startsWith('(') && s.endsWith(')') && s.length > 2) {
    return s.slice(1, -1).trim();
  }
  return s;
}

export function formatBranchDisplayInfo({
  session,
  rawTitle,
  parentTitle = '',
  isRenamed = false,
  branchIndex = 1,
  branchSiblingCount = 1,
  parentSeqPath = ''
} = {}) {
  const fullTitle = String(rawTitle || session?.title || '').trim();
  const numbered = branchSiblingCount >= BRANCH_NUMBERING_THRESHOLD;
  const seqPath = numbered
    ? (parentSeqPath ? `${parentSeqPath}.${branchIndex}` : String(branchIndex))
    : String(parentSeqPath || '');
  const branchPrefix = numbered ? `分支${seqPath}` : '';

  let clean = fullTitle;

  if (isRenamed) {
    if (branchPrefix) {
      const seqRe = new RegExp(`^分支\\s*${escapeRegExp(seqPath)}(?:\\s*[·:：\\-]\\s*|\\s+)`);
      const stripped = clean.replace(seqRe, '').trim();
      if (stripped) clean = stripped;
    }
  } else {
    const pTitle = String(parentTitle || '').trim();
    const parentBase = pTitle.replace(/\s*·\s*分支.*$/, '').trim();

    if (pTitle) {
      const pRe = new RegExp(`^${escapeRegExp(pTitle)}\\s*[·:：\\-]\\s*`);
      if (pRe.test(clean)) {
        clean = clean.replace(pRe, '').trim();
      } else if (parentBase) {
        const pbRe = new RegExp(`^${escapeRegExp(parentBase)}\\s*[·:：\\-]\\s*`);
        if (pbRe.test(clean)) {
          clean = clean.replace(pbRe, '').trim();
        }
      }
    } else if (parentBase) {
      const pbRe = new RegExp(`^${escapeRegExp(parentBase)}\\s*[·:：\\-]\\s*`);
      if (pbRe.test(clean)) {
        clean = clean.replace(pbRe, '').trim();
      }
    }

    if (branchPrefix) {
      const trailingRe = /\s*·\s*分支\s*\d+(?:\.\d+)*.*$/;
      if (trailingRe.test(clean)) {
        const withoutTrailing = clean.replace(trailingRe, '').trim();
        if (withoutTrailing) {
          clean = withoutTrailing;
        }
      }
      if (/^分支\s*\d+/.test(clean)) {
        const strippedLeading = clean
          .replace(/^分支\s*\d+(?:\.\d+)*(?:\s*[·:：\-]\s*|\s*)?/, '')
          .trim();
        clean = unwrapOuterParens(strippedLeading);
      }
    }

    if (!clean) {
      clean = parentBase || fullTitle.replace(/\s*·\s*分支\s*\d+.*$/, '').trim() || fullTitle;
    }
  }

  return {
    branchPrefix,
    seqPath,
    displayTitle: clean || fullTitle,
    fullTitle
  };
}

export function buildWorkspaceBranchLayout(sessions = [], opts = {}) {
  const list = Array.isArray(sessions) ? sessions : [];
  const getRole = opts.getRole || ((s) => s?.sessionRole || (s?.branchMeta || s?.sharedContext?.branch ? 'branch' : 'main'));
  const getParentId = opts.getParentId || ((s) => s?.parentSessionId || s?.branchMeta?.parentSessionId || s?.sharedContext?.branch?.parentSessionId || null);
  const isPinned = opts.isPinned || (() => false);
  const getDisplayTitle = opts.getDisplayTitle || ((s) => s?.title || '');
  const isRenamed = opts.isRenamed || (() => false);

  const byId = new Map();
  for (const s of list) {
    if (s?.id) byId.set(s.id, s);
  }

  const childrenMap = new Map();
  const roots = [];
  for (const s of list) {
    if (!s?.id) continue;
    const pid = getParentId(s);
    if (pid && pid !== s.id && byId.has(pid)) {
      if (!childrenMap.has(pid)) childrenMap.set(pid, []);
      childrenMap.get(pid).push(s);
    } else {
      roots.push(s);
    }
  }

  const branchDescendantCount = new Map();
  const countMemo = (id, stack = new Set()) => {
    if (branchDescendantCount.has(id)) return branchDescendantCount.get(id);
    if (stack.has(id)) return 0;
    stack.add(id);
    const kids = childrenMap.get(id) || [];
    let total = 0;
    for (const c of kids) {
      if (getRole(c) === 'branch') total += 1;
      total += countMemo(c.id, stack);
    }
    stack.delete(id);
    branchDescendantCount.set(id, total);
    return total;
  };
  for (const s of list) {
    if (s?.id) countMemo(s.id);
  }

  const isBranchedRootFn = (s) => getRole(s) === 'branch' || (branchDescendantCount.get(s.id) || 0) > 0;

  const orderedRoots = [...roots].sort((a, b) => {
    const pinDiff = (isPinned(b.id) ? 1 : 0) - (isPinned(a.id) ? 1 : 0);
    if (pinDiff !== 0) return pinDiff;
    return (isBranchedRootFn(a) ? 1 : 0) - (isBranchedRootFn(b) ? 1 : 0);
  });

  const nonBranchRoots = orderedRoots.filter((r) => !isBranchedRootFn(r));
  const branchedRoots = orderedRoots.filter((r) => isBranchedRootFn(r));
  const hasBothRootKinds = nonBranchRoots.length > 0 && branchedRoots.length > 0;

  const metaById = new Map();
  const visited = new Set();

  const populateMeta = (s, parentSession = null, branchInfo = null) => {
    if (!s?.id || visited.has(s.id)) return;
    visited.add(s.id);

    const role = getRole(s);
    const kids = childrenMap.get(s.id) || [];
    const branchKids = sortBranchSiblings(kids.filter((c) => getRole(c) === 'branch'));
    const descBranches = branchDescendantCount.get(s.id) || 0;
    const rawTitle = getDisplayTitle(s);
    const parentMeta = parentSession ? metaById.get(parentSession.id) : null;

    let displayInfo;
    if (role === 'branch' && branchInfo) {
      displayInfo = formatBranchDisplayInfo({
        session: s,
        rawTitle,
        parentTitle: parentSession ? getDisplayTitle(parentSession) : '',
        isRenamed: isRenamed(s),
        branchIndex: branchInfo.branchIndex,
        branchSiblingCount: branchInfo.branchSiblingCount,
        parentSeqPath: parentMeta?.seqPath || ''
      });
    } else {
      displayInfo = {
        branchPrefix: '',
        seqPath: parentMeta?.seqPath || '',
        displayTitle: String(rawTitle || ''),
        fullTitle: String(rawTitle || '')
      };
    }

    metaById.set(s.id, {
      isTrunkRoot: role !== 'branch' && descBranches > 0,
      isBranchedRoot: isBranchedRootFn(s),
      branchDescendantCount: descBranches,
      directBranchCount: branchKids.length,
      branchIndex: branchInfo ? branchInfo.branchIndex : 0,
      branchSiblingCount: branchInfo ? branchInfo.branchSiblingCount : 0,
      branchPrefix: displayInfo.branchPrefix,
      seqPath: displayInfo.seqPath,
      displayTitle: displayInfo.displayTitle,
      fullTitle: displayInfo.fullTitle,
      isLastBranch: branchInfo ? branchInfo.isLastBranch : false
    });

    const branchInfoByChildId = new Map();
    branchKids.forEach((child, idx) => {
      branchInfoByChildId.set(child.id, {
        branchIndex: idx + 1,
        branchSiblingCount: branchKids.length,
        isLastBranch: idx === branchKids.length - 1
      });
    });

    for (const child of kids) {
      populateMeta(child, s, branchInfoByChildId.get(child.id) || null);
    }
  };

  for (const r of orderedRoots) populateMeta(r, null, null);
  for (const s of list) {
    if (s?.id && !visited.has(s.id)) populateMeta(s, null, null);
  }

  const sortVisibleChildren = (_parentId, visibleKids = []) => {
    const nonBranch = [];
    const branches = [];
    for (const c of visibleKids) {
      if (getRole(c) === 'branch') branches.push(c);
      else nonBranch.push(c);
    }
    nonBranch.sort((a, b) => {
      const pinDiff = (isPinned(b.id) ? 1 : 0) - (isPinned(a.id) ? 1 : 0);
      if (pinDiff !== 0) return pinDiff;
      const rA = getRole(a);
      const rB = getRole(b);
      if ((rA === 'subtask' || rA === 'review') && (rB === 'subtask' || rB === 'review')) {
        const sA = a.sessionHierarchy?.sliceIndex ?? 999;
        const sB = b.sessionHierarchy?.sliceIndex ?? 999;
        if (sA !== sB) return sA - sB;
        return (a.createdAt || 0) - (b.createdAt || 0);
      }
      return 0;
    });
    const sortedBranches = sortBranchSiblings(branches);
    return [...nonBranch, ...sortedBranches];
  };

  return {
    byId,
    childrenMap,
    orderedRoots,
    nonBranchRoots,
    branchedRoots,
    hasBothRootKinds,
    metaById,
    sortVisibleChildren
  };
}
