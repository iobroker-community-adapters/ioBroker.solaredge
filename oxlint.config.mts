import config from '@iobroker/ox-config';

export default {
    ...config,
    // more files to exclude from linting, hidden directories, build and dist are already in the default patterns
    ignorePatterns: [
        ...config.ignorePatterns,
        '/admin/',
        '/test/',
        '**/*.test.js',
        '/*.config.*',
        '**/adapter-config.d.ts',
    ],
};
