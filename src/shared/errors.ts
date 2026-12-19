export class LanVaultError extends Error {
  readonly statusCode: number;
  readonly code: string;
  readonly expose: boolean;

  constructor(message: string, statusCode: number, code: string, expose = true) {
    super(message);
    this.name = 'LanVaultError';
    this.statusCode = statusCode;
    this.code = code;
    this.expose = expose;
  }
}

export class PathSecurityError extends LanVaultError {
  constructor(message: string) {
    super(message, 400, 'PATH_SECURITY');
    this.name = 'PathSecurityError';
  }
}

export class PermissionError extends LanVaultError {
  constructor(message: string) {
    super(message, 403, 'PERMISSION_DENIED');
    this.name = 'PermissionError';
  }
}

export class AuthError extends LanVaultError {
  constructor(message: string, statusCode = 401) {
    super(message, statusCode, 'AUTH_REQUIRED');
    this.name = 'AuthError';
  }
}

export class NotFoundError extends LanVaultError {
  constructor(message: string) {
    super(message, 404, 'NOT_FOUND');
    this.name = 'NotFoundError';
  }
}

export class ConflictError extends LanVaultError {
  constructor(message: string) {
    super(message, 409, 'CONFLICT');
    this.name = 'ConflictError';
  }
}

export class LanBindError extends LanVaultError {
  constructor(message: string) {
    super(message, 403, 'LAN_ONLY');
    this.name = 'LanBindError';
  }
}
