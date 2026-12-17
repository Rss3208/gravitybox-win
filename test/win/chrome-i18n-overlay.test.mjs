import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  buildUpstreamI18nDictionary,
  extractUiStringsFromI18nCatalog,
  fetchI18nCatalogFromOrigin,
  hasChromeI18nCatalog,
  isVerifiedBundleHash,
  mergeExtractedUiStrings,
} from '../../dist/bundle.js';
import { loadDictionaryLayers } from '../../dist/dictionary.js';
import { UpstreamI18nOverlayStore } from '../../dist/upstream-i18n-overlay.js';
import { createWinTestSandbox } from './helpers.mjs';

test('U-012: 2.41.1 chrome.i18n 检测、提取、合并与官方英中映射表合成', () => {
  assert.equal(hasChromeI18nCatalog('const s = chrome.i18n.getMessage("1001");'), true);
  assert.equal(hasChromeI18nCatalog('const s = "Hello";'), false);
  assert.equal(
    isVerifiedBundleHash('2.41.1', '2247c7df07f9863acd02d892f42d6f7510dca8bd547743c2d544a5f427185565'),
    true,
  );
  assert.equal(
    isVerifiedBundleHash('2.39.0', 'e7d4992fa2388334a410049d29fc81c5bde46bfb22c9da3bbec53568c87b51a0'),
    true,
  );

  const enJson = JSON.stringify({
    '1': { message: 'Open Settings' },
    '2': { message: 'Hello $NAME$' },
    '3': { message: 'Untranslated Label' },
    '4': { message: 'Close Window' },
  });
  const zhJson = JSON.stringify({
    '1': { message: '打开设置' },
    '2': { message: '你好 $NAME$' },
    '3': { message: 'Untranslated Label' },
    '4': { message: '关闭窗口' },
  });

  const extracted = extractUiStringsFromI18nCatalog(enJson);
  assert.ok(extracted.some(e => e.text === 'Open Settings' && e.kinds.includes('catalog')));
  assert.ok(extracted.some(e => e.text === 'Hello ${NAME}' && e.kinds.includes('template')));

  const merged = mergeExtractedUiStrings([{ text: 'Open Settings', kinds: ['button'], count: 2 }], extracted);
  const openEntry = merged.find(e => e.text === 'Open Settings');
  assert.deepEqual(openEntry.kinds, ['button', 'catalog']);
  assert.equal(openEntry.count, 3);

  const dict = buildUpstreamI18nDictionary(enJson, zhJson);
  assert.equal(dict['Open Settings'], '打开设置');
  assert.equal(dict['Close Window'], '关闭窗口');
  assert.equal(dict['Hello $NAME$'], undefined, '动态占位符消息应交给既有模板规则');
  assert.equal(dict['Untranslated Label'], undefined, '未译英文原串不得污染叠加表');
});

test('U-012: ADR-UPG-005 严格四层词典优先级 base.json < upstream overlay < win32.json < 个人覆盖.json', async (t) => {
  const sandbox = await createWinTestSandbox('gb-i18n-4layer-');
  t.after(() => sandbox.cleanup());

  const baseDir = join(sandbox.stateDir, 'dict-base');
  const userDir = join(sandbox.stateDir, 'dict-user');
  await mkdir(baseDir, { recursive: true });
  await mkdir(userDir, { recursive: true });

  await writeFile(join(baseDir, 'base.json'), JSON.stringify({
    'Only Base': '基础层',
    'Base And Overlay': '基础层-旧',
    'All Three': '基础层-旧',
    'All Four': '基础层-旧',
  }));
  await writeFile(join(baseDir, 'win32.json'), JSON.stringify({
    'All Three': 'Windows 专属层',
    'All Four': 'Windows 专属层',
  }));
  await writeFile(join(userDir, '个人覆盖.json'), JSON.stringify({
    'All Four': '用户个人最高层',
  }));

  const layered = await loadDictionaryLayers(baseDir, userDir, '2.41.1', { platform: 'win32' });
  const store = new UpstreamI18nOverlayStore();
  const loaded = await store.ensureForOrigin('http://127.0.0.1:1', 'sha-2411', {
    bundleSource: 'chrome.i18n.getMessage("1")',
    fetcher: async () => ({
      'Only Overlay': '官方实时叠加',
      'Base And Overlay': '官方实时叠加-胜出',
      'All Three': '官方实时叠加-应被win32覆盖',
      'All Four': '官方实时叠加-应被个人覆盖',
    }),
  });
  assert.equal(loaded, true);

  const effective = store.resolveEffectiveDictionary(layered.dictionary, 'sha-2411', true);
  assert.equal(effective.entries['Only Base'], '基础层');
  assert.equal(effective.entries['Only Overlay'], '官方实时叠加');
  assert.equal(effective.entries['Base And Overlay'], '官方实时叠加-胜出');
  assert.equal(effective.entries['All Three'], 'Windows 专属层');
  assert.equal(effective.entries['All Four'], '用户个人最高层');
  assert.notEqual(effective.version, layered.dictionary.version);

  // 非 JSON / 非序列化属性不得污染 JSON.stringify
  const serializedKeys = Object.keys(JSON.parse(JSON.stringify(layered.dictionary))).sort();
  assert.deepEqual(serializedKeys, ['entries', 'schema', 'version']);

  // 2.40.0 非 chrome.i18n 包不得触发探测
  let probeCalled = false;
  const skipped = await store.ensureForOrigin('http://127.0.0.1:1', 'sha-2400', {
    bundleSource: 'console.log("legacy");',
    fetcher: async () => { probeCalled = true; return { A: '甲' }; },
  });
  assert.equal(skipped, false);
  assert.equal(probeCalled, false);
});

test('U-012: fetchI18nCatalogFromOrigin 拦截非回环地址与 HTML 回退壳页', async (t) => {
  assert.equal(await fetchI18nCatalogFromOrigin('https://evil.example', 'en', 1000), undefined);
  assert.equal(await fetchI18nCatalogFromOrigin('http://127.0.0.1:1', '../etc/passwd', 1000), undefined);

  const srv = createServer((req, res) => {
    if (req.url === '/i18n/en.json') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ '1': { message: 'Save' } }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end('<!doctype html><html><body>SPA fallback</body></html>');
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  t.after(() => new Promise(r => srv.close(r)));
  const origin = `http://127.0.0.1:${srv.address().port}`;

  assert.ok(await fetchI18nCatalogFromOrigin(origin, 'en', 2000));
  assert.equal(await fetchI18nCatalogFromOrigin(origin, 'zh-CN', 2000), undefined);
});
