const ANALYSIS_INTENT = /(?:检查.{0,32}(?:项目|工作区|文件|代码)|(?:理解|了解|梳理|分析).{0,28}(?:项目|代码|结构|业务流程)|项目上下文|只读分析|只读检查|只读审查)/i;
const EXPLICIT_READ_ONLY = /(?:本次(?:任务|工作|阶段)?[^。；\n]{0,24}只读|严格只读|只读(?:分析|检查|审查|阅读)|仅(?:限于)?(?:检查|阅读|分析|理解)|先不用动|先不(?:修改|动手|改动)|暂不(?:修改|动手|改动)|不得.{0,8}(?:修改|创建|删除|写入|编码)|不要.{0,8}(?:修改|创建|删除|写入|编码)|禁止.{0,8}(?:修改|创建|删除|写入|编码))/i;
const WRITE_ACTION = /(?:开始|立即|现在|请|帮我|直接|继续|着手).{0,16}(?:修改|修复|实现|开发|补全|创建|编写|重构|新增|添加|完善)/i;
const NEGATED_WRITE = /(?:不要|不得|禁止|无需|不需要|先不|暂不|不必).{0,12}(?:修改|修复|实现|开发|补全|创建|编写|重构|新增|添加|完善)/i;

/**
 * Only short-circuit orchestration when the request clearly asks for a read-only
 * project analysis. A request that also asks for an implementation still follows
 * the normal plan/worker/review pipeline.
 */
export function isReadOnlyAnalysisRequest(prompt = '') {
  const text = String(prompt || '').trim();
  if (!text || !ANALYSIS_INTENT.test(text) || !EXPLICIT_READ_ONLY.test(text)) return false;

  const actionableSentences = text
    .split(/[。；\n]+/)
    .filter((sentence) => sentence.trim() && !NEGATED_WRITE.test(sentence));
  return !actionableSentences.some((sentence) => WRITE_ACTION.test(sentence));
}

const CLARIFY_ONE_BY_ONE = /(?:一次一问|每次(?:只|仅)?问[一1]个问题|逐个提问|逐一提问|一个一个问)/i;
const CLARIFY_GATE_INTENT = /(?:先(?:向我)?提问|先问(?:我|清楚)|提问(?:确认|澄清)|问清楚后再|弄清楚后再|确保.{0,24}把握.{0,20}(?:理解|明白|明确|了解).{0,16}(?:再|后)|(?:理解|了解|确认|澄清)(?:了)?(?:我的)?需求.{0,12}(?:后再|再)(?:动手|开发|实现|编码|写|规划)|先(?:别|不要|不用)(?:急着)?(?:动手|写代码|编码|规划)|不要直接(?:动手|写代码|编码|输出?规划)|一次一问)/i;
const PROCEED_CLAUSE = '(?:可以(?:动手|开始|开发|写|实现|规划|执行)(?:了|吧)?|直接(?:动手|开始|开发|写|实现|规划|执行)(?:吧|了)?|开始(?:动手|开发|实现|编码|写代码|规划)(?:吧|了)?|不用(?:再)?问了|(?:信息|需求)(?:已经)?够了|go ahead|proceed|start now|build it)';
const PROCEED_AFTER_CLARIFY = new RegExp(
  `^(?:(?:好的|好|行|ok|收到|可以|没问题|嗯|那|那就)[，,。！!\\s]*)*(?:${PROCEED_CLAUSE}(?:[，,。！!\\s]+${PROCEED_CLAUSE})*)[。！!\\s]*$`,
  'i'
);

export function isOneQuestionAtATimeRequest(prompt = '') {
  return CLARIFY_ONE_BY_ONE.test(String(prompt || '').trim());
}

export function isClarificationFirstRequest(prompt = '') {
  const text = String(prompt || '').trim();
  if (!text) return false;
  return CLARIFY_GATE_INTENT.test(text) || CLARIFY_ONE_BY_ONE.test(text);
}

export function isProceedAfterClarificationRequest(prompt = '') {
  const text = String(prompt || '').trim();
  if (!text) return false;
  return PROCEED_AFTER_CLARIFY.test(text);
}

const RESUME_HEAD = '(?:继续(?:刚才(?:的)?(?:进度|任务|开发|代码))?|继续(?:执行|做|写|完成|推进|吧)|接着(?:刚才)?(?:做|写|执行|完成|吧)?|恢复执行|从(?:刚才|上次)(?:继续|接着)|resume|continue)';
const RESUME_INTERRUPTED_RE = new RegExp(`^${RESUME_HEAD}(?:[\\s，,。！!：:]+.*)?$`, 'i');
const RESUME_STRIP_RE = new RegExp(`^${RESUME_HEAD}[\\s，,。！!：:]*`, 'i');

export function isResumeInterruptedTaskRequest(prompt = '') {
  const text = String(prompt || '').trim();
  if (!text || text.length > 240) return false;
  return RESUME_INTERRUPTED_RE.test(text);
}

export function extractResumeNote(prompt = '') {
  const text = String(prompt || '').trim();
  if (!text) return '';
  return text.replace(RESUME_STRIP_RE, '').trim();
}
