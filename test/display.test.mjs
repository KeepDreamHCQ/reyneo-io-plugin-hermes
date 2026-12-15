import { test } from 'node:test'
import assert from 'node:assert/strict'
import { pages, batchReady, glassesBatchReady } from '../src/display.ts'

test('镜上 508px 内容区每页最多六行，宽字、英文、空行、emoji 均可翻阅', () => {
  for (const line of ['宽'.repeat(320), 'W'.repeat(200), 'How are you today? '.repeat(25), '👋中文'.repeat(180), '甲\n乙\n\n丙\n丁\n戊\n己\n庚']) {
    const list=pages(line)
    assert.ok(list.length>1)
    assert.equal(list.join('').replace(/\s/g,''),line.replace(/\s/g,''))
    for (const page of list) {
      assert.ok(page.split('\n').length<=6)
      for (const row of page.split('\n')) {
        assert.ok(Array.from(row).length<=40)
        assert.ok(row.isWellFormed())
      }
    }
  }
  assert.equal(pages('天地'.repeat(75)).length,1)
  assert.equal(pages('天地'.repeat(76)).length,2)
  assert.deepEqual(pages(''),[''])
})

test('镜上在句子或一段文字到齐后刷新，不逐字闪动', () => {
  assert.equal(batchReady('气'),false)
  assert.equal(batchReady('今天气温如何？'),true)
  assert.equal(batchReady('说完。\n继续'),true)
  assert.equal(batchReady('甲'.repeat(28)),true)
  assert.equal(batchReady('3.14'),false)
})

test('眼镜低频流式合批：首段尽快上镜，后续攒够半页或整段再推送', () => {
  assert.equal(glassesBatchReady('', true), false)
  assert.equal(glassesBatchReady('今', true), false)
  assert.equal(glassesBatchReady('今天晴。', true), true)
  assert.equal(glassesBatchReady('今天晴。', false), false)
  assert.equal(glassesBatchReady('甲'.repeat(79), false), false)
  assert.equal(glassesBatchReady('甲'.repeat(80), false), true)
  assert.equal(glassesBatchReady('甲'.repeat(39) + '\n', false), true)
  assert.equal(glassesBatchReady('短段\n', false), false)
})
