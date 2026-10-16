import { describe, it, expect } from 'vitest';
import { isTestFile, isTestableSource } from '../../src/domain/tdd-classify.js';

describe('isTestFile', () => {
  it('识别 *.test.* / *.spec.* / __tests__/ / tests/ 为测试文件', () => {
    expect(isTestFile('src/a.test.ts')).toBe(true);
    expect(isTestFile('src/b.spec.jsx')).toBe(true);
    expect(isTestFile('src/__tests__/c.js')).toBe(true);
    expect(isTestFile('tests/util.test.vue')).toBe(true);
    expect(isTestFile('src/App.vue')).toBe(false);
    expect(isTestFile('src/index.ts')).toBe(false);
    expect(isTestFile('package.json')).toBe(false);
  });

  it('语言无关启发式：test_* / *_test.* / *Test.* / src/test/', () => {
    expect(isTestFile('internal/store/store_test.go')).toBe(true);
    expect(isTestFile('src/foo_test.rs')).toBe(true);
    expect(isTestFile('test_store.py')).toBe(true);
    // test_* 前缀命中即视为测试文件（有意口径：test_utils.ts 之类辅助文件同样命中）
    expect(isTestFile('src/test_utils.ts')).toBe(true);
    expect(isTestFile('FooTest.java')).toBe(true);
    expect(isTestFile('src/main/kotlin/ServiceKtTest.kt')).toBe(true);
    expect(isTestFile('src/test/java/com/x/Foo.java')).toBe(true);
    expect(isTestFile('src/test/resources/fixture.json')).toBe(true);
    // 反向：大小写/命名近似不应误判
    expect(isTestFile('src/latest.ts')).toBe(false);
    expect(isTestFile('src/Contest.java')).toBe(false);
    expect(isTestFile('src/attest.py')).toBe(false);
    expect(isTestFile('docs/tests-manual.md')).toBe(false);
  });
});

describe('isTestableSource', () => {
  it('ts/tsx/js/jsx/vue 等为需测试源码；测试文件/文档/配置不是', () => {
    expect(isTestableSource('src/App.vue')).toBe(true);
    expect(isTestableSource('src/App.jsx')).toBe(true);
    expect(isTestableSource('src/util.js')).toBe(true);
    expect(isTestableSource('src/App.tsx')).toBe(true);
    expect(isTestableSource('src/a.test.ts')).toBe(false); // 测试文件不算源码
    expect(isTestableSource('README.md')).toBe(false);
    expect(isTestableSource('package.json')).toBe(false);
    expect(isTestableSource('src/a.css')).toBe(false);
  });

  it('新增语言扩展名：kt/cs/php/rb/c/cpp/h/swift/dart/kts/scala', () => {
    for (const path of ['app/main.kt', 'src/Program.cs', 'lib/a.php', 'lib/b.rb', 'src/x.c', 'src/y.cpp', 'include/z.h', 'App/View.swift', 'lib/w.dart', 'build.gradle.kts', 'src/Main.scala']) {
      expect(isTestableSource(path), path).toBe(true);
    }
    // 测试文件按新启发式排除在"需测试源码"之外
    expect(isTestableSource('internal/store/store_test.go')).toBe(false);
    expect(isTestableSource('FooTest.java')).toBe(false);
  });
});
