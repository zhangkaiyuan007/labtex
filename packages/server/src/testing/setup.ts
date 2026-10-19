// vitest setupFiles for the server project (wired by vitest.config.ts when this file exists): keep test
// output readable by logging only errors unless LABTEX_LOG_LEVEL asks for more.
import { setLogLevel, type LogLevel } from '../log.ts';

setLogLevel((process.env.LABTEX_LOG_LEVEL as LogLevel | undefined) ?? 'error');
