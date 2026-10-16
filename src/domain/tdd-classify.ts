// src/domain/tdd-classify.ts
/** 需测试的源码扩展名（TDD 判定口径：语言无关——JS/TS/Vue/Go/Rust/Python/Java/Kotlin/C#/PHP/Ruby/C/C++/Swift/Dart/Scala）。 */
const TESTABLE_SOURCE_EXT: ReadonlySet<string> = new Set([
  'ts', 'tsx', 'js', 'jsx', 'vue', 'rs', 'py', 'go', 'java',
  'kt', 'cs', 'php', 'rb', 'c', 'cpp', 'h', 'swift', 'dart', 'kts', 'scala',
]);

export function extOf(path: string): string {
  const m = /\.([A-Za-z0-9]+)$/.exec(path);
  return m ? m[1].toLowerCase() : '';
}

/** 命中以下任一即测试文件（语言无关启发式，覆盖常见社区约定）：
 *  - `*.test.*` / `*.spec.*`（JS/TS 系）
 *  - `*_test.*`（Go/Rust/Python 风格后缀）、`*Test.*`（Java/Kotlin/Scala 类名后缀，区分大小写）
 *  - `test_*` 文件名前缀（Python/Go 风格）——有意口径：`test_utils.ts` 之类辅助文件名同样命中，
 *    宁可多判（测试文件不会被当作需测试的源码），不做"辅助文件"反向排除
 *  - 路径段 `__tests__/`、`tests/`、`src/test/`（Maven/Gradle 约定） */
export function isTestFile(path: string): boolean {
  const base = path.split('/').pop() ?? '';
  if (/(\.test\.|\.spec\.)/i.test(base)) return true;
  if (/_test\.[A-Za-z0-9]+$/.test(base)) return true;
  if (/^test_/i.test(base)) return true;
  if (/[A-Za-z0-9]Test\.[A-Za-z0-9]+$/.test(base)) return true;
  if (/__tests__\//.test(path) || /(^|\/)tests\//.test(path) || /(^|\/)src\/test\//.test(path)) return true;
  return false;
}

/** 需测试的源码：非测试文件且扩展名在约定集合内。 */
export function isTestableSource(path: string): boolean {
  return !isTestFile(path) && TESTABLE_SOURCE_EXT.has(extOf(path));
}
