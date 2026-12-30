import js from '@eslint/js';
import reactHooks from 'eslint-plugin-react-hooks';
import globals from 'globals';
import ts from 'typescript-eslint';

export default ts.config(
  { ignores: ['**/dist/**', '**/node_modules/**', 'var/**', 'internal/**', 'results/**', 'playwright-report/**', 'test-results/**'] },
  js.configs.recommended,
  ...ts.configs.strictTypeChecked,
  {
    languageOptions: {
      globals: globals.node,
      parserOptions: {
        projectService: { allowDefaultProject: ['eslint.config.js', 'scripts/*.mjs', 'web/*.config.ts'] },
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      // Numbers read fine in a template string.
      '@typescript-eslint/restrict-template-expressions': ['error', { allowNumber: true }],
      // Route handlers and port methods are async by contract even when one of them has nothing to wait for.
      '@typescript-eslint/require-await': 'off',
      '@typescript-eslint/no-confusing-void-expression': ['error', { ignoreArrowShorthand: true, ignoreVoidOperator: true }],
      // SQLite rows have no static type. They are cast where they are read, next to the SQL that shaped them.
      '@typescript-eslint/no-unsafe-type-assertion': 'off',
      '@typescript-eslint/no-non-null-assertion': 'off',
      '@typescript-eslint/no-unnecessary-type-parameters': 'off',
    },
  },
  {
    files: ['controller/src/**/*.ts'],
    ignores: ['controller/src/virtax/**'],
    rules: {
      'no-restricted-imports': [
        'error',
        { paths: [{ name: 'virtax', message: 'Only controller/src/virtax may use the SDK.' }], patterns: ['virtax/*'] },
      ],
    },
  },
  {
    // What ships must not be able to reach a test double.
    files: ['controller/src/**/*.ts', 'services/host/src/**/*.ts', 'bench/src/**/*.ts', 'web/src/**/*.{ts,tsx}'],
    rules: {
      'no-restricted-syntax': [
        'error',
        {
          selector: 'ImportDeclaration[source.value=/testing|\\.test\\.|\\/test\\//]',
          message: 'Shipping code must not import test doubles.',
        },
      ],
    },
  },
  {
    files: ['web/**/*.{ts,tsx}'],
    languageOptions: { globals: globals.browser },
    plugins: { 'react-hooks': reactHooks },
    rules: reactHooks.configs.recommended.rules,
  },
  {
    // Asymmetric matchers such as `expect.any(String)` are typed `any`.
    files: ['**/test/**/*.{ts,tsx}'],
    rules: { '@typescript-eslint/no-unsafe-assignment': 'off' },
  },
  { files: ['**/*.{js,mjs}'], ...ts.configs.disableTypeChecked },
);
