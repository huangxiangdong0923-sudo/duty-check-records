// 拍照识图模块：浏览器本地压缩图片后直连 DeepSeek 视觉模型（或兼容 OpenAI 格式的视觉接口），
// 把学生手写扣分纸单解析成待确认的结构化扣分条目。图片仅用于即时识别，不写入本地存储或云同步。
import { getCampus, DEFAULT_CAMPUS } from './campuses.js';
import { FLAG_REASONS, FLAG_SLOT, getReasonForModule } from './modules.js';
import { REASONS, SLOTS } from './reasons.js';
import { defaultPointsFor, makeId, normalizeStudentCount, parseStudentNos, validateDraft } from './records.js';

export const AI_SETTINGS_KEY = 'duty-check-ai-settings-v1';

export const DEFAULT_AI_SETTINGS = Object.freeze({
  apiBase: 'https://api.deepseek.com',
  model: 'deepseek-flash',
  apiKey: '',
});

const CHINESE_GRADE_MAP = {
  一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6,
  '1': 1, '2': 2, '3': 3, '4': 4, '5': 5, '6': 6,
};

const CLASS_LEVEL_REASON_PREFIXES = [
  'trash-bin',
  'cabinet',
  'hygiene-tools',
  'fan-light',
  'flag-late',
  'litter',
  'damage-public',
];

const AM_PM_PAIRS = [
  'floor-garbage',
  'trash-bin',
  'desk-doodle',
  'cabinet',
  'hygiene-tools',
  'bag',
];

export function emptyAiSettings() {
  return { ...DEFAULT_AI_SETTINGS };
}

export function hasAiKey(settings) {
  return Boolean(String(settings?.apiKey || '').trim());
}

export function loadAiSettings(storage = globalThis.localStorage) {
  const raw = storage?.getItem?.(AI_SETTINGS_KEY);
  if (!raw) return emptyAiSettings();
  try {
    const parsed = JSON.parse(raw);
    return {
      apiBase: String(parsed?.apiBase || DEFAULT_AI_SETTINGS.apiBase).trim() || DEFAULT_AI_SETTINGS.apiBase,
      model: String(parsed?.model || DEFAULT_AI_SETTINGS.model).trim() || DEFAULT_AI_SETTINGS.model,
      apiKey: typeof parsed?.apiKey === 'string' ? parsed.apiKey.trim() : '',
    };
  } catch {
    return emptyAiSettings();
  }
}

export function saveAiSettings(settings, storage = globalThis.localStorage) {
  const next = {
    apiBase: String(settings?.apiBase || DEFAULT_AI_SETTINGS.apiBase).trim() || DEFAULT_AI_SETTINGS.apiBase,
    model: String(settings?.model || DEFAULT_AI_SETTINGS.model).trim() || DEFAULT_AI_SETTINGS.model,
    apiKey: String(settings?.apiKey || '').trim(),
  };
  storage?.setItem?.(AI_SETTINGS_KEY, JSON.stringify(next));
  return next;
}

export function isDeepSeekTarget(settings) {
  const base = String(settings?.apiBase || DEFAULT_AI_SETTINGS.apiBase).toLowerCase();
  const model = String(settings?.model || DEFAULT_AI_SETTINGS.model).toLowerCase();
  return base.includes('deepseek.com') || model.startsWith('deepseek');
}

export function chatCompletionsUrl(settings) {
  const raw = String(settings?.apiBase || DEFAULT_AI_SETTINGS.apiBase).trim().replace(/\/+$/, '');
  if (/\/chat\/completions$/i.test(raw)) return raw;
  return `${raw}/chat/completions`;
}

export function describeAiHttpError(status, detail = '') {
  const suffix = detail ? `（${detail.slice(0, 80)}）` : '';
  if (status === 401) return new Error(`API Key 无效或已过期，请检查 DeepSeek 密钥${suffix}`);
  if (status === 402) return new Error(`DeepSeek 账户余额不足，请先前往开放平台充值${suffix}`);
  if (status === 404) return new Error(`接口地址或模型名不存在，DeepSeek 视觉模型请填写 deepseek-flash${suffix}`);
  if (status === 429) return new Error(`请求过于频繁或触发限流，请稍后再试${suffix}`);
  if (status === 400) return new Error(`请求被接口拒绝，请确认所选模型支持图片识别（如 deepseek-flash）${suffix}`);
  return new Error(`识图接口调用失败（HTTP ${status}）${suffix}`);
}

export function parseGradeNumber(raw) {
  if (typeof raw === 'number' && Number.isInteger(raw)) return raw;
  const text = String(raw ?? '').trim();
  const direct = text.match(/[1-6一二三四五六]/);
  return direct ? (CHINESE_GRADE_MAP[direct[0]] ?? null) : null;
}

export function parsePositiveInt(raw) {
  if (typeof raw === 'number' && Number.isInteger(raw) && raw > 0) return raw;
  const match = String(raw ?? '').trim().match(/\d+/);
  if (!match) return null;
  const value = Number(match[0]);
  return Number.isInteger(value) && value > 0 ? value : null;
}

export function normalizeIsoDate(raw, fallbackDate = '') {
  const text = String(raw ?? '').trim();
  if (!text) return '';
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) return text;
  const year = /^\d{4}/.test(fallbackDate) ? fallbackDate.slice(0, 4) : String(new Date().getFullYear());
  const full = text.match(/(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})/);
  if (full) {
    return `${full[1]}-${full[2].padStart(2, '0')}-${full[3].padStart(2, '0')}`;
  }
  const md = text.match(/(\d{1,2})[-/.月](\d{1,2})/);
  if (md) {
    return `${year}-${md[1].padStart(2, '0')}-${md[2].padStart(2, '0')}`;
  }
  return '';
}

function alignSlotAndReason(slot, reasonCode, rawText = '', defaultSlot = 'morning') {
  const validSlots = new Set(SLOTS.map((item) => item.code));
  let nextSlot = validSlots.has(slot) ? slot : '';
  let nextCode = String(reasonCode || '').trim();

  // 如果给了有效的具体原因但时间段缺失，反推时间段
  const matched = REASONS.find((item) => item.code === nextCode);
  if (!nextSlot && matched && matched.slot !== 'any') {
    nextSlot = matched.slot;
  }
  if (!nextSlot) {
    if (/上午|早读|早晨|早上/.test(rawText)) nextSlot = 'morning';
    else if (/下午|午休|午写/.test(rawText)) nextSlot = 'afternoon';
    else if (/眼操|眼保健操/.test(rawText)) nextSlot = 'eye';
    else if (/出操|升旗|大课间|电灯|风扇/.test(rawText)) nextSlot = 'exercise';
    else if (/课间|走廊|栏杆|打闹|追逐|公物/.test(rawText)) nextSlot = 'break';
    else nextSlot = validSlots.has(defaultSlot) ? defaultSlot : 'morning';
  }

  // 如果上午/下午原因后缀和 slot 相反，自动对齐
  for (const prefix of AM_PM_PAIRS) {
    if (nextCode === `${prefix}-am` && nextSlot === 'afternoon') {
      nextCode = `${prefix}-pm`;
    } else if (nextCode === `${prefix}-pm` && nextSlot === 'morning') {
      nextCode = `${prefix}-am`;
    }
  }

  // 如果选出的原因与当前 slot 冲突（且不是 any），优先用该原因所属的 slot
  const afterMatch = REASONS.find((item) => item.code === nextCode);
  if (afterMatch && afterMatch.slot !== 'any' && afterMatch.slot !== nextSlot) {
    nextSlot = afterMatch.slot;
  }

  return { slot: nextSlot, reasonCode: nextCode };
}

function inferDailyReasonCode(rawText, slot) {
  const text = String(rawText || '');
  const suffix = slot === 'afternoon' ? 'pm' : 'am';
  if (/垃圾桶|套袋|过满/.test(text)) return `trash-bin-${suffix}`;
  if (/乱涂|乱画|涂鸦/.test(text)) return `desk-doodle-${suffix}`;
  if (/柜子|置物柜|储物柜/.test(text)) return `cabinet-${suffix}`;
  if (/卫生工具|扫把|扫帚|拖把|簸箕/.test(text)) return `hygiene-tools-${suffix}`;
  if (/书包/.test(text)) return `bag-${suffix}`;
  if (/风扇|电灯|关灯|没关/.test(text)) return 'fan-light';
  if (/升旗.*迟到|无故迟到/.test(text)) return 'flag-late';
  if (/不出操|没出操/.test(text)) return 'absent-exercise';
  if (/留.*教室.*打闹|不适.*打闹/.test(text)) return 'exercise-play';
  if (/栏杆|追逐|打闹|喧哗|打滚|奔跑/.test(text)) return 'corridor-play';
  if (/走廊.*垃圾|公共.*垃圾|乱扔垃圾|扔垃圾/.test(text)) return 'litter';
  if (/损坏公物|破坏公物/.test(text)) return 'damage-public';
  if (/不做眼|没做眼/.test(text)) return 'eye-not-do';
  if (/眼保健操|眼操/.test(text)) return 'eye-not-serious';
  if (/顶撞|挑衅/.test(text)) return 'talk-back';
  if (/班长登记|违反值日细则/.test(text)) return 'rule-violation';
  if (/垃圾|水杯|绳子|纸屑|地面/.test(text)) return `floor-garbage-${suffix}`;
  return 'other';
}

function inferFlagReasonCode(rawText) {
  const text = String(rawText || '');
  if (/红领巾/.test(text)) return 'flag-scarf';
  if (/校服|礼服/.test(text)) return 'flag-uniform';
  if (/黑鞋|鞋子|白鞋|运动鞋/.test(text)) return 'flag-shoes';
  if (/迟到|逗留|留班|没下楼/.test(text)) return 'flag-late-stay';
  return 'flag-other';
}

function isClassLevelReason(code) {
  return CLASS_LEVEL_REASON_PREFIXES.some((prefix) => String(code || '').startsWith(prefix));
}

export function buildScanMessages({
  moduleId = 'daily',
  campus = DEFAULT_CAMPUS,
  defaultDate = '',
  defaultSlot = 'morning',
  imageDataUrl,
}) {
  const activeCampus = getCampus(campus?.id || campus);
  const gradeRangeText = activeCampus.grades
    .map((grade) => `${grade}年级（1-${activeCampus.classCounts[grade]}班）`)
    .join('、');

  if (moduleId === 'flag') {
    const reasonsDoc = FLAG_REASONS.map((r) => `- "${r.code}": ${r.label}`).join('\n');
    const systemPrompt = [
      '你是小学少先队大队部的值日登记录入助手，负责把学生手写的“周一升旗检查”扣分纸单图片识别并提取为严格 JSON 对象。',
      `当前校区：${activeCampus.label}，合法年级与班级范围：${gradeRangeText}。`,
      '合法扣分原因 reasonCode 列表：',
      reasonsDoc,
      '',
      '识别规则：',
      '1. 班级简写（如“三(2)”“3.2”“三2班”“3-2”）转为整数 grade 和 classNo。如果纸单顶部或前一行写了班级，后续紧邻同班条目请自动继承班级。',
      '2. 写了具体学号（如“3、7、12号”或“5号”）填 studentNos 字符串数组（如 ["3","7","12"]），studentCount 填 null，points 默认等于学号个数。',
      '3. 只写了人数没写学号（如“未戴红领巾 3人”）填 studentNos: []，studentCount: 3，points 默认等于人数。',
      '4. 整班问题（无学号也无人数）填 studentNos: []，studentCount: null，points 默认 1。',
      '5. 若纸单写了日期（如“12月7日”或“12.7”），填到顶层 date（YYYY-MM-DD，年份默认取今天年份）；没写填 ""。',
      '6. 不要编造纸单上没有的记录；字迹不清、涂改或不确定时，在 warning 中写简短提醒并将 confidence 设为 "low" 或 "medium"。',
      '7. 必须严格输出合法 JSON 对象，示例：',
      JSON.stringify({
        date: defaultDate || '2026-12-07',
        summaryNote: '',
        items: [
          {
            grade: 3,
            classNo: 2,
            studentNos: ['3', '7'],
            studentCount: null,
            reasonCode: 'flag-scarf',
            points: 2,
            note: '',
            rawText: '三2班 3号7号 没戴红领巾',
            confidence: 'high',
            warning: '',
          },
        ],
      }, null, 2),
    ].join('\n');

    return [
      { role: 'system', content: systemPrompt },
      {
        role: 'user',
        content: [
          {
            type: 'text',
            text: `请识别这张周一升旗检查纸单上的所有扣分条目，按上述 JSON 格式返回。当前默认日期为 ${defaultDate || '今天'}。`,
          },
          {
            type: 'image_url',
            image_url: { url: imageDataUrl, detail: 'high' },
          },
        ],
      },
    ];
  }

  const slotsDoc = SLOTS.map((s) => `- "${s.code}": ${s.label}`).join('\n');
  const reasonsDoc = REASONS.map((r) => `- "${r.code}" (slot=${r.slot}): ${r.label}`).join('\n');
  const systemPrompt = [
    '你是小学少先队大队部的值日登记录入助手，负责把学生手写的“日常值日检查”扣分纸单图片识别并提取为严格 JSON 对象。',
    `当前校区：${activeCampus.label}，合法年级与班级范围：${gradeRangeText}。`,
    '',
    '合法检查时间 slot 列表：',
    slotsDoc,
    '',
    '合法扣分原因 reasonCode 列表（注意上午用 -am，下午用 -pm）：',
    reasonsDoc,
    '',
    '识别规则：',
    '1. 班级简写（如“三(2)”“3.2”“三2”“3年级2班”）转为整数 grade 和 classNo。如果纸单顶部写明年级/班级或同一班级有多条记录，请自动向下继承。',
    '2. 位置类型 locationType 三选一：',
    '   - 写了排和座（如“第3排第4个”“3排4个”“3-4”“3组4号”）→ locationType: "seat", row: 3, seat: 4, studentName: ""；',
    '   - 写了具体学生姓名 → locationType: "student", studentName: "姓名", row: null, seat: null；',
    '   - 没写座位和姓名，或属于教室公共/全班项（如垃圾桶、卫生工具、风扇电灯、柜子等）→ locationType: "class", row: null, seat: null, studentName: ""。',
    `3. 检查时间 slot：根据纸单文字判断（上午/早→morning，下午/午→afternoon，出操/升旗/风扇灯→exercise，课间/走廊→break，眼操→eye）；若纸单未写时间段，默认填 "${defaultSlot}"。`,
    '4. 扣分原因 reasonCode 必须从上述列表选取最匹配的一项；若纸单内容不在标准项中，选 "other" 并把具体扣分情况写入 note。',
    '5. 分值 points 若纸单未注明，默认填 1。',
    '6. 若纸单写了日期（如“12月7日”或“12.7”），填到顶层 date（YYYY-MM-DD）；没写填 ""。',
    '7. 不要编造纸单上没有的条目；字迹模糊、有涂改、班级或位置缺失时，把 confidence 设为 "medium" 或 "low"，并在 warning 中简短提示老师复核。',
    '8. 必须严格输出合法 JSON 对象，示例：',
    JSON.stringify({
      date: defaultDate || '2026-12-07',
      summaryNote: '',
      items: [
        {
          grade: 3,
          classNo: 2,
          slot: 'morning',
          locationType: 'seat',
          row: 3,
          seat: 4,
          studentName: '',
          reasonCode: 'floor-garbage-am',
          points: 1,
          note: '',
          rawText: '三2班 3排4个 地上有纸团',
          confidence: 'high',
          warning: '',
        },
        {
          grade: 3,
          classNo: 2,
          slot: 'afternoon',
          locationType: 'class',
          row: null,
          seat: null,
          studentName: '',
          reasonCode: 'trash-bin-pm',
          points: 1,
          note: '',
          rawText: '下午 垃圾桶未套袋',
          confidence: 'high',
          warning: '',
        },
      ],
    }, null, 2),
  ].join('\n');

  return [
    { role: 'system', content: systemPrompt },
    {
      role: 'user',
      content: [
        {
          type: 'text',
          text: `请识别这张日常值日检查纸单上的所有扣分条目，按上述 JSON 格式返回。当前默认日期为 ${defaultDate || '今天'}，默认检查时间段为 ${defaultSlot}。`,
        },
        {
          type: 'image_url',
          image_url: { url: imageDataUrl, detail: 'high' },
        },
      ],
    },
  ];
}

export function extractJsonObject(rawText) {
  const text = String(rawText || '').trim();
  if (!text) throw new Error('识图模型返回了空内容，请换一张更清晰的照片重试');
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : text;
  try {
    return JSON.parse(candidate);
  } catch {
    const start = candidate.indexOf('{');
    const end = candidate.lastIndexOf('}');
    if (start !== -1 && end > start) {
      return JSON.parse(candidate.slice(start, end + 1));
    }
    throw new Error('识图结果不是有效的 JSON 格式，请重试');
  }
}

export function normalizeScannedItems(parsed, context = {}) {
  const moduleId = context.moduleId === 'flag' ? 'flag' : 'daily';
  const campus = getCampus(context.campus?.id || context.campus || DEFAULT_CAMPUS.id);
  const fallbackDate = context.defaultDate || '';
  const defaultSlot = context.defaultSlot || 'morning';
  const scanDate = normalizeIsoDate(parsed?.date, fallbackDate) || fallbackDate;
  const summaryNote = String(parsed?.summaryNote || '').trim();
  const rawItems = Array.isArray(parsed?.items) ? parsed.items : [];

  const items = rawItems.map((raw) => {
    const rawText = String(raw?.rawText || '').trim();
    const warnings = [];
    if (raw?.warning) warnings.push(String(raw.warning).trim());

    let grade = parseGradeNumber(raw?.grade);
    if (!campus.grades.includes(grade)) {
      grade = campus.grades[0];
      warnings.push('年级未识别清，请确认');
    }

    const maxClass = campus.classCounts[grade] || 18;
    let classNo = parsePositiveInt(raw?.classNo);
    if (!classNo || classNo > maxClass) {
      classNo = 1;
      warnings.push('班级未识别清，请确认');
    }

    let confidence = ['high', 'medium', 'low'].includes(raw?.confidence) ? raw.confidence : 'medium';

    if (moduleId === 'flag') {
      const studentNos = parseStudentNos(raw?.studentNos);
      let studentCount = studentNos.length ? null : normalizeStudentCount(raw?.studentCount);
      let reasonCode = String(raw?.reasonCode || '').trim();
      if (!getReasonForModule('flag', reasonCode)) {
        reasonCode = inferFlagReasonCode(`${rawText} ${raw?.note || ''}`);
        if (reasonCode === 'flag-other') warnings.push('未匹配到固定项，已归为其他情况');
      }
      let note = String(raw?.note || '').trim();
      if (reasonCode === 'flag-other' && !note && rawText) {
        note = rawText.slice(0, 80);
      }
      const parsedPoints = parsePositiveInt(raw?.points);
      const points = parsedPoints || defaultPointsFor(studentNos, studentCount);

      const draft = {
        campus: campus.id,
        module: 'flag',
        date: scanDate,
        grade,
        classNo,
        locationType: 'studentNo',
        row: null,
        seat: null,
        studentName: '',
        studentNos,
        studentCount,
        slot: FLAG_SLOT.code,
        reasonCode,
        points,
        note,
      };
      const validation = validateDraft(draft);
      if (!validation.valid) {
        confidence = 'low';
        warnings.push(...validation.errors);
      }
      return {
        tempId: makeId(),
        checked: true,
        draft,
        rawText,
        confidence: warnings.length && confidence === 'high' ? 'medium' : confidence,
        warning: Array.from(new Set(warnings.filter(Boolean))).join('；'),
        errors: validation.errors,
      };
    }

    // daily 模式
    const aligned = alignSlotAndReason(raw?.slot, raw?.reasonCode, `${rawText} ${raw?.note || ''}`, defaultSlot);
    let slot = aligned.slot;
    let reasonCode = aligned.reasonCode;
    if (!getReasonForModule('daily', reasonCode)) {
      reasonCode = inferDailyReasonCode(`${rawText} ${raw?.note || ''}`, slot);
      const reAligned = alignSlotAndReason(slot, reasonCode, rawText, defaultSlot);
      slot = reAligned.slot;
      reasonCode = reAligned.reasonCode;
      if (reasonCode === 'other') warnings.push('未匹配到标准项，已归为其他情况');
    }

    let row = parsePositiveInt(raw?.row);
    let seat = parsePositiveInt(raw?.seat);
    let studentName = String(raw?.studentName || '').trim();
    let locationType = ['seat', 'student', 'class'].includes(raw?.locationType) ? raw.locationType : '';

    if (!locationType) {
      if (row && seat) locationType = 'seat';
      else if (studentName) locationType = 'student';
      else locationType = 'class';
    }
    if (locationType === 'seat' && (!row || !seat)) {
      if (studentName) {
        locationType = 'student';
      } else if (isClassLevelReason(reasonCode)) {
        locationType = 'class';
        row = null;
        seat = null;
      } else {
        warnings.push('座位排/号不完整，请补全或改为整班');
      }
    }
    if (locationType === 'student' && !studentName) {
      if (row && seat) locationType = 'seat';
      else {
        locationType = 'class';
        warnings.push('未识别到姓名，已暂设为整班/教室');
      }
    }
    if (locationType === 'class') {
      row = null;
      seat = null;
      studentName = '';
    }

    let note = String(raw?.note || '').trim();
    if (reasonCode === 'other' && !note && rawText) {
      note = rawText.slice(0, 80);
    }
    const points = parsePositiveInt(raw?.points) || 1;

    const draft = {
      campus: campus.id,
      module: 'daily',
      date: scanDate,
      grade,
      classNo,
      locationType,
      row,
      seat,
      studentName,
      studentNos: [],
      studentCount: null,
      slot,
      reasonCode,
      points,
      note,
    };
    const validation = validateDraft(draft);
    if (!validation.valid) {
      confidence = 'low';
      warnings.push(...validation.errors);
    }

    return {
      tempId: makeId(),
      checked: true,
      draft,
      rawText,
      confidence: warnings.length && confidence === 'high' ? 'medium' : confidence,
      warning: Array.from(new Set(warnings.filter(Boolean))).join('；'),
      errors: validation.errors,
    };
  });

  return { scanDate, summaryNote, items };
}

export async function compressImageFile(file, { maxSide = 1600, quality = 0.85 } = {}) {
  if (!file) throw new Error('未选择图片文件');
  const objectUrl = URL.createObjectURL(file);
  try {
    const img = await new Promise((resolve, reject) => {
      const image = new Image();
      image.onload = () => resolve(image);
      image.onerror = () => reject(new Error('无法读取这张图片，请重新拍照或换一张图片'));
      image.src = objectUrl;
    });
    const naturalW = img.naturalWidth || img.width;
    const naturalH = img.naturalHeight || img.height;
    const scale = Math.min(1, maxSide / Math.max(naturalW, naturalH, 1));
    const width = Math.max(1, Math.round(naturalW * scale));
    const height = Math.max(1, Math.round(naturalH * scale));
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, width, height);
    ctx.drawImage(img, 0, 0, width, height);
    return canvas.toDataURL('image/jpeg', quality);
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

export async function testAiConnection(settings, fetchImpl = globalThis.fetch) {
  if (!hasAiKey(settings)) throw new Error('请先填写 DeepSeek API Key');
  const payload = {
    model: settings.model || DEFAULT_AI_SETTINGS.model,
    messages: [{ role: 'user', content: '请只回复 OK' }],
    max_tokens: 32,
    temperature: 0,
  };
  if (isDeepSeekTarget(settings)) {
    payload.thinking = { type: 'disabled' };
  }
  let response;
  try {
    response = await fetchImpl(chatCompletionsUrl(settings), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${settings.apiKey.trim()}`,
      },
      body: JSON.stringify(payload),
    });
  } catch (error) {
    throw new Error(`无法连接识图接口（网络异常或跨域受限）：${error?.message || '请检查网络'}`);
  }
  if (!response.ok) {
    let detail = '';
    try {
      const errBody = await response.json();
      detail = errBody?.error?.message || '';
    } catch {}
    throw describeAiHttpError(response.status, detail);
  }
  const data = await response.json();
  return { ok: true, model: data?.model || settings.model || DEFAULT_AI_SETTINGS.model };
}

async function requestVisionCompletion({ settings, messages, useJsonFormat, disableThinking, fetchImpl }) {
  const payload = {
    model: settings.model || DEFAULT_AI_SETTINGS.model,
    messages,
    temperature: 0.1,
    max_tokens: 8192,
  };
  if (useJsonFormat) {
    payload.response_format = { type: 'json_object' };
  }
  if (disableThinking && isDeepSeekTarget(settings)) {
    // deepseek-flash 默认开启高强度思考模式，容易把输出预算耗在 reasoning_content 导致 content 为空；
    // 纸单识图关闭思考模式既更快更省，也能避免 JSON 模式下返回空串。
    payload.thinking = { type: 'disabled' };
  }

  let response;
  try {
    response = await fetchImpl(chatCompletionsUrl(settings), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${settings.apiKey.trim()}`,
      },
      body: JSON.stringify(payload),
    });
  } catch (error) {
    throw new Error(`网络请求失败，请检查网络连接：${error?.message || '请求中断'}`);
  }

  if (!response.ok) {
    let detail = '';
    try {
      const errBody = await response.json();
      detail = errBody?.error?.message || '';
    } catch {}
    const err = describeAiHttpError(response.status, detail);
    err.httpStatus = response.status;
    err.detail = detail;
    throw err;
  }

  const data = await response.json();
  const choice = data?.choices?.[0];
  const content = String(choice?.message?.content || '').trim();
  const reasoning = String(choice?.message?.reasoning_content || '').trim();
  const finishReason = choice?.finish_reason || '';
  return { content, reasoning, finishReason };
}

export async function scanDutySheet({
  settings,
  imageDataUrl,
  moduleId = 'daily',
  campus = DEFAULT_CAMPUS,
  defaultDate = '',
  defaultSlot = 'morning',
  fetchImpl = globalThis.fetch,
}) {
  if (!hasAiKey(settings)) throw new Error('请先在「历史与备份 → 拍照识图设置」里粘贴 DeepSeek API Key');
  if (!imageDataUrl) throw new Error('缺少图片数据，请重新拍照');

  const messages = buildScanMessages({ moduleId, campus, defaultDate, defaultSlot, imageDataUrl });

  // 第 1 次：关闭思考 + JSON 模式（最快最稳）；如果遇到接口不认 thinking 参数或 JSON 过滤返回空内容，自动降级重试。
  const attempts = [
    { useJsonFormat: true, disableThinking: true },
    { useJsonFormat: false, disableThinking: true },
    { useJsonFormat: false, disableThinking: false },
  ];

  let lastFinishReason = '';
  let lastError = null;
  for (const attempt of attempts) {
    try {
      const { content, reasoning, finishReason } = await requestVisionCompletion({
        settings,
        messages,
        useJsonFormat: attempt.useJsonFormat,
        disableThinking: attempt.disableThinking,
        fetchImpl,
      });
      lastFinishReason = finishReason;
      if (content) {
        const parsed = extractJsonObject(content);
        return normalizeScannedItems(parsed, { moduleId, campus, defaultDate, defaultSlot });
      }
      // 极端情况：模型把 JSON 写进了 reasoning_content
      if (reasoning && reasoning.includes('{') && reasoning.includes('"items"')) {
        try {
          const parsed = extractJsonObject(reasoning);
          return normalizeScannedItems(parsed, { moduleId, campus, defaultDate, defaultSlot });
        } catch {}
      }
    } catch (error) {
      lastError = error;
      // 鉴权/余额/限流类错误无需无意义重试，直接报错
      if ([401, 402, 404, 429].includes(error?.httpStatus)) throw error;
      // 400（例如第三方中转不接受 thinking 或 response_format）继续尝试下一档降级参数
      if (error?.httpStatus === 400) continue;
      throw error;
    }
  }

  if (lastError) throw lastError;
  const reasonTip = lastFinishReason ? `（结束状态：${lastFinishReason}）` : '';
  throw new Error(`识图模型连续返回空内容${reasonTip}。请确认所用模型支持图片识别（DeepSeek 请填 deepseek-flash），或重新对焦拍清晰后再试。`);
}
