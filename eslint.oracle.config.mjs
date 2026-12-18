import oracles from '@tanstack/eslint-plugin-oracles';
import parser from '@typescript-eslint/parser';

const probeSources = ['durable-objects', 'routes', 'pages', 'celld'].map(
  (directory) => `${directory}/**/*.{ts,tsx}`,
);

export default [
  { files: ['**/*.{ts,tsx}'], languageOptions: { parser } },
  oracles.configs.recommended,
  oracles.configs.production,
  { ...oracles.configs.production, files: probeSources },
  { settings: { oracles: { testPackages: { 'vite-plus/test': 'vitest' } } } },
];
