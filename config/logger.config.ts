import pino from 'pino';

const isProd = process.env.NODE_ENV === 'production';
const isTest = process.env.NODE_ENV === 'test';

export const logger = isProd
  ? pino({
      level: 'info'
    })
  : isTest
    // Tests: quiet unless TEST_LOG_LEVEL is set (e.g. TEST_LOG_LEVEL=debug npm test).
    ? pino({ level: process.env.TEST_LOG_LEVEL ?? 'silent' })
    : pino({
        level: 'debug',
        transport: {
          target: 'pino-pretty',
          options: {
            colorize: true,
            translateTime: 'yyyy-mm-dd HH:MM:ss'
          }
        }
      });
