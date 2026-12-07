import test from 'node:test';
import assert from 'node:assert/strict';
import { createRecord, editRecord, validateDraft } from '../js/records.js';
import { buildFlagImagePlan, buildImagePlan } from '../js/image-export.js';

test('daily class-level location passes validation without row, seat, or studentName', () => {
  const draft = {
    campus: 'east',
    module: 'daily',
    date: '2026-12-07',
    grade: 3,
    classNo: 5,
    locationType: 'class',
    row: null,
    seat: null,
    studentName: '',
    slot: 'afternoon',
    reasonCode: 'trash-bin-pm',
    points: 1,
    note: '未套垃圾袋',
  };
  assert.equal(validateDraft(draft).valid, true);
  const record = createRecord(draft);
  assert.equal(record.locationType, 'class');
  assert.equal(record.row, null);
  assert.equal(record.seat, null);
  assert.equal(record.studentName, '');
});

test('daily image plan renders class location, slot tag, note, and wraps long lines inside canvas', () => {
  const record = createRecord({
    campus: 'east',
    module: 'daily',
    date: '2026-12-07',
    grade: 3,
    classNo: 5,
    locationType: 'class',
    slot: 'afternoon',
    reasonCode: 'other',
    points: 2,
    note: '放学后教室后门未锁且窗户未关好，值日生提醒后仍未整理讲台周边杂物',
  });
  const plan = buildImagePlan([record], '2026-12-07');
  const texts = plan.rows.map((row) => row.text);
  const joined = texts.join('');
  assert.ok(joined.includes('[下午检查]'));
  assert.ok(joined.includes('整班/教室'));
  assert.ok(joined.includes('其他情况：放学后教室后门未锁'));
  const entryRows = plan.rows.filter((row) => row.type === 'entry');
  assert.ok(entryRows.length >= 2, 'long daily note should wrap into multiple lines');
  for (const row of plan.rows) {
    const half = (row.text.length * row.size) / (row.align === 'center' ? 2 : 1);
    assert.ok(row.x + half <= plan.width, `${row.text} overflows canvas`);
  }
});

test('flag image plan shows note when present', () => {
  const record = createRecord({
    campus: 'east',
    module: 'flag',
    date: '2026-12-07',
    grade: 1,
    classNo: 2,
    locationType: 'studentNo',
    studentNos: ['5'],
    slot: 'flag',
    reasonCode: 'flag-other',
    points: 1,
    note: '升旗时说话打闹',
  });
  const plan = buildFlagImagePlan([record], '2026-12-07');
  assert.ok(plan.rows.some((row) => row.text.includes('升旗时说话打闹')));
});

test('editRecord updates reasonLabel and updatedAt while keeping id and createdAt', () => {
  const original = createRecord(
    {
      date: '2026-12-07',
      grade: 2,
      classNo: 3,
      locationType: 'seat',
      row: 2,
      seat: 4,
      slot: 'morning',
      reasonCode: 'floor-garbage-am',
      points: 1,
      note: '',
    },
    { now: () => '2026-12-07T01:00:00.000Z', idFactory: () => 'rec-edit-1' },
  );
  const edited = editRecord(
    original,
    {
      ...original,
      locationType: 'class',
      row: null,
      seat: null,
      slot: 'exercise',
      reasonCode: 'fan-light',
      points: 2,
      note: '两台风扇未关',
    },
    { now: () => '2026-12-07T02:00:00.000Z' },
  );
  assert.equal(edited.id, 'rec-edit-1');
  assert.equal(edited.createdAt, '2026-12-07T01:00:00.000Z');
  assert.equal(edited.updatedAt, '2026-12-07T02:00:00.000Z');
  assert.equal(edited.locationType, 'class');
  assert.equal(edited.reasonLabel, '教室内风扇或电灯未关');
  assert.equal(edited.points, 2);
});
