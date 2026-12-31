module.exports = {
  root: true,
  env: { browser: true, es2020: true },
  extends: [
    'eslint:recommended',
    'plugin:@typescript-eslint/recommended',
    'plugin:react-hooks/recommended',
    'prettier',
  ],
  ignorePatterns: ['dist', 'build', '.eslintrc.cjs', 'backend', 'deploy', 'node_modules', '*.js', 'infra/cdk.out*/**'],
  parser: '@typescript-eslint/parser',
  plugins: ['react-refresh'],
  rules: {
    'plugin-boundary': 'error',
    'react-refresh/only-export-components': [
      'warn',
      { allowConstantExport: true },
    ],
    // Enforce using captureError() wrapper instead of bare Sentry.captureException().
    // captureError() couples error capture with message extraction, making silent
    // swallowing of errors structurally harder.
    'no-restricted-syntax': [
      'error',
      {
        selector: "CallExpression[callee.object.name='Sentry'][callee.property.name='captureException']",
        message:
          "Use captureError() from 'frontend/lib/errors' instead of calling Sentry.captureException() directly.",
      },
    ],
  },
  overrides: [
    {
      files: ['**/*.test.{ts,tsx}'],
      rules: {
        '@typescript-eslint/no-empty-function': 'off',
        'no-global-assign': 'off',
        'plugin-boundary': 'off',
      },
    },
    {
      files: ['frontend/lib/errors.ts'],
      rules: {
        'no-restricted-syntax': 'off',
      },
    },
  ],
}
