import type { FastifyRequest } from 'fastify';
import type { UserRole } from '../db/types.js';
import { AppError } from '../utils/errors.js';
import { verifyJwt, type JwtPayload } from './jwt.js';

declare module 'fastify' {
  interface FastifyRequest {
    authUser?: JwtPayload;
  }
}

export function extractBearerToken(request: FastifyRequest, allowQueryToken = false): string | null {
  const authHeader = request.headers.authorization;
  if (authHeader && authHeader.startsWith('Bearer ')) {
    return authHeader.slice(7).trim();
  }
  if (allowQueryToken) {
    const query = request.query as Record<string, unknown> | undefined;
    if (query && typeof query.token === 'string' && query.token.length > 0) {
      return query.token;
    }
  }
  return null;
}

export function authenticateRequest(
  request: FastifyRequest,
  jwtSecret: string,
  allowQueryToken = false
): JwtPayload {
  const token = extractBearerToken(request, allowQueryToken);
  if (!token) {
    throw new AppError(401, 'UNAUTHORIZED', 'Missing or invalid Authorization header');
  }
  const payload = verifyJwt(token, jwtSecret);
  request.authUser = payload;
  return payload;
}

export function assertRole(user: JwtPayload, allowed: UserRole[]): void {
  if (!allowed.includes(user.role)) {
    throw new AppError(
      403,
      'FORBIDDEN',
      `Role '${user.role}' is not permitted to perform this action`,
      { required_roles: allowed }
    );
  }
}
