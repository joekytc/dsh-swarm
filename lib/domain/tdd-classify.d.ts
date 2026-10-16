export declare function extOf(path: string): string;
/** 命中以下任一即测试文件（语言无关启发式，覆盖常见社区约定）：
 *  - `*.test.*` / `*.spec.*`（JS/TS 系）
 *  - `*_test.*`（Go/Rust/Python 风格后缀）、`*Test.*`（Java/Kotlin/Scala 类名后缀，区分大小写）
 *  - `test_*` 文件名前缀（Python/Go 风格）——有意口径：`test_utils.ts` 之类辅助文件名同样命中，
 *    宁可多判（测试文件不会被当作需测试的源码），不做"辅助文件"反向排除
 *  - 路径段 `__tests__/`、`tests/`、`src/test/`（Maven/Gradle 约定） */
export declare function isTestFile(path: string): boolean;
/** 需测试的源码：非测试文件且扩展名在约定集合内。 */
export declare function isTestableSource(path: string): boolean;
