import createMiddleware from 'next-intl/middleware';
import { routing } from './i18n/routing';

export default createMiddleware(routing);

export const config = { matcher: ['/((?!api|socket.io|node-a|node-b|stub|docs|_next|.*\\..*).*)'] };
