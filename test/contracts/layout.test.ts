import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import * as contractsIndex from '../../src/contracts/index.ts';

const EXPECTED_SRC_FILES = [
  'src/contracts/chain.ts',
  'src/contracts/common.ts',
  'src/contracts/domain.ts',
  'src/contracts/envelope.ts',
  'src/contracts/index.ts',
  'src/contracts/launcher.ts',
  'src/contracts/ledger-schema.ts',
  'src/contracts/mcp-tools.ts',
  'src/contracts/ports.ts',
  'src/contracts/rejection.ts',
  'src/contracts/transitions.ts',
  'src/contracts/ui-api.ts',
  'src/hub/index.ts',
  'src/hubgit/index.ts',
  'src/launcher/index.ts',
  'src/ui/index.ts',
];

const EXPECTED_TEST_FILES = [
  'test/contracts/chain.test.ts',
  'test/contracts/common.test.ts',
  'test/contracts/domain.test.ts',
  'test/contracts/envelope.test.ts',
  'test/contracts/launcher.test.ts',
  'test/contracts/layout.test.ts',
  'test/contracts/ledger-schema.test.ts',
  'test/contracts/mcp-tools.test.ts',
  'test/contracts/transitions.test.ts',
  'test/contracts/ui-api.test.ts',
];

const ALLOWED_SRC_DIRS = ['src/contracts/', 'src/hub/', 'src/hubgit/', 'src/launcher/', 'src/ui/'];
const ALLOWED_TEST_DIRS = ['test/contracts/', 'test/hub/', 'test/hubgit/', 'test/launcher/', 'test/ui/'];

describe('フォルダの構成と依存の向き（A-7・A-8）', () => {
  it('A-7: Issue 1 のファイルが在り、追加先が許されたフォルダである', () => {
    const output = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', 'src', 'test'], {
      encoding: 'utf8',
    });
    const files = output
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.length > 0);

    const srcFiles = files.filter((f) => f.startsWith('src/'));
    const testFiles = files.filter((f) => f.startsWith('test/'));

    for (const expectedSrc of EXPECTED_SRC_FILES) {
      assert.ok(srcFiles.includes(expectedSrc), `期待するソースファイルが見つかりません: ${expectedSrc}`);
    }
    for (const f of srcFiles) {
      assert.ok(
        ALLOWED_SRC_DIRS.some((dir) => f.startsWith(dir)),
        `許可されたフォルダ外のソースファイルがあります: ${f}`,
      );
    }
    for (const expectedTest of EXPECTED_TEST_FILES) {
      assert.ok(testFiles.includes(expectedTest), `期待するテストファイルが見つかりません: ${expectedTest}`);
    }
    for (const f of testFiles) {
      assert.ok(
        ALLOWED_TEST_DIRS.some((dir) => f.startsWith(dir)),
        `許可されたフォルダ外のテストファイルがあります: ${f}`,
      );
    }
  });

  it('A-8: src/contracts/*.ts は zod と同一フォルダの .ts だけを import/export する', () => {
    const contractFiles = EXPECTED_SRC_FILES.filter((f) => f.startsWith('src/contracts/'));
    // 複数行の import / export ... from と動的 import(...) を含めて指定子を抽出する
    const staticSpecifierPattern = /(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]/g;
    const dynamicImportPattern = /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
    const extractSpecifiers = (source: string): string[] => {
      const specs: string[] = [];
      for (const pattern of [staticSpecifierPattern, dynamicImportPattern]) {
        for (const match of source.matchAll(pattern)) {
          const spec = match[1];
          if (spec !== undefined) {
            specs.push(spec);
          }
        }
      }
      return specs;
    };
    const isAllowedSpecifier = (spec: string): boolean => spec === 'zod' || /^\.\/[^/]+\.ts$/.test(spec);

    // 動的 import(...) も検出できることを確かめる
    assert.deepEqual(extractSpecifiers("const fs = await import('node:fs');"), ['node:fs']);

    for (const file of contractFiles) {
      const content = readFileSync(path.resolve(file), 'utf8');
      const specifiers = extractSpecifiers(content);
      const disallowed = specifiers.filter((spec) => !isAllowedSpecifier(spec));
      assert.deepEqual(
        disallowed,
        [],
        `${file} に許可されない import/export 指定子があります: ${disallowed.join(', ')}`,
      );
    }
    assert.ok(Array.isArray(contractsIndex.mcpTools));
    assert.ok(Array.isArray(contractsIndex.LEDGER_DDL));
  });
});
