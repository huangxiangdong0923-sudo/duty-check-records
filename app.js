import { getModule, getSlotsForModule, getReasonsForModule, groundForGrade } from './js/modules.js';
import {
  classCountForGrade,
  createRecord,
  defaultPointsFor,
  editRecord,
  makeId,
  parseStudentNos,
  validateDraft,
} from './js/records.js';
import { loadRecords, saveRecords, createBackup, importBackup, loadTombstones, saveTombstones, addTombstone } from './js/storage.js';
import {
  summarize,
  getTotals,
  summarizeFlag,
  flagItemLocationText,
  formatDailyLocation,
  formatDailyReasonText,
  formatSlotLabel,
} from './js/summary.js';
import { renderSummaryBlob, renderRatingBlob, downloadBlob } from './js/image-export.js';
import { todayIso, lastMondayIso, formatChipDateWithWeekday } from './js/dates.js';
import { DEFAULT_CAMPUS, detectCampusId, filterByCampus, getCampus } from './js/campuses.js';
import { countDays, normalizeRange, rateRange, weekRange } from './js/rating.js';
import { hasSyncToken, loadSyncSettings, saveSyncSettings, syncNow, formatClock } from './js/sync.js';
import {
  DEFAULT_AI_SETTINGS,
  compressImageFile,
  hasAiKey,
  loadAiSettings,
  saveAiSettings,
  scanDutySheet,
  testAiConnection,
} from './js/vision-ocr.js';
import { APP_VERSION, APP_UPDATED_AT } from './js/version.js';

const GRADE_LABELS = ['', '一年级', '二年级', '三年级', '四年级', '五年级', '六年级'];
const CAMPUS = getCampus(detectCampusId());
const APP_NAME = CAMPUS.id === DEFAULT_CAMPUS.id ? '值日检查记录' : `值日检查记录（${CAMPUS.label}）`;

const state = {
  records: loadRecords(),
  tombstones: loadTombstones(),
  syncSettings: loadSyncSettings(),
  aiSettings: loadAiSettings(),
  syncing: false,
  syncError: '',
  scanning: false,
  scanImageDataUrl: '',
  scanDrafts: [],
  editingId: null,
  moduleId: 'daily',
  selectedReasonCode: null,
  pointsDirty: false,
  entryDateTouched: false,
  summaryDateTouched: false,
};

const $ = (id) => document.getElementById(id);

function setMessage(id, text, ok = false) {
  const element = $(id);
  element.textContent = text;
  element.classList.toggle('is-ok', Boolean(ok && text));
}

function currentModule() {
  return getModule(state.moduleId);
}

function moduleOf(record) {
  return record?.module === 'flag' ? 'flag' : 'daily';
}

function campusRecords() {
  return filterByCampus(state.records, CAMPUS.id);
}

function defaultDateFor(moduleId) {
  return moduleId === 'flag' ? lastMondayIso() : todayIso();
}

function classLabel(grade, classNo) {
  return `${GRADE_LABELS[grade] || `${grade}年级`}${classNo}班`;
}

function fillGradeOptions() {
  const select = $('f-grade');
  select.innerHTML = '';
  for (const grade of CAMPUS.grades) {
    const option = document.createElement('option');
    option.value = String(grade);
    option.textContent = GRADE_LABELS[grade];
    select.appendChild(option);
  }
}

function fillClassOptions(selectedClassNo = null) {
  const grade = Number($('f-grade').value || CAMPUS.grades[0]);
  const select = $('f-class');
  select.innerHTML = '';
  const maxClass = classCountForGrade(grade, CAMPUS);
  for (let classNo = 1; classNo <= maxClass; classNo += 1) {
    const option = document.createElement('option');
    option.value = String(classNo);
    option.textContent = `${classNo}班`;
    select.appendChild(option);
  }
  if (selectedClassNo && selectedClassNo >= 1 && selectedClassNo <= maxClass) {
    select.value = String(selectedClassNo);
  }
  updateGroundChip();
}

function fillSlotOptions() {
  const select = $('f-slot');
  select.innerHTML = '';
  for (const slot of getSlotsForModule(state.moduleId)) {
    const option = document.createElement('option');
    option.value = slot.code;
    option.textContent = slot.label;
    select.appendChild(option);
  }
}

function updateGroundChip() {
  const chip = $('ground-chip');
  if (state.moduleId !== 'flag') {
    chip.hidden = true;
    chip.textContent = '';
    return;
  }
  const ground = groundForGrade($('f-grade').value, CAMPUS);
  chip.hidden = false;
  chip.textContent = ground ? `检查地点：${ground.label}（${ground.gradesLabel}）` : '检查地点：未确定';
}

function selectedLocationType() {
  return document.querySelector('input[name="locationType"]:checked')?.value || 'seat';
}

function updateLocationFields() {
  const type = selectedLocationType();
  $('seat-fields').hidden = type !== 'seat';
  $('student-fields').hidden = type !== 'student';
  $('class-location-hint').hidden = type !== 'class';
}

function updateModuleVisibility() {
  const isFlag = state.moduleId === 'flag';
  $('daily-only').hidden = isFlag;
  $('flag-fields').hidden = !isFlag;
  if (isFlag) updateFlagFields();
  document.querySelectorAll('.module').forEach((button) => {
    button.classList.toggle('is-active', button.dataset.module === state.moduleId);
  });
  $('summary-title').textContent = `${currentModule().label}汇总`;
}

function flagMode() {
  return document.querySelector('input[name="flagMode"]:checked')?.value === 'count' ? 'count' : 'studentNos';
}

function updateFlagFields() {
  const isCount = flagMode() === 'count';
  $('flag-student-no-fields').hidden = isCount;
  $('flag-count-fields').hidden = !isCount;
}

function renderReasons() {
  const grid = $('reason-grid');
  grid.innerHTML = '';
  for (const reason of getReasonsForModule(state.moduleId, $('f-slot').value)) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'reason';
    button.textContent = reason.label;
    button.dataset.code = reason.code;
    button.setAttribute('aria-pressed', 'false');
    if (reason.code === state.selectedReasonCode) {
      button.classList.add('is-selected');
      button.setAttribute('aria-pressed', 'true');
    }
    button.addEventListener('click', () => {
      state.selectedReasonCode = reason.code;
      renderReasons();
    });
    grid.appendChild(button);
  }
}

function syncAutoPoints() {
  if (state.pointsDirty) return;
  const isCount = flagMode() === 'count';
  $('f-points').value = String(defaultPointsFor(
    isCount ? '' : $('f-student-nos').value,
    isCount ? $('f-student-count').value : null,
  ));
}

function formDraft() {
  const isFlag = state.moduleId === 'flag';
  const locationType = isFlag ? 'studentNo' : selectedLocationType();
  return {
    campus: CAMPUS.id,
    module: state.moduleId,
    date: $('f-date').value,
    grade: Number($('f-grade').value),
    classNo: Number($('f-class').value),
    locationType,
    row: locationType === 'seat' ? Number($('f-row').value) : null,
    seat: locationType === 'seat' ? Number($('f-seat').value) : null,
    studentName: locationType === 'student' ? $('f-student').value : '',
    studentNos: isFlag && flagMode() === 'studentNos' ? $('f-student-nos').value : [],
    studentCount: isFlag && flagMode() === 'count' ? $('f-student-count').value : null,
    slot: $('f-slot').value,
    reasonCode: state.selectedReasonCode || '',
    points: Number($('f-points').value || 1),
    note: $('f-note').value,
  };
}

function locationText(record) {
  if (record.locationType === 'studentNo') {
    const nos = parseStudentNos(record.studentNos);
    if (nos.length) return `${nos.join('、')} 号`;
    if (Number(record.studentCount) > 0) return `${record.studentCount} 人`;
    return '整班';
  }
  return formatDailyLocation(record);
}

function updateEditBanner() {
  const editing = Boolean(state.editingId);
  $('edit-banner').hidden = !editing;
  $('save-record').textContent = editing ? '保存修改' : '保存记录';
}

function beginEditRecord(record) {
  state.editingId = record.id;
  $('f-date').value = record.date;
  $('f-grade').value = String(record.grade);
  fillClassOptions(record.classNo);
  if (moduleOf(record) === 'flag') {
    const hasCount = Number(record.studentCount) > 0 && !(record.studentNos?.length);
    const radio = document.querySelector(`input[name="flagMode"][value="${hasCount ? 'count' : 'studentNos'}"]`);
    if (radio) radio.checked = true;
    updateFlagFields();
    $('f-student-nos').value = (record.studentNos || []).join(' ');
    $('f-student-count').value = hasCount ? String(record.studentCount) : '';
  } else {
    const loc = ['seat', 'class', 'student'].includes(record.locationType) ? record.locationType : 'seat';
    const radio = document.querySelector(`input[name="locationType"][value="${loc}"]`);
    if (radio) radio.checked = true;
    updateLocationFields();
    $('f-row').value = record.row ?? '';
    $('f-seat').value = record.seat ?? '';
    $('f-student').value = record.studentName || '';
    if (record.slot) $('f-slot').value = record.slot;
  }
  state.selectedReasonCode = record.reasonCode || null;
  renderReasons();
  state.pointsDirty = true;
  $('f-points').value = String(record.points || 1);
  $('f-note').value = record.note || '';
  $('edit-banner-text').textContent = `正在修改：${classLabel(record.grade, record.classNo)} · ${locationText(record)}`;
  updateEditBanner();
  setMessage('entry-message', '');
  $('entry-form').scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function cancelEditRecord() {
  state.editingId = null;
  updateEditBanner();
  resetEntryForm();
  setMessage('entry-message', '');
}

function renderTodayList() {
  const date = $('f-date').value || todayIso();
  const records = campusRecords()
    .filter((record) => record.date === date && moduleOf(record) === state.moduleId)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const list = $('today-list');
  list.innerHTML = '';
  if (!records.length) {
    list.textContent = '这一天还没有扣分记录。';
    return;
  }
  for (const record of records) {
    const item = document.createElement('div');
    item.className = 'record-item';
    const content = document.createElement('span');
    const slotText = moduleOf(record) === 'daily' ? formatSlotLabel(record.slot) : '';
    if (slotText) {
      const slotTag = document.createElement('span');
      slotTag.className = 'slot-tag';
      slotTag.textContent = slotText;
      content.appendChild(slotTag);
    }
    const strong = document.createElement('strong');
    strong.textContent = classLabel(record.grade, record.classNo);
    const reasonText = moduleOf(record) === 'daily'
      ? formatDailyReasonText(record)
      : (record.note ? `${record.reasonLabel}（${record.note}）` : record.reasonLabel);
    const pointsSpan = document.createElement('span');
    pointsSpan.className = 'points';
    pointsSpan.textContent = `-${record.points}分`;
    content.append(
      strong,
      document.createTextNode(` ${locationText(record)} · ${reasonText} · `),
      pointsSpan,
    );

    const actions = document.createElement('div');
    actions.className = 'record-item-actions';

    const editBtn = document.createElement('button');
    editBtn.type = 'button';
    editBtn.textContent = '编辑';
    editBtn.addEventListener('click', () => beginEditRecord(record));

    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'btn-del';
    remove.textContent = '删除';
    remove.addEventListener('click', () => {
      if (!confirm('确定删除这条记录吗？')) return;
      if (state.editingId === record.id) cancelEditRecord();
      state.records = state.records.filter((candidate) => candidate.id !== record.id);
      state.tombstones = saveTombstones(addTombstone(state.tombstones, record.id));
      saveRecords(state.records);
      renderTodayList();
      renderSummary();
      renderRating();
      renderHistory();
      scheduleSync();
    });

    actions.append(editBtn, remove);
    item.append(content, actions);
    list.appendChild(item);
  }
}

function switchTab(tabName) {
  document.querySelectorAll('.tab').forEach((tab) => tab.classList.toggle('is-active', tab.dataset.tab === tabName));
  document.querySelectorAll('.panel').forEach((panel) => panel.classList.toggle('is-active', panel.id === `panel-${tabName}`));
  if (tabName === 'summary') renderSummary();
  if (tabName === 'rating') renderRating();
  if (tabName === 'history') renderHistory();
}

function switchModule(moduleId) {
  state.moduleId = getModule(moduleId).id;
  state.editingId = null;
  state.selectedReasonCode = null;
  state.pointsDirty = false;
  state.scanDrafts = [];
  state.scanImageDataUrl = '';
  $('f-student-nos').value = '';
  $('f-student-count').value = '';
  $('f-points').value = '1';
  fillSlotOptions();
  updateModuleVisibility();
  updateGroundChip();
  updateEditBanner();
  renderReasons();
  if (!state.entryDateTouched) $('f-date').value = defaultDateFor(state.moduleId);
  if (!state.summaryDateTouched) $('summary-date').value = defaultDateFor(state.moduleId);
  renderScanReview();
  renderTodayList();
  renderSummary();
  renderRating();
  renderHistory();
}

function renderFlagClassCard(classGroup) {
  const card = document.createElement('section');
  card.className = 'summary-class';
  const heading = document.createElement('h4');
  heading.textContent = `${classGroup.label}（${classGroup.totalPoints}分）`;
  card.appendChild(heading);
  for (const item of classGroup.items) {
    const line = document.createElement('div');
    line.className = 'summary-entry';
    const text = document.createElement('span');
    const noteText = item.notes?.length ? `（${item.notes.join('；')}）` : '';
    text.textContent = `${item.reasonLabel}${noteText}：${flagItemLocationText(item)}`;
    const points = document.createElement('span');
    points.className = 'points';
    points.textContent = `-${item.points}分`;
    line.append(text, points);
    card.appendChild(line);
  }
  return card;
}

function renderSummary() {
  const date = $('summary-date').value || todayIso();
  const container = $('summary-groups');
  container.innerHTML = '';
  setMessage('summary-message', '');

  if (state.moduleId === 'flag') {
    const { grounds, totals } = summarizeFlag(campusRecords(), date);
    $('summary-total').textContent = totals.entryCount
      ? `当天合计：${totals.totalPoints}分 · ${totals.classCount}个班级 · ${totals.entryCount}条记录`
      : '当天没有扣分记录';
    for (const ground of grounds) {
      const section = document.createElement('section');
      section.className = 'summary-ground';
      const heading = document.createElement('h3');
      heading.textContent = ground.gradesLabel ? `${ground.label}（${ground.gradesLabel}）` : ground.label;
      section.appendChild(heading);
      for (const classGroup of ground.classes) section.appendChild(renderFlagClassCard(classGroup));
      container.appendChild(section);
    }
    return;
  }

  const groups = summarize(campusRecords(), date, 'daily');
  const totals = getTotals(groups);
  $('summary-total').textContent = groups.length
    ? `当天合计：${totals.totalPoints}分 · ${totals.classCount}个班级 · ${totals.entryCount}条记录`
    : '当天没有扣分记录';
  for (const group of groups) {
    const card = document.createElement('section');
    card.className = 'summary-class';
    const heading = document.createElement('h3');
    heading.textContent = `${group.label}（${group.totalPoints}分）`;
    card.appendChild(heading);
    for (const entry of group.entries) {
      const line = document.createElement('div');
      line.className = 'summary-entry';
      const text = document.createElement('span');
      const slotLabel = formatSlotLabel(entry.slot);
      const prefix = slotLabel ? `[${slotLabel}] ` : '';
      text.textContent = `${prefix}${locationText(entry)} · ${formatDailyReasonText(entry)}`;
      const points = document.createElement('span');
      points.className = 'points';
      points.textContent = `-${entry.points}分`;
      line.append(text, points);
      card.appendChild(line);
    }
    container.appendChild(card);
  }
}

async function exportSummaryImage() {
  const date = $('summary-date').value || todayIso();
  const hasRecords = campusRecords().some((record) => record.date === date && moduleOf(record) === state.moduleId);
  if (!hasRecords) {
    setMessage('summary-message', '当天没有扣分记录，暂不能导出图片。');
    return;
  }
  const blob = await renderSummaryBlob(campusRecords(), date, state.moduleId);
  if (!blob) {
    setMessage('summary-message', '图片生成失败，请重试。');
    return;
  }
  downloadBlob(blob, `${date}-${currentModule().imageSuffix}.png`);
  setMessage('summary-message', '图片已生成并开始下载。', true);
}

// 起止日期由老师自己选；不填就默认本周一至周五。
function currentRatingRange() {
  const fallback = weekRange();
  return normalizeRange($('rating-start').value || fallback.start, $('rating-end').value || fallback.end);
}

function syncRatingRangeInputs(range) {
  $('rating-start').value = range.start;
  $('rating-end').value = range.end;
}

function renderRating() {
  const startValue = $('rating-start').value;
  const endValue = $('rating-end').value;
  const rating = rateRange(campusRecords(), CAMPUS, currentRatingRange());
  $('rating-title').textContent = `${CAMPUS.label}星级班级评比`;
  const reversed = Boolean(startValue && endValue && startValue > endValue);
  $('rating-range').textContent = `统计范围：${formatChipDateWithWeekday(rating.range.start)} 至 ${formatChipDateWithWeekday(rating.range.end)}（共 ${countDays(rating.range)} 天）${reversed ? '，起止日期填反了，已自动调换' : ''}`;
  $('rating-total').textContent = `统计范围内共 ${rating.totals.classCount} 个班级 · 合计扣 ${rating.totals.deduction} 分 · ${rating.totals.recordCount} 条检查记录`;
  setMessage('rating-message', '');

  const container = $('rating-groups');
  container.innerHTML = '';
  for (const level of rating.levels) {
    const section = document.createElement('section');
    section.className = `summary-ground rating-level-${level.stars}`;
    const heading = document.createElement('h3');
    heading.textContent = `${level.label}　${level.classes.length} 个`;
    const rule = document.createElement('p');
    rule.className = 'rating-rule';
    rule.textContent = `${level.rule} · ${level.scoreText}`;
    const chips = document.createElement('div');
    chips.className = 'rating-chips';
    if (!level.classes.length) {
      const empty = document.createElement('span');
      empty.className = 'rating-rule';
      empty.textContent = '无';
      chips.appendChild(empty);
    }
    for (const entry of level.classes) {
      const chip = document.createElement('span');
      chip.className = 'rating-chip';
      chip.append(document.createTextNode(entry.label));
      if (level.stars !== 5) {
        const deduction = document.createElement('span');
        deduction.className = 'deduction';
        deduction.textContent = `-${entry.deduction}`;
        chip.appendChild(deduction);
      }
      chips.appendChild(chip);
    }
    section.append(heading, rule, chips);
    container.appendChild(section);
  }
  if (rating.totals.uncheckedCount) {
    const note = document.createElement('p');
    note.className = 'rating-rule';
    note.textContent = `说明：其中 ${rating.totals.uncheckedCount} 个班级在这个范围里还没有检查记录，按未被扣分计为五星。`;
    container.appendChild(note);
  }
}

async function exportRatingImage() {
  const range = currentRatingRange();
  const rating = rateRange(campusRecords(), CAMPUS, range);
  if (!rating.totals.recordCount) {
    setMessage('rating-message', '这个范围里还没有检查记录，暂不能导出图片。');
    return;
  }
  const blob = await renderRatingBlob(campusRecords(), CAMPUS, rating.range);
  if (!blob) {
    setMessage('rating-message', '图片生成失败，请重试。');
    return;
  }
  downloadBlob(blob, `${rating.range.start}-${rating.range.end}-星级班级评比.png`);
  setMessage('rating-message', '图片已生成并开始下载。', true);
}

function renderHistory() {
  const dates = Array.from(new Set(
    campusRecords().filter((record) => moduleOf(record) === state.moduleId).map((record) => record.date),
  )).sort().reverse();
  const container = $('history-list');
  container.innerHTML = '';
  if (!dates.length) {
    container.textContent = '还没有历史记录。';
    return;
  }
  for (const date of dates) {
    const count = campusRecords().filter((record) => record.date === date && moduleOf(record) === state.moduleId).length;
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'record-item';
    button.textContent = `${date}　${count} 条记录`;
    button.addEventListener('click', () => {
      $('summary-date').value = date;
      renderSummary();
      switchTab('summary');
    });
    container.appendChild(button);
  }
}

/* ==================== 拍照识图与待确认清单 ==================== */

function paintAiBadge() {
  const badge = $('scan-goto-settings');
  if (hasAiKey(state.aiSettings)) {
    badge.textContent = `已配置 ${state.aiSettings.model}`;
    badge.className = 'scan-badge is-ready';
  } else {
    badge.textContent = '未配 DeepSeek Key · 点此设置';
    badge.className = 'scan-badge is-missing';
  }
}

function revalidateScanItem(item) {
  item.draft.date = $('scan-date').value || $('f-date').value || defaultDateFor(state.moduleId);
  const res = validateDraft(item.draft);
  item.errors = res.errors;
  return res;
}

function renderScanReview() {
  const review = $('scan-review');
  const list = $('scan-draft-list');
  if (!state.scanDrafts.length) {
    review.hidden = true;
    list.innerHTML = '';
    return;
  }
  review.hidden = false;
  if (state.scanImageDataUrl) {
    $('scan-preview-img').src = state.scanImageDataUrl;
    $('scan-lightbox-img').src = state.scanImageDataUrl;
    $('scan-preview-btn').hidden = false;
  } else {
    $('scan-preview-btn').hidden = true;
  }

  let checkedCount = 0;
  let warnCount = 0;
  list.innerHTML = '';

  for (const [index, item] of state.scanDrafts.entries()) {
    const validation = revalidateScanItem(item);
    if (item.checked) checkedCount += 1;
    const hasError = !validation.valid;
    const hasWarn = !hasError && (Boolean(item.warning) || item.confidence !== 'high');
    if (hasError || hasWarn) warnCount += 1;

    const card = document.createElement('article');
    card.className = 'scan-draft-card';
    if (!item.checked) card.classList.add('is-unchecked');
    else if (hasError) card.classList.add('is-error');
    else if (hasWarn) card.classList.add('is-warn');

    const head = document.createElement('div');
    head.className = 'scan-draft-head';

    const checkLabel = document.createElement('label');
    checkLabel.className = 'scan-check-label';
    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.checked = item.checked;
    checkbox.addEventListener('change', () => {
      item.checked = checkbox.checked;
      renderScanReview();
    });
    const pill = document.createElement('span');
    pill.className = `scan-pill ${hasError ? 'is-error' : hasWarn ? 'is-warn' : 'is-ok'}`;
    pill.textContent = hasError ? '有缺项' : hasWarn ? '建议复核' : '可直接保存';
    checkLabel.append(checkbox, document.createTextNode(`第 ${index + 1} 条`), pill);

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'ghost';
    delBtn.textContent = '移除';
    delBtn.addEventListener('click', () => {
      state.scanDrafts = state.scanDrafts.filter((candidate) => candidate.tempId !== item.tempId);
      renderScanReview();
    });
    head.append(checkLabel, delBtn);
    card.appendChild(head);

    if (item.rawText) {
      const rawP = document.createElement('p');
      rawP.className = 'scan-raw';
      rawP.textContent = `纸单原文：${item.rawText}`;
      card.appendChild(rawP);
    }

    const alertText = hasError ? validation.errors.join('；') : item.warning;
    if (alertText) {
      const warnP = document.createElement('p');
      warnP.className = 'scan-warn-text';
      warnP.textContent = `提示：${alertText}`;
      card.appendChild(warnP);
    }

    const grid = document.createElement('div');
    grid.className = 'scan-grid';

    // 年级
    const gradeLabel = document.createElement('label');
    gradeLabel.textContent = '年级';
    const gradeSelect = document.createElement('select');
    for (const g of CAMPUS.grades) {
      const opt = document.createElement('option');
      opt.value = String(g);
      opt.textContent = GRADE_LABELS[g];
      if (Number(item.draft.grade) === g) opt.selected = true;
      gradeSelect.appendChild(opt);
    }
    gradeSelect.addEventListener('change', () => {
      item.draft.grade = Number(gradeSelect.value);
      const maxC = classCountForGrade(item.draft.grade, CAMPUS);
      if (item.draft.classNo > maxC) item.draft.classNo = 1;
      item.warning = '';
      renderScanReview();
    });
    gradeLabel.appendChild(gradeSelect);

    // 班级
    const classLabelEl = document.createElement('label');
    classLabelEl.textContent = '班级';
    const classSelect = document.createElement('select');
    const maxClass = classCountForGrade(item.draft.grade, CAMPUS);
    for (let c = 1; c <= maxClass; c += 1) {
      const opt = document.createElement('option');
      opt.value = String(c);
      opt.textContent = `${c}班`;
      if (Number(item.draft.classNo) === c) opt.selected = true;
      classSelect.appendChild(opt);
    }
    classSelect.addEventListener('change', () => {
      item.draft.classNo = Number(classSelect.value);
      item.warning = '';
      renderScanReview();
    });
    classLabelEl.appendChild(classSelect);
    grid.append(gradeLabel, classLabelEl);

    if (item.draft.module === 'flag') {
      // 学号与人数
      const nosLabel = document.createElement('label');
      nosLabel.textContent = '学号（留空填人数或整班）';
      const nosInput = document.createElement('input');
      nosInput.type = 'text';
      nosInput.placeholder = '例如：3 7 12';
      nosInput.value = Array.isArray(item.draft.studentNos) ? item.draft.studentNos.join(' ') : String(item.draft.studentNos || '');
      nosInput.addEventListener('change', () => {
        const parsedNos = parseStudentNos(nosInput.value);
        item.draft.studentNos = parsedNos;
        if (parsedNos.length) {
          item.draft.studentCount = null;
          item.draft.points = parsedNos.length;
        }
        renderScanReview();
      });
      nosLabel.appendChild(nosInput);

      const countLabel = document.createElement('label');
      countLabel.textContent = '人数（不知学号时填）';
      const countInput = document.createElement('input');
      countInput.type = 'number';
      countInput.min = '1';
      countInput.max = '99';
      countInput.placeholder = '例如：3';
      countInput.value = item.draft.studentCount ?? '';
      countInput.addEventListener('change', () => {
        const val = countInput.value.trim();
        item.draft.studentCount = val ? Number(val) : null;
        if (item.draft.studentCount > 0) {
          item.draft.studentNos = [];
          item.draft.points = item.draft.studentCount;
        }
        renderScanReview();
      });
      countLabel.appendChild(countInput);
      grid.append(nosLabel, countLabel);
    } else {
      // 检查时间
      const slotLabelEl = document.createElement('label');
      slotLabelEl.textContent = '检查时间';
      const slotSelect = document.createElement('select');
      for (const slot of getSlotsForModule('daily')) {
        const opt = document.createElement('option');
        opt.value = slot.code;
        opt.textContent = slot.label;
        if (item.draft.slot === slot.code) opt.selected = true;
        slotSelect.appendChild(opt);
      }
      slotSelect.addEventListener('change', () => {
        item.draft.slot = slotSelect.value;
        const available = getReasonsForModule('daily', item.draft.slot);
        if (!available.some((r) => r.code === item.draft.reasonCode)) {
          item.draft.reasonCode = available[0]?.code || 'other';
        }
        renderScanReview();
      });
      slotLabelEl.appendChild(slotSelect);

      // 位置方式
      const locLabel = document.createElement('label');
      locLabel.textContent = '位置方式';
      const locSelect = document.createElement('select');
      for (const [val, text] of [['seat', '第几排第几个'], ['class', '整班/教室公共'], ['student', '学生姓名']]) {
        const opt = document.createElement('option');
        opt.value = val;
        opt.textContent = text;
        if (item.draft.locationType === val) opt.selected = true;
        locSelect.appendChild(opt);
      }
      locSelect.addEventListener('change', () => {
        item.draft.locationType = locSelect.value;
        if (locSelect.value === 'class') {
          item.draft.row = null;
          item.draft.seat = null;
          item.draft.studentName = '';
        }
        item.warning = '';
        renderScanReview();
      });
      locLabel.appendChild(locSelect);
      grid.append(slotLabelEl, locLabel);

      if (item.draft.locationType === 'seat') {
        const rowLabel = document.createElement('label');
        rowLabel.textContent = '第几排';
        const rowInput = document.createElement('input');
        rowInput.type = 'number';
        rowInput.min = '1';
        rowInput.value = item.draft.row ?? '';
        rowInput.addEventListener('change', () => {
          item.draft.row = rowInput.value ? Number(rowInput.value) : null;
          item.warning = '';
          renderScanReview();
        });
        rowLabel.appendChild(rowInput);

        const seatLabel = document.createElement('label');
        seatLabel.textContent = '第几个';
        const seatInput = document.createElement('input');
        seatInput.type = 'number';
        seatInput.min = '1';
        seatInput.value = item.draft.seat ?? '';
        seatInput.addEventListener('change', () => {
          item.draft.seat = seatInput.value ? Number(seatInput.value) : null;
          item.warning = '';
          renderScanReview();
        });
        seatLabel.appendChild(seatInput);
        grid.append(rowLabel, seatLabel);
      } else if (item.draft.locationType === 'student') {
        const stuLabel = document.createElement('label');
        stuLabel.className = 'scan-span-2';
        stuLabel.textContent = '学生姓名';
        const stuInput = document.createElement('input');
        stuInput.type = 'text';
        stuInput.maxLength = 20;
        stuInput.value = item.draft.studentName || '';
        stuInput.addEventListener('change', () => {
          item.draft.studentName = stuInput.value.trim();
          item.warning = '';
          renderScanReview();
        });
        stuLabel.appendChild(stuInput);
        grid.appendChild(stuLabel);
      }
    }

    // 扣分原因
    const reasonLabelEl = document.createElement('label');
    reasonLabelEl.className = 'scan-span-2';
    reasonLabelEl.textContent = '扣分原因';
    const reasonSelect = document.createElement('select');
    const availableReasons = getReasonsForModule(item.draft.module, item.draft.slot);
    for (const r of availableReasons) {
      const opt = document.createElement('option');
      opt.value = r.code;
      opt.textContent = r.label;
      if (item.draft.reasonCode === r.code) opt.selected = true;
      reasonSelect.appendChild(opt);
    }
    reasonSelect.addEventListener('change', () => {
      item.draft.reasonCode = reasonSelect.value;
      item.warning = '';
      renderScanReview();
    });
    reasonLabelEl.appendChild(reasonSelect);
    grid.appendChild(reasonLabelEl);

    // 分值 + 备注
    const ptsLabel = document.createElement('label');
    ptsLabel.textContent = '扣分分值';
    const ptsInput = document.createElement('input');
    ptsInput.type = 'number';
    ptsInput.min = '1';
    ptsInput.value = String(item.draft.points || 1);
    ptsInput.addEventListener('change', () => {
      item.draft.points = Number(ptsInput.value || 1);
      renderScanReview();
    });
    ptsLabel.appendChild(ptsInput);

    const noteLabel = document.createElement('label');
    noteLabel.textContent = '备注';
    const noteInput = document.createElement('input');
    noteInput.type = 'text';
    noteInput.maxLength = 80;
    noteInput.placeholder = '选填（其他情况必填）';
    noteInput.value = item.draft.note || '';
    noteInput.addEventListener('change', () => {
      item.draft.note = noteInput.value.trim();
      renderScanReview();
    });
    noteLabel.appendChild(noteInput);
    grid.append(ptsLabel, noteLabel);

    card.appendChild(grid);
    list.appendChild(card);
  }

  $('scan-summary-text').textContent = `共识别 ${state.scanDrafts.length} 条${warnCount ? `（其中 ${warnCount} 条建议复核）` : '（全部格式无误）'}`;
  $('scan-save-all').textContent = `一键保存已勾选（${checkedCount} 条）`;
  $('scan-save-all').disabled = checkedCount === 0;
}

async function handleScanFile(file) {
  if (!file || state.scanning) return;
  if (!hasAiKey(state.aiSettings)) {
    setMessage('scan-status', '还没设置 DeepSeek API Key，点右上角「未配 DeepSeek Key」去粘贴即可使用。');
    return;
  }
  state.scanning = true;
  $('scan-camera-btn').disabled = true;
  $('scan-album-btn').disabled = true;
  setMessage('scan-status', '正在压缩图片并调用 DeepSeek 识别手写扣分单，大约需要 3～10 秒…');
  try {
    const dataUrl = await compressImageFile(file);
    state.scanImageDataUrl = dataUrl;
    const result = await scanDutySheet({
      settings: state.aiSettings,
      imageDataUrl: dataUrl,
      moduleId: state.moduleId,
      campus: CAMPUS,
      defaultDate: $('f-date').value || defaultDateFor(state.moduleId),
      defaultSlot: $('f-slot').value || 'morning',
    });
    if (!result.items.length) {
      setMessage('scan-status', '这张照片里没有识别出明确的扣分记录，请确认画面清晰或换角度重拍。');
      return;
    }
    const targetDate = result.scanDate || $('f-date').value || defaultDateFor(state.moduleId);
    $('scan-date').value = targetDate;
    state.scanDrafts = result.items;
    renderScanReview();
    const noteSuffix = result.summaryNote ? `（${result.summaryNote}）` : '';
    setMessage('scan-status', `识别完成，共抽出 ${result.items.length} 条扣分项${noteSuffix}，请核对后点「一键保存」。`, true);
  } catch (error) {
    setMessage('scan-status', error.message || '识别失败，请重试。');
  } finally {
    state.scanning = false;
    $('scan-camera-btn').disabled = false;
    $('scan-album-btn').disabled = false;
  }
}

function saveAllScannedDrafts() {
  const checkedItems = state.scanDrafts.filter((item) => item.checked);
  if (!checkedItems.length) return;
  const targetDate = $('scan-date').value || $('f-date').value || defaultDateFor(state.moduleId);
  const created = [];
  const remaining = [];
  let failedCount = 0;

  for (const item of state.scanDrafts) {
    if (!item.checked) {
      remaining.push(item);
      continue;
    }
    item.draft.date = targetDate;
    const validation = validateDraft(item.draft);
    if (!validation.valid) {
      failedCount += 1;
      item.errors = validation.errors;
      remaining.push(item);
      continue;
    }
    created.push(createRecord(item.draft));
  }

  if (created.length) {
    state.records = [...created.reverse(), ...state.records];
    saveRecords(state.records);
    $('f-date').value = targetDate;
    state.entryDateTouched = true;
    renderTodayList();
    renderSummary();
    renderRating();
    renderHistory();
    scheduleSync();
  }

  state.scanDrafts = remaining;
  if (!remaining.length) state.scanImageDataUrl = '';
  renderScanReview();

  if (failedCount > 0) {
    setMessage('scan-status', `已保存 ${created.length} 条，另有 ${failedCount} 条有缺项（已红框标出），补全后再点一次保存。`);
  } else {
    setMessage('scan-status', `已一键保存 ${created.length} 条扣分记录！`, true);
  }
}

function addBlankScanDraft() {
  const targetDate = $('scan-date').value || $('f-date').value || defaultDateFor(state.moduleId);
  const isFlag = state.moduleId === 'flag';
  const defaultReason = getReasonsForModule(state.moduleId, $('f-slot').value || 'morning')[0]?.code || 'other';
  const draft = {
    campus: CAMPUS.id,
    module: state.moduleId,
    date: targetDate,
    grade: Number($('f-grade').value || CAMPUS.grades[0]),
    classNo: Number($('f-class').value || 1),
    locationType: isFlag ? 'studentNo' : 'class',
    row: null,
    seat: null,
    studentName: '',
    studentNos: [],
    studentCount: null,
    slot: isFlag ? 'flag' : ($('f-slot').value || 'morning'),
    reasonCode: defaultReason,
    points: 1,
    note: '',
  };
  state.scanDrafts.push({
    tempId: makeId(),
    checked: true,
    draft,
    rawText: '手动补充条目',
    confidence: 'high',
    warning: '',
    errors: [],
  });
  renderScanReview();
}

function exportBackup() {
  const blob = new Blob([JSON.stringify(createBackup(state.records), null, 2)], { type: 'application/json' });
  downloadBlob(blob, `值日检查备份-${todayIso()}.json`);
  setMessage('history-message', '备份文件已生成。', true);
}

async function checkForUpdate() {
  setMessage('history-message', '正在检查更新…');
  try {
    const registration = await navigator.serviceWorker?.getRegistration();
    if (registration) {
      await registration.update();
      await new Promise((resolve) => setTimeout(resolve, 900));
    }
  } catch (error) {
    console.warn('Update check failed', error);
  }
  location.reload();
}

async function importBackupFile(file) {
  const text = await file.text();
  const mode = $('import-mode').value;
  if (mode === 'replace') {
    if (!confirm('覆盖会删除本机现有记录，确定继续吗？')) return;
    const result = importBackup(text, []);
    state.records = result.records;
    saveRecords(state.records);
    setMessage('history-message', `已覆盖导入 ${state.records.length} 条记录。`, true);
  } else {
    const result = importBackup(text, state.records);
    state.records = result.records;
    saveRecords(state.records);
    setMessage('history-message', `合并完成：新增 ${result.added} 条，跳过 ${result.skipped} 条重复记录。`, true);
  }
  renderHistory();
  renderTodayList();
  renderSummary();
  renderRating();
  scheduleSync();
}

let syncTimer = null;

function paintSyncChip() {
  const chip = $('sync-chip');
  chip.hidden = false;
  if (!hasSyncToken(state.syncSettings)) {
    chip.textContent = '云同步：未开启（仅本机）';
    chip.dataset.tone = 'off';
    return;
  }
  if (state.syncing) {
    chip.textContent = '云同步：同步中…';
    chip.dataset.tone = 'busy';
    return;
  }
  if (state.syncError) {
    chip.textContent = '云同步：失败（数据仍在本机）';
    chip.dataset.tone = 'error';
    return;
  }
  const at = formatClock(state.syncSettings.lastSyncedAt);
  chip.textContent = at ? `已同步 ${at}` : '云同步：待首次同步';
  chip.dataset.tone = at ? 'ok' : 'busy';
}

function refreshAfterSync() {
  renderTodayList();
  renderSummary();
  renderRating();
  renderHistory();
}

let syncInFlight = null;

async function performCloudSync({ silent = false } = {}) {
  if (!hasSyncToken(state.syncSettings)) {
    if (!silent) setMessage('sync-status', '还没有粘贴令牌，怎么设置可以问我。');
    paintSyncChip();
    return null;
  }
  state.syncing = true;
  paintSyncChip();
  if (!silent) setMessage('sync-status', '正在同步…');
  try {
    const result = await syncNow({
      settings: state.syncSettings,
      local: { records: state.records, deletedIds: state.tombstones },
    });
    state.tombstones = saveTombstones(result.deletedIds);
    state.records = result.records;
    saveRecords(state.records);
    state.syncSettings = saveSyncSettings({ ...state.syncSettings, lastSyncedAt: new Date().toISOString() });
    state.syncError = '';
    const at = formatClock(state.syncSettings.lastSyncedAt);
    setMessage(
      'sync-status',
      `同步完成（${at}）：本机现有 ${state.records.length} 条记录${result.uploaded ? '，已上传' : ''}。`,
      true,
    );
    if (result.changedLocally) refreshAfterSync();
  } catch (error) {
    state.syncError = error.message;
    setMessage('sync-status', `同步失败：${error.message}`);
    console.warn('Sync failed', error);
  } finally {
    state.syncing = false;
    if (hasSyncToken(state.syncSettings)) paintSyncChip();
  }
}

// 手动点「立即同步」时，如果正好有一次自动同步在跑，等它结束后再同步一次，避免点击没反应。
async function runCloudSync(options = {}) {
  if (syncInFlight) {
    if (options.silent) return syncInFlight;
    setMessage('sync-status', '正在同步，请稍等…');
    await syncInFlight;
    return runCloudSync({ ...options });
  }
  syncInFlight = performCloudSync(options).finally(() => {
    syncInFlight = null;
  });
  return syncInFlight;
}

function scheduleSync(delay = 1500) {
  if (!hasSyncToken(state.syncSettings)) return;
  clearTimeout(syncTimer);
  syncTimer = setTimeout(() => {
    void runCloudSync({ silent: true });
  }, delay);
}

function resetEntryForm() {
  state.selectedReasonCode = null;
  state.pointsDirty = false;
  $('f-row').value = '';
  $('f-seat').value = '';
  $('f-student').value = '';
  $('f-note').value = '';
  $('f-points').value = '1';
  $('f-student-nos').value = '';
  $('f-student-count').value = '';
  renderReasons();
}

function initAiSettingsUi() {
  $('ai-base').value = state.aiSettings.apiBase || DEFAULT_AI_SETTINGS.apiBase;
  $('ai-model').value = state.aiSettings.model || DEFAULT_AI_SETTINGS.model;
  $('ai-key').placeholder = hasAiKey(state.aiSettings)
    ? '已保存密钥（要更换就粘贴新的 sk-...）'
    : '粘贴 DeepSeek API Key（sk-...）';
  paintAiBadge();
}

function initEntry() {
  document.title = APP_NAME;
  $('app-title').textContent = APP_NAME;
  $('app-version').textContent = `当前版本 v${APP_VERSION}（${APP_UPDATED_AT} 更新）。如果看到的界面和电脑不一样，点下面的按钮。`;
  fillGradeOptions();
  fillClassOptions();
  fillSlotOptions();
  $('f-date').value = defaultDateFor(state.moduleId);
  $('summary-date').value = defaultDateFor(state.moduleId);
  syncRatingRangeInputs(weekRange());
  updateLocationFields();
  updateModuleVisibility();
  updateGroundChip();
  updateEditBanner();
  renderReasons();
  renderTodayList();
  initAiSettingsUi();

  document.querySelectorAll('.module').forEach((button) => {
    button.addEventListener('click', () => switchModule(button.dataset.module));
  });
  $('f-grade').addEventListener('change', () => {
    fillClassOptions();
    updateGroundChip();
  });
  $('f-slot').addEventListener('change', () => {
    state.selectedReasonCode = null;
    renderReasons();
  });
  $('f-student-nos').addEventListener('input', syncAutoPoints);
  $('f-student-count').addEventListener('input', syncAutoPoints);
  document.querySelectorAll('input[name="flagMode"]').forEach((input) => input.addEventListener('change', () => {
    updateFlagFields();
    syncAutoPoints();
  }));
  $('f-points').addEventListener('input', () => {
    state.pointsDirty = true;
  });
  document.querySelectorAll('input[name="locationType"]').forEach((input) => input.addEventListener('change', updateLocationFields));
  $('f-date').addEventListener('change', () => {
    state.entryDateTouched = true;
    renderTodayList();
  });
  $('summary-date').addEventListener('change', () => {
    state.summaryDateTouched = true;
    renderSummary();
  });
  $('rating-start').addEventListener('change', renderRating);
  $('rating-end').addEventListener('change', renderRating);
  $('export-image').addEventListener('click', exportSummaryImage);
  $('export-rating').addEventListener('click', exportRatingImage);
  $('export-backup').addEventListener('click', exportBackup);
  $('check-update').addEventListener('click', checkForUpdate);
  $('cancel-edit').addEventListener('click', cancelEditRecord);

  // 拍照识图交互
  $('scan-goto-settings').addEventListener('click', () => {
    switchTab('history');
    $('ai-settings-section').scrollIntoView({ behavior: 'smooth', block: 'start' });
    $('ai-key').focus();
  });
  $('scan-camera-btn').addEventListener('click', () => $('scan-camera-input').click());
  $('scan-album-btn').addEventListener('click', () => $('scan-album-input').click());
  $('scan-camera-input').addEventListener('change', async (event) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (file) await handleScanFile(file);
  });
  $('scan-album-input').addEventListener('change', async (event) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (file) await handleScanFile(file);
  });
  $('scan-date').addEventListener('change', renderScanReview);
  $('scan-save-all').addEventListener('click', saveAllScannedDrafts);
  $('scan-add-blank').addEventListener('click', addBlankScanDraft);
  $('scan-clear').addEventListener('click', () => {
    if (!confirm('确定清空本次识别出的草稿吗？')) return;
    state.scanDrafts = [];
    state.scanImageDataUrl = '';
    renderScanReview();
    setMessage('scan-status', '');
  });
  $('scan-preview-btn').addEventListener('click', () => {
    if (state.scanImageDataUrl) $('scan-lightbox').hidden = false;
  });
  $('scan-lightbox-close').addEventListener('click', () => {
    $('scan-lightbox').hidden = true;
  });
  $('scan-lightbox').addEventListener('click', (event) => {
    if (event.target === $('scan-lightbox')) $('scan-lightbox').hidden = true;
  });

  // DeepSeek API 密钥设置
  $('ai-save').addEventListener('click', async () => {
    const typedKey = $('ai-key').value.trim();
    const apiKey = typedKey || state.aiSettings.apiKey;
    const apiBase = $('ai-base').value.trim() || DEFAULT_AI_SETTINGS.apiBase;
    const model = $('ai-model').value.trim() || DEFAULT_AI_SETTINGS.model;
    if (!apiKey) {
      setMessage('ai-status', '请先粘贴 DeepSeek API Key（sk- 开头）。');
      return;
    }
    state.aiSettings = saveAiSettings({ apiBase, model, apiKey });
    $('ai-key').value = '';
    initAiSettingsUi();
    setMessage('ai-status', '已保存，正在测试 DeepSeek 连接…');
    try {
      const res = await testAiConnection(state.aiSettings);
      setMessage('ai-status', `连接成功！当前视觉模型：${res.model}，现在可以回「录入」页拍照识图了。`, true);
    } catch (error) {
      setMessage('ai-status', `密钥已保存，但连接测试未通过：${error.message}`);
    }
  });
  $('ai-test').addEventListener('click', async () => {
    setMessage('ai-status', '正在测试连接…');
    try {
      const res = await testAiConnection(state.aiSettings);
      setMessage('ai-status', `连接正常！当前模型：${res.model}`, true);
    } catch (error) {
      setMessage('ai-status', error.message);
    }
  });
  $('ai-clear').addEventListener('click', () => {
    if (!confirm('确定清除本机保存的 DeepSeek API Key 吗？')) return;
    state.aiSettings = saveAiSettings({ ...DEFAULT_AI_SETTINGS, apiKey: '' });
    $('ai-key').value = '';
    initAiSettingsUi();
    setMessage('ai-status', '已清除密钥。');
  });

  // GitHub 云同步设置
  $('sync-save').addEventListener('click', async () => {
    const token = $('sync-token').value.trim();
    if (!token) {
      setMessage('sync-status', '请先粘贴 GitHub 令牌。');
      return;
    }
    state.syncSettings = saveSyncSettings({ ...state.syncSettings, token });
    state.syncError = '';
    $('sync-token').value = '';
    $('sync-token').placeholder = '已保存令牌（要更换就粘贴新的）';
    await runCloudSync();
  });
  $('sync-now').addEventListener('click', () => {
    void runCloudSync();
  });
  $('sync-clear').addEventListener('click', () => {
    if (!confirm('清除令牌后这台设备不再自动同步，本机记录仍然保留。确定吗？')) return;
    state.syncSettings = saveSyncSettings({ ...state.syncSettings, token: '', lastSyncedAt: '' });
    state.syncError = '';
    $('sync-token').placeholder = '粘贴 GitHub 令牌';
    setMessage('sync-status', '已清除令牌，本机记录不受影响。');
    paintSyncChip();
  });
  $('import-file').addEventListener('change', async (event) => {
    const file = event.target.files?.[0];
    if (!file) return;
    try {
      await importBackupFile(file);
    } catch (error) {
      setMessage('history-message', error.message);
    } finally {
      event.target.value = '';
    }
  });

  $('entry-form').addEventListener('submit', (event) => {
    event.preventDefault();
    try {
      const draft = formDraft();
      if (state.editingId) {
        const target = state.records.find((record) => record.id === state.editingId);
        if (!target) {
          cancelEditRecord();
          setMessage('entry-message', '原记录已不存在，已退出修改模式。');
          return;
        }
        const updated = editRecord(target, draft);
        state.records = state.records.map((record) => (record.id === updated.id ? updated : record));
        saveRecords(state.records);
        state.editingId = null;
        updateEditBanner();
        setMessage('entry-message', `已更新：${classLabel(updated.grade, updated.classNo)} · ${updated.reasonLabel} · ${locationText(updated)}`, true);
      } else {
        const record = createRecord(draft);
        state.records = [record, ...state.records];
        saveRecords(state.records);
        setMessage('entry-message', `已保存：${classLabel(record.grade, record.classNo)} · ${record.reasonLabel} · ${locationText(record)}`, true);
      }
      resetEntryForm();
      renderTodayList();
      renderSummary();
      renderRating();
      renderHistory();
      scheduleSync();
    } catch (error) {
      setMessage('entry-message', error.message);
    }
  });
  document.querySelectorAll('.tab').forEach((tab) => tab.addEventListener('click', () => switchTab(tab.dataset.tab)));
  if (hasSyncToken(state.syncSettings)) {
    $('sync-token').placeholder = '已保存令牌（要更换就粘贴新的）';
  }
  paintSyncChip();
  scheduleSync(600);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') scheduleSync(400);
  });
  window.addEventListener('online', () => scheduleSync(400));
  renderSummary();
  renderRating();
  renderHistory();
}

initEntry();
export { state, switchTab, switchModule, renderSummary, renderRating, renderHistory, renderTodayList };

if ('serviceWorker' in navigator) {
  // 已经装过 App 的设备：检测到新版本时自动重新加载一次，避免手机上一直看到旧界面。
  const hadController = Boolean(navigator.serviceWorker.controller);
  let reloading = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!hadController || reloading) return;
    reloading = true;
    location.reload();
  });
  window.addEventListener('load', () => {
    const serviceWorkerUrl = new URL('./sw.js', import.meta.url);
    navigator.serviceWorker.register(serviceWorkerUrl).catch((error) => {
      console.warn('Service worker registration failed', error);
    });
  });
}
