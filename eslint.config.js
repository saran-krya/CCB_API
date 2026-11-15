// Phase 6 audit finding ("CI quality gates and proper lint/type-check/build validation"): `npm run lint` has
// declared `eslint ^9.17.0` as a dependency since before this file existed, but ESLint 9 requires a flat
// `eslint.config.js` and none was ever added — `npm run lint`/`npx eslint` has been crashing with "couldn't
// find an eslint.config.(js|mjs|cjs) file" the whole time, for anyone who ran it. This is the config that was
// always missing, built only from packages this project already depends on (`@typescript-eslint/eslint-plugin`,
// `@typescript-eslint/parser`, `@eslint/js`) — no new dependency added.
//
// Deliberately NOT using `@typescript-eslint`'s type-checked rule set (`recommendedTypeChecked`): turning that
// on for a 100+ file codebase that has never been linted even once would surface a large, unrelated backlog of
// findings having nothing to do with this session's own changes, and likely be slow across this many files. The
// plain `recommended` set is the right starting baseline — tightening it further is a separate, deliberate
// follow-up, not something to silently bundle into "making lint run at all."
const js = require('@eslint/js');
const tsPlugin = require('@typescript-eslint/eslint-plugin');
const tsParser = require('@typescript-eslint/parser');

// Hand-written instead of pulling in the `globals` package (not an existing dependency, and this project's
// runtime surface for linting purposes is small and fixed: Node/CommonJS plus Jest in test files).
const NODE_GLOBALS = { process: 'readonly', require: 'readonly', module: 'writable', exports: 'writable', __dirname: 'readonly', __filename: 'readonly', console: 'readonly', Buffer: 'readonly', setTimeout: 'readonly', clearTimeout: 'readonly', setInterval: 'readonly', clearInterval: 'readonly', setImmediate: 'readonly', global: 'readonly' };
const JEST_GLOBALS = { describe: 'readonly', it: 'readonly', test: 'readonly', expect: 'readonly', jest: 'readonly', beforeEach: 'readonly', afterEach: 'readonly', beforeAll: 'readonly', afterAll: 'readonly' };

module.exports = [
  { ignores: ['dist/**', 'node_modules/**', 'coverage/**'] },
  js.configs.recommended,
  {
    files: ['src/**/*.ts', 'test/**/*.ts'],
    languageOptions: {
      parser: tsParser,
      parserOptions: { sourceType: 'module', ecmaVersion: 2022 },
      globals: { ...NODE_GLOBALS, ...JEST_GLOBALS },
    },
    plugins: { '@typescript-eslint': tsPlugin },
    rules: {
      ...tsPlugin.configs.recommended.rules,
      // This codebase uses `any` deliberately in a handful of well-reasoned spots (generic JSON column
      // handling, test mocks) — matches this project's own established style rather than fighting it.
      '@typescript-eslint/no-explicit-any': 'off',
      '@typescript-eslint/no-unused-vars': ['warn', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
      // The base (non-TypeScript) `no-undef` rule cannot see ambient/global TYPE declarations (`Express`,
      // `NodeJS`, `FormData`, DOM lib globals brought in by @types packages) and flags every one of them as
      // undefined — a well-documented false-positive source when linting TypeScript. `tsc` (the `typecheck`
      // script, run as its own, separate CI step) already catches a genuinely undefined identifier with full
      // type information; this rule would only ever duplicate that check, worse.
      'no-undef': 'off',
    },
  },
];
