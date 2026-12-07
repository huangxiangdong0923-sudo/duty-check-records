import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_AI_SETTINGS,
  buildScanMessages,
  chatCompletionsUrl,
  extractJsonObject,
  hasAiKey,
  loadAiSettings,
  normalizeScannedItems,
  saveAiSettings,
  scanDutySheet,
  testAiConnection,
} from '../js/vision-ocr.js';
import { getCampus } from '../js/campuses.js';

function memoryStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
  };
}

test('AI settings default to DeepSeek deepseek-flash and round-trip in storage', () => {
  const store = memoryStorage();
  const initial = loadAiSettings(store);
  assert.equal(initial.apiBase, 'https://api.deepseek.com');
  assert.equal(initial.model, 'deepseek-flash');
  assert.equal(hasAiKey(initial), false);

  saveAiSettings({ apiKey: 'sk-test-123', model: 'deepseek-flash' }, store);
  const loaded = loadAiSettings(store);
  assert.equal(hasAiKey(loaded), true);
  assert.equal(loaded.apiKey, 'sk-test-123');
  assert.equal(chatCompletionsUrl(loaded), 'https://api.deepseek.com/chat/completions');
  assert.equal(chatCompletionsUrl({ apiBase: 'https://example.com/v1/' }), 'https://example.com/v1/chat/completions');
  assert.equal(chatCompletionsUrl({ apiBase: 'https://example.com/v1/chat/completions' }), 'https://example.com/v1/chat/completions');
});

test('buildScanMessages includes JSON instruction, campus bounds, and image_url', () => {
  const messages = buildScanMessages({
    moduleId: 'daily',
    campus: getCampus('east'),
    defaultDate: '2026-12-07',
    defaultSlot: 'morning',
    imageDataUrl: 'data:image/jpeg;base64,abc',
  });
  assert.equal(messages.length, 2);
  assert.match(messages[0].content, /JSON/);
  assert.match(messages[0].content, /东校区/);
  assert.match(messages[0].content, /4年级（1-23班）/);
  assert.equal(messages[1].content[1].type, 'image_url');
  assert.equal(messages[1].content[1].image_url.url, 'data:image/jpeg;base64,abc');
});

test('extractJsonObject parses plain JSON and fenced markdown JSON', () => {
  assert.deepEqual(extractJsonObject('{"items":[]}'), { items: [] });
  assert.deepEqual(extractJsonObject('结果如下：\n```json\n{"date":"2026-12-07","items":[]}\n```'), {
    date: '2026-12-07',
    items: [],
  });
  assert.throws(() => extractJsonObject(''), /空内容/);
});

test('normalizeScannedItems aligns daily slot/reason, Chinese grades, and class-level items', () => {
  const result = normalizeScannedItems(
    {
      date: '12月7日',
      items: [
        {
          grade: '三年级',
          classNo: '2班',
          slot: 'afternoon',
          locationType: 'seat',
          row: '3',
          seat: '4',
          reasonCode: 'floor-garbage-am', // 故意给错 am 后缀，应自动转为 pm
          points: 1,
          rawText: '三2班 下午 3排4个 地上有垃圾',
          confidence: 'high',
        },
        {
          grade: 4,
          classNo: 20,
          slot: 'afternoon',
          locationType: 'seat',
          row: null,
          seat: null,
          reasonCode: 'trash-bin-pm', // 公共项无座位应自动转为 class
          points: 1,
          rawText: '四20班 垃圾桶过满',
          confidence: 'high',
        },
        {
          grade: 1,
          classNo: 5,
          slot: 'break',
          locationType: 'student',
          studentName: '小明',
          reasonCode: 'unknown-code',
          rawText: '一5 小明 走廊奔跑打闹',
          confidence: 'medium',
        },
      ],
    },
    { moduleId: 'daily', campus: 'east', defaultDate: '2026-12-07', defaultSlot: 'morning' },
  );

  assert.equal(result.scanDate, '2026-12-07');
  assert.equal(result.items.length, 3);

  assert.equal(result.items[0].draft.grade, 3);
  assert.equal(result.items[0].draft.classNo, 2);
  assert.equal(result.items[0].draft.reasonCode, 'floor-garbage-pm');
  assert.deepEqual(result.items[0].errors, []);

  assert.equal(result.items[1].draft.locationType, 'class');
  assert.equal(result.items[1].draft.row, null);
  assert.deepEqual(result.items[1].errors, []);

  assert.equal(result.items[2].draft.reasonCode, 'corridor-play');
  assert.equal(result.items[2].draft.studentName, '小明');
  assert.deepEqual(result.items[2].errors, []);
});

test('normalizeScannedItems handles flag module studentNos and headcount', () => {
  const result = normalizeScannedItems(
    {
      date: '2026-12-07',
      items: [
        {
          grade: '五年级',
          classNo: 3,
          studentNos: ['12', '3', '7'],
          studentCount: null,
          reasonCode: 'flag-scarf',
          rawText: '五3班 3、7、12号 没戴红领巾',
          confidence: 'high',
        },
        {
          grade: 6,
          classNo: 8,
          studentNos: [],
          studentCount: 4,
          reasonCode: 'flag-shoes',
          rawText: '六8班 4人未穿黑鞋',
          confidence: 'high',
        },
      ],
    },
    { moduleId: 'flag', campus: 'south', defaultDate: '2026-12-07' },
  );

  assert.equal(result.items.length, 2);
  assert.deepEqual(result.items[0].draft.studentNos, ['3', '7', '12']);
  assert.equal(result.items[0].draft.points, 3);
  assert.deepEqual(result.items[0].errors, []);

  assert.equal(result.items[1].draft.studentCount, 4);
  assert.equal(result.items[1].draft.points, 4);
  assert.deepEqual(result.items[1].errors, []);
});

test('scanDutySheet sends DeepSeek json_object payload and maps HTTP errors clearly', async () => {
  let capturedRequest = null;
  const mockFetch = async (url, init) => {
    capturedRequest = { url, init: { ...init, body: JSON.parse(init.body) } };
    return {
      ok: true,
      status: 200,
      async json() {
        return {
          choices: [{
            message: {
              content: JSON.stringify({
                date: '2026-12-07',
                items: [{
                  grade: 2,
                  classNo: 6,
                  slot: 'exercise',
                  locationType: 'class',
                  reasonCode: 'fan-light',
                  points: 1,
                  rawText: '二6 没关电灯',
                  confidence: 'high',
                }],
              }),
            },
          }],
        };
      },
    };
  };

  const out = await scanDutySheet({
    settings: { ...DEFAULT_AI_SETTINGS, apiKey: 'sk-demo' },
    imageDataUrl: 'data:image/jpeg;base64,xyz',
    moduleId: 'daily',
    campus: getCampus('east'),
    defaultDate: '2026-12-07',
    defaultSlot: 'morning',
    fetchImpl: mockFetch,
  });

  assert.equal(capturedRequest.url, 'https://api.deepseek.com/chat/completions');
  assert.equal(capturedRequest.init.body.model, 'deepseek-flash');
  assert.deepEqual(capturedRequest.init.body.response_format, { type: 'json_object' });
  assert.deepEqual(capturedRequest.init.body.thinking, { type: 'disabled' });
  assert.equal(out.items.length, 1);
  assert.equal(out.items[0].draft.reasonCode, 'fan-light');
  assert.equal(out.items[0].draft.locationType, 'class');

  // 当第 1 次 JSON 模式返回空 content 时，自动降级去掉 response_format 重试并成功解析
  let calls = 0;
  const fallbackFetch = async (_url, init) => {
    calls += 1;
    const body = JSON.parse(init.body);
    if (calls === 1) {
      assert.deepEqual(body.response_format, { type: 'json_object' });
      return { ok: true, status: 200, async json() { return { choices: [{ finish_reason: 'stop', message: { content: '   ' } }] }; } };
    }
    assert.equal(body.response_format, undefined);
    return {
      ok: true,
      status: 200,
      async json() {
        return {
          choices: [{
            finish_reason: 'stop',
            message: {
              content: '```json\n{"date":"2026-12-07","items":[{"grade":3,"classNo":1,"slot":"morning","locationType":"seat","row":2,"seat":3,"reasonCode":"floor-garbage-am","points":1,"rawText":"三1 2排3个 地上有纸"}]}\n```',
            },
          }],
        };
      },
    };
  };
  const fallbackOut = await scanDutySheet({
    settings: { ...DEFAULT_AI_SETTINGS, apiKey: 'sk-demo' },
    imageDataUrl: 'data:image/jpeg;base64,xyz',
    moduleId: 'daily',
    campus: getCampus('east'),
    defaultDate: '2026-12-07',
    defaultSlot: 'morning',
    fetchImpl: fallbackFetch,
  });
  assert.equal(calls, 2);
  assert.equal(fallbackOut.items.length, 1);
  assert.equal(fallbackOut.items[0].draft.row, 2);
  assert.equal(fallbackOut.items[0].draft.seat, 3);

  await assert.rejects(
    () => testAiConnection(
      { ...DEFAULT_AI_SETTINGS, apiKey: 'sk-bad' },
      async () => ({ ok: false, status: 402, async json() { return { error: { message: 'Insufficient Balance' } }; } }),
    ),
    /余额不足/,
  );
});
