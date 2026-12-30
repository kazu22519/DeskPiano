const browserGlobals = Object.fromEntries(
  [
    'AudioContext',
    'OffscreenCanvas',
    'SpeechSynthesisUtterance',
    'URL',
    'Worker',
    'URLSearchParams',
    'clearInterval',
    'clearTimeout',
    'console',
    'createImageBitmap',
    'document',
    'globalThis',
    'localStorage',
    'matchMedia',
    'navigator',
    'performance',
    'setInterval',
    'setTimeout',
    'speechSynthesis',
    'window',
  ].map((name) => [name, 'readonly']),
);

export default [
  {
    files: ['src/**/*.js'],
    languageOptions: { ecmaVersion: 2024, sourceType: 'module', globals: browserGlobals },
    rules: {
      eqeqeq: ['error', 'always', { null: 'ignore' }],
      'no-redeclare': 'error',
      'no-undef': 'error',
      'no-unused-vars': ['error', { caughtErrors: 'none' }],
      'no-var': 'error',
      'one-var': ['error', 'never'],
      'prefer-const': ['error', { destructuring: 'all' }],
    },
  },
];
