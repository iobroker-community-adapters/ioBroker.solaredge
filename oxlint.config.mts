import config from '@iobroker/ox-config';

export default {
    ...config,
    // files to exclude from linting
    ignorePatterns: [
        '.claude/',
        '.dev-server/',
        '.vscode/',
        '**/*.test.js',
        'test/**/*.js',
        '*.config.mts',
        'admin/',
        '**/adapter-config.d.ts',
    ],
};
