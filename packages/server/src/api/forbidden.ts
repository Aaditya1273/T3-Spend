/** Auth/scoping failure on an /api route: a 403, distinct from engine refusals (422). */
export class ForbiddenError extends Error {}
