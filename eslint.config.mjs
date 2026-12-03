// Mirrors the SonarQube quality profile used for this project, so findings show up locally
// before the scan. Each rule is annotated with its Sonar key. Rules whose findings fail the
// quality gate (critical issues, bugs, vulnerabilities) are errors; the rest are warnings.
import tseslint from 'typescript-eslint';
import unicorn from 'eslint-plugin-unicorn';
import sonarjs from 'eslint-plugin-sonarjs';

export default tseslint.config(
  { ignores: ['dist/**', 'node_modules/**', 'coverage/**', 'tests/**'] },
  {
    files: ['src/**/*.ts'],
    languageOptions: {
      parser: tseslint.parser,
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
    },
    linterOptions: { reportUnusedDisableDirectives: 'off' },
    plugins: { '@typescript-eslint': tseslint.plugin, unicorn, sonarjs },
    rules: {
      // Quality gate: critical issues, bugs, vulnerabilities
      'sonarjs/cognitive-complexity': ['error', 15], // S3776
      'sonarjs/no-alphabetical-sort': 'error', // S2871
      'sonarjs/misplaced-loop-counter': 'error', // S1994
      'sonarjs/no-all-duplicated-branches': 'error', // S3923
      'sonarjs/reduce-initial-value': 'error', // S6959
      'sonarjs/no-clear-text-protocols': 'error', // S5332

      // Major
      'sonarjs/no-nested-template-literals': 'warn', // S4624
      'sonarjs/no-nested-conditional': 'warn', // S3358
      'sonarjs/super-linear-regex': 'warn', // S8786
      'sonarjs/no-misleading-array-reverse': 'warn', // S4043
      'sonarjs/single-char-in-character-classes': 'warn', // S6397
      'sonarjs/single-character-alternation': 'warn', // S6035
      'sonarjs/no-identical-functions': 'warn', // S4144
      'sonarjs/no-dead-store': 'warn', // S1854
      'sonarjs/max-switch-cases': ['warn', 30], // S1479
      'max-params': ['warn', 7], // S107
      'no-useless-escape': 'warn', // S6535
      'unicorn/prefer-default-parameters': 'warn', // S7760
      'unicorn/prefer-top-level-await': 'warn', // S7785
      '@typescript-eslint/prefer-string-starts-ends-with': 'warn', // S6557
      '@typescript-eslint/prefer-readonly': 'warn', // S2933
      '@typescript-eslint/no-this-alias': 'warn', // S7740

      // Minor
      '@typescript-eslint/prefer-regexp-exec': 'warn', // S6594
      'unicorn/prefer-single-call': 'warn', // S7778
      'unicorn/prefer-string-replace-all': 'warn', // S7781
      'unicorn/prefer-string-raw': 'warn', // S7780
      '@typescript-eslint/no-base-to-string': 'warn', // S6551
      'unicorn/prefer-number-properties': 'warn', // S7773
      '@typescript-eslint/prefer-optional-chain': 'warn', // S6582
      'unicorn/prefer-at': 'warn', // S7755
      '@typescript-eslint/prefer-nullish-coalescing': [
        'warn',
        { ignorePrimitives: { string: true, number: true, boolean: true, bigint: true } },
      ], // S6606
      'unicorn/prefer-set-has': 'warn', // S7776
      'unicorn/prefer-code-point': 'warn', // S7758
      'unicorn/prefer-array-find': 'warn', // S7750
      'sonarjs/concise-regex': 'warn', // S6353
      'unicorn/no-useless-fallback-in-spread': 'warn', // S7744
      'unicorn/prefer-node-protocol': 'warn', // S7772
      'unicorn/no-useless-spread': 'warn', // S7747
      '@typescript-eslint/no-deprecated': 'warn', // S1874
      'unicorn/prefer-includes': 'warn', // S7765
      'unicorn/prefer-type-error': 'warn', // S7786
      'sonarjs/use-type-alias': 'warn', // S4323
      'sonarjs/unused-import': 'warn', // S1128
      'unicorn/catch-error-name': ['warn', { ignore: ['^(e|err|error)$', 'Err$'] }], // S7718
      'unicorn/prefer-native-coercion-functions': 'warn', // S7770
      'no-unneeded-ternary': 'warn', // S6644
      'unicorn/numeric-separators-style': ['warn', { onlyIfContainsSeparator: true }], // S7749
      'unicorn/prefer-negative-index': 'warn', // S7771
    },
  },
);
