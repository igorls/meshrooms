import angular from 'angular-eslint';
import tseslint from 'typescript-eslint';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import noCopyLiteral from './tools/eslint-rules/no-copy-literal.ts';

const featuresLintPath = join(import.meta.dirname, 'tools', 'features-lint.generated.mjs');
const featureOverrides = existsSync(featuresLintPath)
  ? (await import('./tools/features-lint.generated.mjs')).default
  : [];

const timers = ['setInterval', 'setTimeout', 'requestAnimationFrame'];
const prompts = ['alert', 'confirm', 'prompt'];
const storage = ['localStorage', 'sessionStorage'];
const viaGlobal = (names, message) =>
  ['window', 'globalThis', 'self'].flatMap(object =>
    names.map(property => ({ object, property, message }))
  );

const storageNames = [
  { selector: 'Literal[value=/^meshrooms[-:]/]', message: 'Use state/prefs/storage-names.ts' },
  { selector: 'TemplateElement[value.raw=/^meshrooms[-:]/]', message: 'Use state/prefs/storage-names.ts' },
];
const unsafe = [
  { selector: 'MemberExpression[property.name=/^bypassSecurityTrust/]', message: 'No sanitizer bypass' },
  { selector: "CallExpression[callee.property.name='deleteDatabase']", message: 'Storage is frozen (02 §7)' },
  { selector: "CallExpression[callee.object.name=/^(local|session)Storage$/][callee.property.name='clear']", message: 'Storage is frozen (02 §7)' },
];
const formatters = [
  { selector: "NewExpression[callee.object.name='Intl']", message: 'Formatters are created once per locale in platform/i18n/formatters.ts' },
  { selector: "CallExpression[callee.property.name=/^toLocale(Time|Date)?String$/]", message: 'Use Formatters (platform/i18n)' },
  { selector: "ConditionalExpression[test.operator=/^[!=]==$/][test.right.value=1]", message: 'Use Copy.plural()' },
];

const copyImports = [
  { name: '@angular-translation-service/core', importNames: ['TranslatePipe'], message: 'Use typed scopes and computed() (06 §5)' },
  {
    name: '@angular/common',
    importNames: ['DatePipe', 'DecimalPipe', 'PercentPipe', 'CurrencyPipe', 'I18nPluralPipe', 'NgPlural'],
    message: 'Use Formatters and Copy (platform/i18n)',
  },
];

const layer = (files, patterns) => ({
  files,
  rules: { 'no-restricted-imports': ['error', { paths: copyImports, patterns }] },
});

const liveCodec = [
  '@domain/browser/canvas/live-frame',
  '@domain/browser/canvas/live-crypto',
  '**/canvas/live-*',
  '**/live-lane*',
];
const keyBearing = [
  '@domain/browser/canvas/live-crypto',
  '@domain/browser/vfs/keyring',
  '@domain/browser/vfs/envelope',
  '@domain/browser/relay-crypto',
];

const mrPlugin = { rules: { 'no-copy-literal': noCopyLiteral } };

export default tseslint.config(
  {
    ignores: [
      'dist/**',
      'dist-served/**',
      'dist-licenses/**',
      'node_modules/**',
      '.angular/**',
      'playwright-report/**',
      'test-results/**',
      'tools/features-lint.generated.mjs',
    ],
  },
  {
    files: ['src/app/**/*.ts'],
    extends: [...tseslint.configs.strictTypeChecked, ...angular.configs.tsRecommended],
    plugins: { mr: mrPlugin },
    languageOptions: { parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname } },
    processor: angular.processInlineTemplates,
    rules: {
      '@angular-eslint/component-selector': [
        'error',
        [
          { type: 'element', prefix: 'mr', style: 'kebab-case' },
          { type: 'attribute', prefix: 'mr', style: 'camelCase' },
        ],
      ],
      '@angular-eslint/directive-selector': ['error', { type: 'attribute', prefix: 'mr', style: 'camelCase' }],
      '@angular-eslint/component-max-inline-declarations': ['error', { template: 5, styles: 0, animations: 0 }],
      '@angular-eslint/consistent-component-styles': ['error', 'string'],
      '@angular-eslint/use-component-view-encapsulation': 'error',
      '@angular-eslint/prefer-service-decorator': 'error',
      '@angular-eslint/prefer-signals': 'error',
      '@angular-eslint/prefer-output-readonly': 'error',
      '@angular-eslint/prefer-signal-model': 'error',
      '@angular-eslint/no-uncalled-signals': 'error',
      '@angular-eslint/computed-must-return': 'error',
      '@angular-eslint/no-implicit-take-until-destroyed': 'error',
      '@angular-eslint/no-experimental': 'error',
      '@angular-eslint/no-developer-preview': 'error',
      '@angular-eslint/prefer-host-metadata-property': 'error',
      '@angular-eslint/prefer-on-push-component-change-detection': 'error',
      'no-alert': 'error',
      'no-restricted-globals': ['error', ...prompts, ...timers, ...storage],
      'no-restricted-properties': [
        'error',
        ...viaGlobal(prompts, 'Native alert/confirm/prompt are forbidden; use DialogService or InlineConfirm.'),
        ...viaGlobal([...timers, ...storage], 'Use platform/ (timers) or state/prefs (storage)'),
      ],
      'no-restricted-syntax': ['error', ...storageNames, ...unsafe, ...formatters],
      'mr/no-copy-literal': 'error',
      '@typescript-eslint/no-extraneous-class': ['error', { allowWithDecorator: true }],
    },
  },
  {
    files: ['src/app/data-plane/worker-host.ts'],
    rules: {
      'no-restricted-syntax': ['error', ...unsafe, ...formatters],
    },
  },
  {
    files: ['src/app/**/*.spec.ts'],
    rules: {
      '@angular-eslint/prefer-on-push-component-change-detection': 'off',
      '@angular-eslint/component-max-inline-declarations': 'off',
      '@typescript-eslint/no-non-null-assertion': 'off',
      '@typescript-eslint/no-unsafe-assignment': 'off',
      '@typescript-eslint/no-unsafe-member-access': 'off',
      '@typescript-eslint/no-unsafe-call': 'off',
      '@typescript-eslint/no-unsafe-argument': 'off',
      '@typescript-eslint/no-floating-promises': 'off',
      '@typescript-eslint/require-await': 'off',
      '@typescript-eslint/no-confusing-void-expression': 'off',
      '@typescript-eslint/no-unnecessary-type-assertion': 'off',
      '@typescript-eslint/no-unnecessary-condition': 'off',
      'mr/no-copy-literal': 'off',
    },
  },
  {
    files: ['src/app/**/*.harness.ts'],
    rules: {
      '@typescript-eslint/no-unsafe-return': 'off',
    },
  },

  // Timers, Web Storage and formatters are allowed only where 06 §4 puts them.
  {
    files: ['src/app/platform/**/*.ts'],
    rules: {
      'no-restricted-globals': ['error', ...prompts, ...storage],
      'no-restricted-properties': [
        'error',
        ...viaGlobal(prompts, 'Native alert/confirm/prompt are forbidden.'),
        ...viaGlobal(storage, 'Use state/prefs (storage)'),
      ],
      'no-restricted-syntax': ['error', ...storageNames, ...unsafe],
    },
  },
  {
    files: ['src/app/data-plane/data-bridge.ts'],
    rules: {
      'no-restricted-globals': ['error', ...prompts, 'setInterval', ...storage],
      'no-restricted-properties': [
        'error',
        ...viaGlobal(prompts, 'Native alert/confirm/prompt are forbidden.'),
        ...viaGlobal(['setInterval', ...storage], 'Use platform/ or state/prefs'),
      ],
    },
  },
  {
    files: ['src/app/state/prefs/**/*.ts'],
    rules: {
      'no-restricted-globals': ['error', ...prompts, ...timers],
      'no-restricted-properties': [
        'error',
        ...viaGlobal(prompts, 'Native alert/confirm/prompt are forbidden.'),
        ...viaGlobal(timers, 'Use platform/ (timers)'),
      ],
    },
  },
  {
    files: ['src/app/state/prefs/storage-names.ts'],
    rules: { 'no-restricted-syntax': ['error', ...unsafe, ...formatters] },
  },

  // Layers (02 §3.2).
  layer(['src/app/data-plane/**/*.ts'], ['**/state/**', '**/features/**', '**/ui/**']),
  layer(['src/app/state/**/*.ts'], ['**/features/**', '**/ui/**', ...liveCodec]),
  layer(['src/app/platform/**/*.ts'], ['**/state/**', '**/features/**', '**/data-plane/**']),
  layer(['src/app/ui/**/*.ts'], [
    '**/state/**',
    '**/data-plane/**',
    '**/features/**',
    ...liveCodec,
    '@domain/browser/peers',
    '@domain/browser/relay-client',
    '@domain/browser/storage',
    '@domain/browser/background',
    '@domain/browser/source',
    '@domain/browser/local-source',
  ]),
  layer(['src/app/features/**/*.ts'], [
    ...liveCodec,
    '@domain/browser/peers',
    '@domain/browser/relay-client',
    '@domain/browser/storage',
    '@domain/browser/background',
    '@domain/browser/source',
    '@domain/browser/local-source',
  ]),
  ...featureOverrides,

  // The worker: framework-free, its own type-aware block, timers allowed.
  {
    files: ['src/worker/**/*.ts'],
    extends: [...tseslint.configs.strictTypeChecked],
    languageOptions: { parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname } },
    rules: {
      'no-restricted-imports': ['error', { patterns: ['@angular/*', '**/app/**'] }],
    },
  },

  // The Canvas's renderer: block exists from M0a (both worker src/render/ and in-app src/app/render/).
  {
    files: ['src/render/**/*.ts', 'src/app/render/**/*.ts'],
    extends: [...tseslint.configs.strictTypeChecked],
    plugins: { mr: mrPlugin },
    languageOptions: { parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname } },
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            '@angular/*',
            '**/state/**',
            '**/features/**',
            '**/ui/**',
            '**/platform/**',
            '**/worker/**',
            '**/data-plane/data-plane*',
            '**/data-plane/in-thread-data-plane*',
            '**/data-plane/data-bridge*',
            '**/data-plane/projection*',
            '**/data-plane/protocol.model*',
            '**/data-plane/worker-host*',
            '**/data-plane/fake-room-vfs*',
            '@domain/browser/peers',
            '@domain/browser/relay-client',
            '@domain/browser/storage',
            '@domain/browser/background',
            '@domain/browser/source',
            '@domain/browser/local-source',
            '@domain/browser/vfs/engine',
            ...keyBearing,
          ],
        },
      ],
      'no-restricted-properties': [
        'error',
        { object: 'crypto', property: 'subtle', message: 'The renderer holds no keys' },
      ],
      'no-restricted-syntax': [
        'error',
        {
          selector: "MemberExpression[object.name='crypto'][property.name='subtle']",
          message: 'The renderer holds no keys',
        },
        {
          selector: "MemberExpression[object.type='MemberExpression'][object.property.name='crypto'][property.name='subtle']",
          message: 'The renderer holds no keys',
        },
      ],
      'mr/no-copy-literal': ['error', { drawCalls: ['fillText', 'strokeText'] }],
    },
  },
  {
    files: ['src/render/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            '@angular/*',
            '**/app/**',
            '**/worker/**',
            '@domain/browser/peers',
            '@domain/browser/relay-client',
            '@domain/browser/storage',
            '@domain/browser/vfs/engine',
            ...keyBearing,
          ],
        },
      ],
    },
  },
  {
    files: ['src/app/render/**/*.spec.ts'],
    rules: {
      '@typescript-eslint/no-non-null-assertion': 'off',
      '@typescript-eslint/no-unsafe-assignment': 'off',
      '@typescript-eslint/no-unsafe-member-access': 'off',
      '@typescript-eslint/no-unsafe-call': 'off',
      '@typescript-eslint/no-unsafe-argument': 'off',
      '@typescript-eslint/no-floating-promises': 'off',
      '@typescript-eslint/require-await': 'off',
      '@typescript-eslint/no-confusing-void-expression': 'off',
      '@typescript-eslint/no-unnecessary-type-assertion': 'off',
      '@typescript-eslint/no-unnecessary-condition': 'off',
      'mr/no-copy-literal': 'off',
    },
  },

  {
    files: ['src/app/**/*.html'],
    extends: [...angular.configs.templateRecommended, ...angular.configs.templateAccessibility],
    rules: {
      '@angular-eslint/template/prefer-control-flow': 'error',
      '@angular-eslint/template/button-has-type': 'error',
      '@angular-eslint/template/no-inline-styles': 'error',
      '@angular-eslint/template/prefer-self-closing-tags': 'error',
      '@angular-eslint/template/prefer-at-empty': 'error',
      '@angular-eslint/template/no-positive-tabindex': 'error',
      'no-restricted-syntax': [
        'error',
        {
          selector: "Element[name='select']",
          message: 'Native <select> is forbidden. Use custom themed <mr-select> built on Angular Aria.',
        },
      ],
    },
  }
);
