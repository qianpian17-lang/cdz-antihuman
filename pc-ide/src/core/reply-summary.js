const NARRATION_PREFIX_RE =
  /^(?:我将(?:对会话|以第三方验收|先|开始|逐一|并行)|首先(?:并行)?(?:获取|读取|查看|检查|搜索|扫描)|现在(?:并行)?(?:获取|读取|查看|检查|搜索)|继续(?:批量)?(?:搜索|读取|核对|查看|检查|获取)|并行(?:搜索|读取|获取|查看)|接下来(?:我将|并行|读取|搜索|查看)|让我先?(?:读取|查看|检查|搜索|获取)|let\s+me\s+(?:read|inspect|check|search|fetch|list)|i\s+will\s+(?:first\s+|now\s+)?(?:inspect|read|check|search|verify)|now\s+(?:reading|checking|searching|inspecting))/i;

const TRUNCATION_CHATTER_RE =
  /(?:内容在约\s*[\d/]+\s*处被截断|文件较大仍被截断|读取在末尾被截断|在.*处被截断|区间未完整可见|需要读取该区间|需要看到\s*\d+\s*行.*完整上下文|需要确认其导出对象完整|the\s+file\s+(?:was|is)\s+truncated)/i;

const TRANSITION_CHATTER_RE =
  /(?:通过并行搜索关键|核心入口、服务器、自检脚本均完整。继续读取|工作区结构完整。现在并行读取|入口与播放器实现完整、规范。继续批量读取)/;

const COLON_LOOKUP_RE =
  /(?:读取|搜索|查看|核对|验证).{0,28}(?:逻辑|片段|标识|上下文|区间|正确性|文件|导出)[：:]\s*$/;

const BOILERPLATE_LINE_RE =
  /^(?:完整验收过程已保存至|验收结果\s*[：:]|查看对应子会话|可在左侧会话树|点击下方|以上开发提示词已整理完毕)/;

const POSITIVE_HEADING_RE =
  /实现|方案|功能|架构|变更|改动|模块|亮点|核心|总结|概览|修复|summary|feature|change|approach|plan|overview/i;

const ISSUE_HEADING_RE = /问题|建议|风险|待修复|缺陷|不足|issue|warning|risk|problem/i;
const CONCLUSION_HEADING_RE = /结论|总结|终验|verdict|conclusion/i;
const PURE_FILE_PATH_RE = /^[\w./\\-]+\.(?:js|mjs|cjs|ts|tsx|jsx|html|css|json|md|py|java|go|rs|vue|yml|yaml)$/i;

function normalizeLineForCheck(line = '') {
  return String(line || '')
    .trim()
    .replace(/^>\s*/, '')
    .replace(/`([^`]+)`/g, '$1')
    .trim();
}

export function isProcessNarrationLine(line = '') {
  const clean = normalizeLineForCheck(line);
  if (!clean) return false;
  if (TRUNCATION_CHATTER_RE.test(clean)) return true;
  if (TRANSITION_CHATTER_RE.test(clean)) return true;
  if (NARRATION_PREFIX_RE.test(clean)) return true;
  if (clean.length <= 130 && COLON_LOOKUP_RE.test(clean)) return true;
  return false;
}

export function splitProcessNarrationAndFinalReply(
  rawContent = '',
  { finalTurnContent = '', intermediateNarration = '' } = {}
) {
  const raw = String(rawContent || '').replace(/\r\n/g, '\n');
  const trimmedFinal = String(finalTurnContent || '').replace(/\r\n/g, '\n').trim();
  const trimmedNarration = String(intermediateNarration || '').replace(/\r\n/g, '\n').trim();

  if (trimmedFinal.length >= 12 && trimmedNarration.length > 0) {
    const lines = trimmedFinal.split('\n');
    let dropIdx = 0;
    const extraNarration = [];
    while (dropIdx < lines.length) {
      const ln = lines[dropIdx];
      if (!ln.trim() || isProcessNarrationLine(ln)) {
        if (ln.trim()) extraNarration.push(ln);
        dropIdx += 1;
        continue;
      }
      break;
    }
    const candidateBody = lines.slice(dropIdx).join('\n').trim();
    const finalBody = candidateBody.length >= 16 ? candidateBody : trimmedFinal;
    const mergedNarration =
      candidateBody.length >= 16 && extraNarration.length > 0
        ? `${trimmedNarration}\n${extraNarration.join('\n')}`.trim()
        : trimmedNarration;
    return {
      finalBody,
      processNarration: mergedNarration,
      hadNarration: true
    };
  }

  const lines = raw.split('\n');
  let splitIdx = 0;
  let narrationCount = 0;
  let sawNoticeOnly = false;
  while (splitIdx < lines.length) {
    const ln = lines[splitIdx];
    const clean = ln.trim();
    if (!clean) {
      splitIdx += 1;
      continue;
    }
    if (/^>\s*\[提示\]/.test(clean)) {
      sawNoticeOnly = true;
      splitIdx += 1;
      continue;
    }
    if (isProcessNarrationLine(clean)) {
      narrationCount += 1;
      splitIdx += 1;
      continue;
    }
    break;
  }

  if (narrationCount > 0 && splitIdx < lines.length) {
    const restText = lines.slice(splitIdx).join('\n').trim();
    const firstRestLine = lines[splitIdx].trim();
    const nextIsHeading = /^#{1,4}\s+\S/.test(firstRestLine);
    if (restText.length >= 18 && (narrationCount >= 2 || nextIsHeading || sawNoticeOnly)) {
      const narrationText = lines
        .slice(0, splitIdx)
        .filter((l) => l.trim())
        .join('\n')
        .trim();
      return {
        finalBody: restText,
        processNarration: narrationText,
        hadNarration: Boolean(narrationText)
      };
    }
  }

  return {
    finalBody: raw.trim(),
    processNarration: '',
    hadNarration: false
  };
}

function cleanBulletText(text = '') {
  return String(text || '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/\s*\[(?:PASS|NEEDS_FIX)\]\s*/gi, '')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/^[-*•]\s*/, '')
    .replace(/^\d+[.、)]\s*/, '')
    .replace(/\s+/g, ' ')
    .replace(/[：:]\s*$/, '')
    .trim();
}

function truncateText(text = '', maxLen = 96) {
  const s = String(text || '').trim();
  if (s.length <= maxLen) return s;
  return `${s.slice(0, Math.max(8, maxLen - 1)).trim()}…`;
}

function dedupeKey(text = '') {
  return String(text || '')
    .toLowerCase()
    .replace(/[\s，。,.！!？?；;:：'"`()（）[\]{}<>《》「」【】*_/-]+/g, '');
}

export function extractKeyBullets(
  text = '',
  { maxBullets = 3, maxItemLen = 90, preferIssues = false } = {}
) {
  const cleanedRaw = String(text || '')
    .replace(/\r\n/g, '\n')
    .replace(/```[\s\S]*?```/g, '\n');

  const lines = cleanedRaw.split('\n');
  let currentHeading = '';
  const candidates = [];

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;

    const headingMatch = trimmed.match(/^#{1,4}\s+(.+)$/);
    if (headingMatch) {
      currentHeading = headingMatch[1].trim();
      continue;
    }

    if (isProcessNarrationLine(trimmed) || BOILERPLATE_LINE_RE.test(trimmed)) {
      continue;
    }

    const bulletMatch = trimmed.match(/^(?:[-*•]|\d+[.、)])\s+(.+)$/);
    if (bulletMatch) {
      const body = cleanBulletText(bulletMatch[1]);
      if (body.length < 8 || PURE_FILE_PATH_RE.test(body)) continue;
      if (isProcessNarrationLine(body) || BOILERPLATE_LINE_RE.test(body)) continue;

      let priority = 10;
      if (POSITIVE_HEADING_RE.test(currentHeading)) priority += 20;
      if (CONCLUSION_HEADING_RE.test(currentHeading)) priority -= 4;
      if (ISSUE_HEADING_RE.test(currentHeading)) {
        priority += preferIssues ? 25 : -12;
      }
      if (/^(?:过程概览|实现方案|关键文件|验收结论|完成状态)/.test(body)) {
        priority += 5;
      }
      candidates.push({ text: body, priority });
    }
  }

  if (candidates.length === 0) {
    for (const rawLine of lines) {
      const trimmed = rawLine.trim();
      if (!trimmed || /^#{1,4}\s+/.test(trimmed)) continue;
      if (isProcessNarrationLine(trimmed) || BOILERPLATE_LINE_RE.test(trimmed)) continue;
      const sentences = trimmed
        .split(/[。！？\n]+/)
        .map((s) => cleanBulletText(s))
        .filter((s) => s.length >= 10 && !PURE_FILE_PATH_RE.test(s) && !isProcessNarrationLine(s));
      for (const s of sentences) {
        candidates.push({ text: s, priority: 5 });
      }
    }
  }

  candidates.sort((a, b) => b.priority - a.priority);

  const out = [];
  const seen = new Set();
  for (const item of candidates) {
    const short = truncateText(item.text, maxItemLen);
    const key = dedupeKey(short);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(short);
    if (out.length >= maxBullets) break;
  }
  return out;
}

export function extractConclusionLine(text = '', { verdict = null, maxLen = 110 } = {}) {
  const cleanedRaw = String(text || '')
    .replace(/\r\n/g, '\n')
    .replace(/```[\s\S]*?```/g, '\n');

  const lines = cleanedRaw.split('\n');
  let inConclusionSection = false;
  let lastSubstantive = '';

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;

    const headingMatch = trimmed.match(/^#{1,4}\s+(.+)$/);
    if (headingMatch) {
      inConclusionSection = CONCLUSION_HEADING_RE.test(headingMatch[1]);
      continue;
    }

    if (isProcessNarrationLine(trimmed) || /^完整验收过程已保存至/.test(trimmed)) continue;

    const resultPrefix = trimmed.match(/^(?:验收结论|验收结果|总结)\s*[：:]\s*(.+)$/);
    if (resultPrefix) {
      const rhs = cleanBulletText(resultPrefix[1])
        .replace(/^(?:通过|需修复|✓\s*通过|⚠\s*需修复)[，。,\s-]*/i, '')
        .trim();
      if (rhs.length >= 6) {
        return truncateText(rhs, maxLen);
      }
      continue;
    }

    const clean = cleanBulletText(trimmed);
    if (clean.length < 8 || PURE_FILE_PATH_RE.test(clean) || isProcessNarrationLine(clean)) continue;
    if (inConclusionSection) {
      return truncateText(clean, maxLen);
    }
    lastSubstantive = clean;
  }

  if (lastSubstantive) {
    return truncateText(lastSubstantive, maxLen);
  }
  if (verdict === 'passed') return '达到任务目标与质量验收标准';
  if (verdict === 'needs_fix') return '存在待修复问题，请进入验收会话查看明细';
  if (verdict === 'failed') return '验收执行异常，请重试验收或检查子会话';
  return '';
}

export function formatCompactTouchedFiles(touchedFiles = [], { maxShow = 4 } = {}) {
  const list = Array.isArray(touchedFiles) ? touchedFiles : [];
  const seen = new Set();
  const paths = [];
  for (const item of list) {
    const raw = typeof item === 'string' ? item : item?.path || '';
    const clean = String(raw || '').trim().replace(/\\/g, '/').replace(/^\.\//, '');
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    paths.push(clean);
  }
  if (paths.length === 0) return '';
  const shown = paths.slice(0, maxShow).map((p) => `\`${p}\``).join('、');
  return paths.length > maxShow ? `${shown} 等共 ${paths.length} 个文件` : shown;
}

export function buildProjectEndSummary({
  title = '',
  goal = '',
  processText = '',
  implementationSources = [],
  reviewText = '',
  touchedFiles = [],
  verdict = null,
  statusText = '',
  preferIssues = false,
  footerHint = '',
  maxBullets = 3
} = {}) {
  const lines = [];
  if (title) {
    lines.push(`### ${String(title).trim()}`);
  }

  const cleanGoal = truncateText(cleanBulletText(goal), 60);
  const cleanProcess = cleanBulletText(processText);
  let overviewLine = '';
  if (cleanGoal && cleanProcess) {
    overviewLine = cleanProcess.includes(cleanGoal)
      ? cleanProcess
      : `围绕「${cleanGoal}」，${cleanProcess}`;
  } else if (cleanProcess) {
    overviewLine = cleanProcess;
  } else if (cleanGoal) {
    overviewLine = `围绕「${cleanGoal}」完成任务链路执行`;
  }
  if (overviewLine) {
    lines.push(`- **过程概览**：${overviewLine}`);
  }

  const normalizedImpl = [];
  for (const src of Array.isArray(implementationSources) ? implementationSources : []) {
    const raw = String(src || '').trim();
    if (!raw) continue;
    const { finalBody } = splitProcessNarrationAndFinalReply(raw);
    if (finalBody) normalizedImpl.push(finalBody);
  }
  const cleanReview = reviewText ? splitProcessNarrationAndFinalReply(reviewText).finalBody : '';

  let bullets = extractKeyBullets(normalizedImpl.join('\n\n'), {
    maxBullets,
    maxItemLen: 90,
    preferIssues
  });
  if (bullets.length === 0 && cleanReview) {
    bullets = extractKeyBullets(cleanReview, {
      maxBullets,
      maxItemLen: 90,
      preferIssues
    });
  }

  if (bullets.length === 1) {
    lines.push(`- **实现方案**：${bullets[0]}`);
  } else if (bullets.length > 1) {
    lines.push('- **实现方案**：');
    for (const b of bullets) {
      lines.push(`  - ${b}`);
    }
  } else {
    lines.push('- **实现方案**：已完成核心功能实现与质量核验（详细实现见对应子会话）');
  }

  const filesLine = formatCompactTouchedFiles(touchedFiles, { maxShow: 4 });
  if (filesLine) {
    lines.push(`- **关键文件**：${filesLine}`);
  }

  if (verdict) {
    const badge = verdict === 'passed' ? '✓ 通过' : verdict === 'needs_fix' ? '⚠ 需修复' : '✕ 异常';
    const reason = extractConclusionLine(cleanReview || normalizedImpl.join('\n'), { verdict, maxLen: 100 });
    lines.push(`- **验收结论**：${badge}${reason ? ` — ${reason}` : ''}`);
  } else if (statusText) {
    lines.push(`- **完成状态**：${cleanBulletText(statusText)}`);
  }

  const body = lines.join('\n');
  const cleanFooter = String(footerHint || '').trim();
  return cleanFooter ? `${body}\n\n${cleanFooter}` : body;
}

export function buildCompactTaskResultSummary(rawContent = '', { maxLen = 200 } = {}) {
  const { finalBody } = splitProcessNarrationAndFinalReply(rawContent);
  const conclusion = extractConclusionLine(finalBody, { maxLen });
  if (conclusion) return conclusion;
  const bullets = extractKeyBullets(finalBody, { maxBullets: 2, maxItemLen: 90 });
  if (bullets.length > 0) {
    return truncateText(bullets.join('；'), maxLen);
  }
  return truncateText(cleanBulletText(finalBody || rawContent), maxLen);
}
